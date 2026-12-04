"""PostgreSQL advisory-lock wait observability.

The single global lock keeps its existing semantics: callers still wait, and
nothing here adds a timeout or splits the key. These tests only pin the WARN
that ``DB_LOCK_WAIT_WARN_MS`` emits, plus the untouched SQLite path.
"""

from __future__ import annotations

import logging
import os
import threading
import time

import pytest
from pydantic import ValidationError
from sqlalchemy import text

from app.config import Settings, get_settings
from app.database import (
    _POSTGRES_TRANSACTION_LOCK_KEY,
    get_engine,
    immediate_transaction,
    reset_engine,
)

_LOGGER = "task_orchestrator.db"
_EVENT = "db_lock_wait_exceeded"


def _postgres_base() -> str:
    return os.environ.get("TEST_POSTGRES_URL", "").strip()


def _wait_records(caplog) -> list[logging.LogRecord]:
    return [
        record
        for record in caplog.records
        if record.name == _LOGGER and _EVENT in record.getMessage()
    ]


def _fields(message: str) -> dict[str, str]:
    return dict(part.split("=", 1) for part in message.split()[1:])


def test_lock_wait_settings_defaults(monkeypatch):
    monkeypatch.delenv("DB_LOCK_WAIT_WARN_MS", raising=False)
    settings = Settings()
    assert settings.db_lock_wait_warn_ms == 1000


def test_lock_wait_settings_read_environment_override(monkeypatch):
    monkeypatch.setenv("DB_LOCK_WAIT_WARN_MS", "250")
    get_settings.cache_clear()
    assert get_settings().db_lock_wait_warn_ms == 250


@pytest.mark.parametrize("value", ["-1", "-100", "1.5", "soon"])
def test_invalid_lock_wait_settings_fail_at_startup(monkeypatch, value):
    monkeypatch.setenv("DB_LOCK_WAIT_WARN_MS", value)
    get_settings.cache_clear()
    with pytest.raises(ValidationError) as excinfo:
        Settings()
    assert any(
        error["loc"] == ("db_lock_wait_warn_ms",) for error in excinfo.value.errors()
    )


@pytest.mark.parametrize("operation", [None, "claim"])
def test_postgres_slow_lock_warns_once(client, monkeypatch, caplog, operation):
    if not _postgres_base():
        pytest.skip("TEST_POSTGRES_URL is not set")

    # 0 makes the WARN deterministic; the elapsed value still proves the wait.
    monkeypatch.setenv("DB_LOCK_WAIT_WARN_MS", "0")
    get_settings.cache_clear()
    engine = get_engine()
    ready = threading.Event()
    failures: list[BaseException] = []

    def hold_lock() -> None:
        try:
            with engine.connect() as holder:
                with holder.begin():
                    holder.execute(
                        text("SELECT pg_advisory_xact_lock(:key)"),
                        {"key": _POSTGRES_TRANSACTION_LOCK_KEY},
                    )
                    ready.set()
                    # Release on our own so the blocked caller can finish even
                    # if the test thread is descheduled.
                    time.sleep(1.0)
        except BaseException as exc:  # pragma: no cover - surfaced below
            failures.append(exc)
            ready.set()

    thread = threading.Thread(target=hold_lock, daemon=True)
    thread.start()
    assert ready.wait(10), "lock holder did not start"
    try:
        with caplog.at_level(logging.WARNING, logger=_LOGGER):
            with immediate_transaction(operation=operation):
                pass
    finally:
        thread.join(10)

    assert not failures
    records = _wait_records(caplog)
    assert len(records) == 1
    fields = _fields(records[0].getMessage())
    assert fields["threshold_ms"] == "0"
    assert int(fields["lock_key"]) == _POSTGRES_TRANSACTION_LOCK_KEY
    assert float(fields["elapsed_ms"]) >= 100.0
    if operation is None:
        assert "operation" not in fields
    else:
        assert fields["operation"] == operation


def test_postgres_uncontended_lock_does_not_warn(client, monkeypatch, caplog):
    if not _postgres_base():
        pytest.skip("TEST_POSTGRES_URL is not set")

    monkeypatch.delenv("DB_LOCK_WAIT_WARN_MS", raising=False)
    get_settings.cache_clear()
    with caplog.at_level(logging.WARNING, logger=_LOGGER):
        with immediate_transaction(operation="claim"):
            pass
        with immediate_transaction():
            pass

    assert not _wait_records(caplog)


def test_sqlite_never_logs_pg_lock_wait(tmp_path, monkeypatch, caplog):
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'lock-wait.db'}")
    monkeypatch.setenv("DB_LOCK_WAIT_WARN_MS", "0")
    reset_engine()
    get_settings.cache_clear()
    try:
        with caplog.at_level(logging.WARNING, logger=_LOGGER):
            with immediate_transaction(operation="claim"):
                pass
    finally:
        reset_engine()
        get_settings.cache_clear()

    assert not _wait_records(caplog)
