"""Startup Alembic migration and post-upgrade hooks are one all-or-nothing unit.

A failed migration or post-upgrade hook must leave an empty database untouched
(zero tables and no ``alembic_version`` row), and unversioned non-empty
databases must fail fast without being modified.

These tests run against isolated PostgreSQL schemas via ``TEST_POSTGRES_URL``.
"""

from __future__ import annotations

import os
import uuid

import pytest
from alembic import command
from sqlalchemy import create_engine, inspect, text

from app.config import get_settings

_UNVERSIONED_SCHEMA = """
CREATE TABLE dags (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    single_run BOOLEAN NOT NULL DEFAULT false
);
INSERT INTO dags (name, single_run) VALUES ('legacy', TRUE);
"""


def _postgres_base() -> str:
    return os.environ.get("TEST_POSTGRES_URL", "").strip()


def _create_postgres_schema(base: str, schema: str) -> None:
    admin = create_engine(base, isolation_level="AUTOCOMMIT")
    try:
        with admin.connect() as connection:
            connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    finally:
        admin.dispose()


def _drop_postgres_schema(base: str, schema: str) -> None:
    admin = create_engine(base, isolation_level="AUTOCOMMIT")
    try:
        with admin.connect() as connection:
            connection.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
    finally:
        admin.dispose()


def _postgres_url(base: str, schema: str) -> str:
    separator = "&" if "?" in base else "?"
    return f"{base}{separator}options=-csearch_path%3D{schema}"


@pytest.fixture()
def database():
    """A factory for isolated PostgreSQL schemas."""
    base = _postgres_base()
    if not base:
        pytest.fail("TEST_POSTGRES_URL is required; SQLite support was removed")
    schemas: list[str] = []

    def make_url() -> str:
        schema = f"init_atomic_{uuid.uuid4().hex[:12]}"
        _create_postgres_schema(base, schema)
        schemas.append(schema)
        return _postgres_url(base, schema)

    try:
        yield make_url
    finally:
        for schema in schemas:
            _drop_postgres_schema(base, schema)


def _activate(monkeypatch, url: str) -> None:
    from app.database import reset_engine

    monkeypatch.setenv("DATABASE_URL", url)
    get_settings.cache_clear()
    reset_engine()


def _schema_columns(url: str) -> dict[str, frozenset[str]]:
    """Committed schema shape: every table and the set of its columns."""
    engine = create_engine(url)
    try:
        inspector = inspect(engine)
        return {
            table: frozenset(
                column["name"] for column in inspector.get_columns(table)
            )
            for table in sorted(inspector.get_table_names())
        }
    finally:
        engine.dispose()


def _fresh_schema(make_url, monkeypatch) -> dict[str, frozenset[str]]:
    from app.database import init_db

    url = make_url()
    _activate(monkeypatch, url)
    init_db()
    return _schema_columns(url)


def test_fresh_startup_is_idempotent(database, monkeypatch):
    from app.database import init_db

    url = database()
    _activate(monkeypatch, url)
    init_db()
    first = _schema_columns(url)
    init_db()
    assert _schema_columns(url) == first

    engine = create_engine(url)
    try:
        with engine.connect() as connection:
            assert connection.execute(
                text("SELECT id, running_nodes FROM runtime_counters")
            ).all() == [(1, 0)]
            assert connection.execute(
                text("SELECT id, flag FROM audit_purge_guard")
            ).all() == [(1, 0)]
    finally:
        engine.dispose()


def test_failed_upgrade_rolls_back_all_tables(database, monkeypatch):
    import app.database as database_module
    from app.database import init_db, reset_engine

    url = database()
    _activate(monkeypatch, url)
    original = database_module._upgrade_to_head

    def fail_mid_upgrade(connection):
        command.upgrade(database_module._alembic_config(connection), "0001_baseline")
        raise RuntimeError("injected mid-upgrade failure")

    monkeypatch.setattr(database_module, "_upgrade_to_head", fail_mid_upgrade)

    with pytest.raises(RuntimeError, match="injected mid-upgrade failure"):
        init_db()

    reset_engine()
    assert _schema_columns(url) == {}

    monkeypatch.setattr(database_module, "_upgrade_to_head", original)
    _activate(monkeypatch, url)
    init_db()
    assert _schema_columns(url) == _fresh_schema(database, monkeypatch)


def test_failed_post_upgrade_hook_rolls_back_schema_and_version(database, monkeypatch):
    import app.database as database_module
    from app.database import init_db, reset_engine

    url = database()
    _activate(monkeypatch, url)
    original = database_module._ensure_runtime_counter

    def fail_after_upgrade(connection):
        raise RuntimeError("injected post-upgrade failure")

    monkeypatch.setattr(database_module, "_ensure_runtime_counter", fail_after_upgrade)

    with pytest.raises(RuntimeError, match="injected post-upgrade failure"):
        init_db()

    reset_engine()
    assert _schema_columns(url) == {}

    monkeypatch.setattr(database_module, "_ensure_runtime_counter", original)
    _activate(monkeypatch, url)
    init_db()
    assert _schema_columns(url) == _fresh_schema(database, monkeypatch)


def test_unversioned_database_fails_fast_without_mutating_schema(database, monkeypatch):
    from app.database import init_db, reset_engine

    legacy_url = database()
    engine = create_engine(legacy_url)
    try:
        with engine.begin() as connection:
            for statement in _UNVERSIONED_SCHEMA.split(";"):
                if statement.strip():
                    connection.execute(text(statement))
    finally:
        engine.dispose()

    _activate(monkeypatch, legacy_url)
    before = _schema_columns(legacy_url)

    with pytest.raises(RuntimeError, match="Unversioned non-empty database"):
        init_db()

    reset_engine()
    after = _schema_columns(legacy_url)
    assert after == before
    assert "alembic_version" not in after
    engine = create_engine(legacy_url)
    try:
        with engine.connect() as connection:
            assert connection.execute(
                text("SELECT name, single_run FROM dags")
            ).all() == [("legacy", True)]
    finally:
        engine.dispose()
