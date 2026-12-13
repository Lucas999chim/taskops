"""Alembic owns the schema: fresh, legacy, versioned, and atomic startup.

The CI PostgreSQL job sets ``TEST_POSTGRES_URL``; these tests run against one
isolated schema each, so they never touch another test's tables.
"""

from __future__ import annotations

import os
import threading
import time
import uuid

import pytest
from alembic import command
from sqlalchemy import create_engine, inspect, text

from app.config import get_settings
from app.models import Base


def _base() -> str:
    base = os.environ.get("TEST_POSTGRES_URL", "").strip()
    if not base:
        pytest.fail("TEST_POSTGRES_URL is required; SQLite support was removed")
    return base


def _create_schema(base: str, schema: str) -> None:
    admin = create_engine(base, isolation_level="AUTOCOMMIT")
    try:
        with admin.connect() as connection:
            connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    finally:
        admin.dispose()


def _drop_schema(base: str, schema: str) -> None:
    admin = create_engine(base, isolation_level="AUTOCOMMIT")
    try:
        with admin.connect() as connection:
            connection.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
    finally:
        admin.dispose()


def _url(base: str, schema: str) -> str:
    separator = "&" if "?" in base else "?"
    return f"{base}{separator}options=-csearch_path%3D{schema}"


@pytest.fixture()
def database(monkeypatch):
    base = _base()
    schema = f"alembic_{uuid.uuid4().hex[:12]}"
    _create_schema(base, schema)
    url = _url(base, schema)
    from app.database import reset_engine

    monkeypatch.setenv("DATABASE_URL", url)
    get_settings.cache_clear()
    reset_engine()
    try:
        yield url
    finally:
        reset_engine()
        get_settings.cache_clear()
        _drop_schema(base, schema)


def _tables(url: str) -> set[str]:
    engine = create_engine(url)
    try:
        return set(inspect(engine).get_table_names())
    finally:
        engine.dispose()


def _columns(url: str, table: str) -> set[str]:
    engine = create_engine(url)
    try:
        return {column["name"] for column in inspect(engine).get_columns(table)}
    finally:
        engine.dispose()


def _scalar(url: str, statement: str):
    engine = create_engine(url)
    try:
        with engine.connect() as connection:
            return connection.execute(text(statement)).scalar()
    finally:
        engine.dispose()


def _triggers(url: str) -> set[str]:
    engine = create_engine(url)
    try:
        with engine.connect() as connection:
            rows = connection.execute(
                text("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal")
            ).fetchall()
        return {row[0] for row in rows}
    finally:
        engine.dispose()


def test_fresh_database_starts_at_head_with_triggers(database):
    from app.database import init_db

    init_db()
    init_db()

    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0001_baseline"
    tables = _tables(database)
    assert set(Base.metadata.tables) <= tables
    assert {
        "audits_no_update",
        "audits_no_delete",
        "attempts_readonly_no_update",
        "runs_inputs_pinned",
        "run_input_files_no_update",
        "run_input_files_no_delete",
    } <= _triggers(database)
    assert _scalar(database, "SELECT flag FROM audit_purge_guard WHERE id = 1") == 0
    assert _scalar(database, "SELECT running_nodes FROM runtime_counters WHERE id = 1") == 0


def test_unversioned_database_is_adopted_without_losing_rows(database):
    from app.database import init_db

    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            Base.metadata.create_all(bind=connection)
            connection.execute(text("ALTER TABLE dags DROP COLUMN schedule_cron"))
            connection.execute(text("ALTER TABLE attempts DROP COLUMN read_only"))
            connection.execute(text("DROP TABLE run_node_deps"))
            connection.execute(text("DROP TABLE runtime_counters"))
            connection.execute(
                text(
                    "INSERT INTO dags (name, concurrency, pass_output_to_downstream) "
                    "VALUES ('kept', 2, FALSE)"
                )
            )
    finally:
        engine.dispose()

    assert "alembic_version" not in _tables(database)
    init_db()

    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0001_baseline"
    assert "schedule_cron" in _columns(database, "dags")
    assert "read_only" in _columns(database, "attempts")
    assert {"run_node_deps", "runtime_counters"} <= _tables(database)
    assert _scalar(database, "SELECT concurrency FROM dags WHERE name = 'kept'") == 2
    assert {
        "audits_no_update",
        "audits_no_delete",
        "attempts_readonly_no_update",
        "runs_inputs_pinned",
        "run_input_files_no_update",
        "run_input_files_no_delete",
    } <= _triggers(database)


def test_models_match_the_alembic_head(database):
    from app.database import _alembic_config, get_engine, init_db, reset_engine

    init_db()
    engine = get_engine()
    try:
        with engine.begin() as connection:
            command.check(_alembic_config(connection))
    finally:
        reset_engine()


def test_failed_startup_rolls_back_the_whole_alembic_upgrade(database, monkeypatch):
    import app.database as database_module
    from app.database import init_db, reset_engine

    original = database_module._ensure_audit_purge_guard

    def fail_after_upgrade(connection):
        raise RuntimeError("injected startup failure")

    monkeypatch.setattr(database_module, "_ensure_audit_purge_guard", fail_after_upgrade)

    with pytest.raises(RuntimeError, match="injected startup failure"):
        init_db()

    reset_engine()
    # The baseline ran inside the startup transaction, so no table (and no
    # version row) survives the injected failure.
    assert _tables(database) == set()

    monkeypatch.setattr(database_module, "_ensure_audit_purge_guard", original)
    init_db()
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0001_baseline"


def test_concurrent_startup_waits_for_the_advisory_lock(database):
    from app.database import _acquire_startup_lock

    holder_engine = create_engine(database)
    released = threading.Event()

    def hold_lock() -> None:
        try:
            with holder_engine.begin() as connection:
                _acquire_startup_lock(connection)
                released.set()
                time.sleep(0.4)
        finally:
            holder_engine.dispose()

    thread = threading.Thread(target=hold_lock)
    thread.start()
    assert released.wait(timeout=5)
    started = time.monotonic()
    from app.database import init_db

    init_db()
    waited = time.monotonic() - started
    thread.join(timeout=5)

    assert waited >= 0.2
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0001_baseline"
