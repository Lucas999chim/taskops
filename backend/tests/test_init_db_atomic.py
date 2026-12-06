"""Startup table creation and migration are one all-or-nothing unit.

A failed migration used to leave behind the empty tables ``create_all`` had
already created (and any columns it had added), so the next start ran against a
half-built schema. These tests fail a migration after ``create_all`` has run and
assert the database has exactly the shape it had before startup, then assert a
clean rerun converges on the schema a fresh database gets.

The PostgreSQL variants run when ``TEST_POSTGRES_URL`` points at a real server;
the CI PostgreSQL job sets it, so they are not skipped there.
"""

from __future__ import annotations

import os
import uuid

import pytest
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError

from app.config import get_settings
from app.models import Base

# Columns added by _migrate_schema. A legacy database is the current table
# shape with these removed (plus dags.single_run, which the migration replaces).
_DROPPED_COLUMNS = (
    ("auth_sessions", "expires_at"),
    ("auth_sessions", "last_used_at"),
    ("attempts", "read_only"),
    ("attempts", "lease_owner"),
    ("attempts", "lease_expires_at"),
    ("attempts", "heartbeat_at"),
    ("attempts", "retry_index"),
    ("attempts", "selected_edge"),
    ("attempts", "selected_nodes"),
    ("attempts", "failure_cause"),
    ("attempts", "cancel_requested_at"),
    ("dag_versions", "published"),
    ("dag_versions", "archived"),
    ("runs", "debug"),
    ("runs", "try_node_id"),
    ("runs", "dry_run"),
    ("runs", "scheduled"),
    ("runs", "worker_id"),
    ("runs", "heartbeat_at"),
    ("runs", "requeue_count"),
    ("runs", "inputs"),
    ("runs", "node_mode"),
    ("runs", "node_max_parallel"),
    ("runs", "last_progress_at"),
    ("dags", "schedule_enabled"),
    ("dags", "schedule_cron"),
    ("dags", "schedule_daily_time"),
    ("dags", "schedule_timezone"),
    ("dags", "schedule_start"),
    ("dags", "schedule_end"),
    ("dags", "schedule_catch_up"),
    ("dags", "schedule_cursor"),
    ("dags", "schedule_updated_at"),
    ("dags", "draft_definition"),
    ("data_sources", "password_ciphertext"),
    ("data_sources", "extra"),
    ("hosts", "password_ciphertext"),
    ("hosts", "private_key_ciphertext"),
    ("hosts", "extra"),
)

_DROPPED_INDEXES = (
    "ix_auth_sessions_expires_at",
    "ix_auth_sessions_last_used_at",
    "ix_attempts_ready",
    "ix_attempts_lease",
    "ix_attempts_owner",
    "ix_runs_node_mode",
    "ix_connection_slots_run_state",
)

# Older PostgreSQL schema with no foreign keys on connection_slots. The orphan
# slot below makes adding them fail, which is the N3 scenario.
_LEGACY_POSTGRES_WITH_ORPHAN = """
CREATE TABLE dags (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    single_run BOOLEAN NOT NULL DEFAULT false
);
CREATE TABLE runs (
    id SERIAL PRIMARY KEY,
    dag_id INTEGER NOT NULL,
    dag_version_id INTEGER NOT NULL,
    status VARCHAR(32) NOT NULL,
    triggered_by VARCHAR(255)
);
CREATE TABLE attempts (
    id SERIAL PRIMARY KEY,
    run_id INTEGER NOT NULL,
    node_id VARCHAR(255) NOT NULL,
    status VARCHAR(32) NOT NULL
);
CREATE TABLE connection_slots (
    id SERIAL PRIMARY KEY,
    attempt_id INTEGER NOT NULL UNIQUE,
    run_id INTEGER NOT NULL,
    worker_id VARCHAR(255) NOT NULL,
    connection_kind VARCHAR(16) NOT NULL,
    connection_id INTEGER NOT NULL,
    state VARCHAR(8) NOT NULL,
    polled_at TIMESTAMP NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT now(),
    CONSTRAINT ck_connection_slots_kind
        CHECK (connection_kind IN ('data_source', 'host'))
);
INSERT INTO connection_slots
    (attempt_id, run_id, worker_id, connection_kind, connection_id, state, polled_at)
VALUES (900001, 900001, 'worker', 'data_source', 1, 'waiting', now());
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
        yield "postgresql", make_url
    finally:
        for schema in schemas:
            _drop_postgres_schema(base, schema)


@pytest.fixture()
def postgres_database():
    """A factory for isolated PostgreSQL schemas, skipped without a server."""
    base = _postgres_base()
    if not base:
        pytest.skip("TEST_POSTGRES_URL is not set")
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


def _create_legacy_schema(url: str) -> None:
    """Build a database from the current tables minus the migration columns."""
    engine = create_engine(url)
    try:
        with engine.begin() as connection:
            Base.metadata.create_all(bind=connection)
            # A leaf table so create_all has something to recreate on startup.
            connection.execute(text("DROP TABLE run_input_files"))
            # Phase 2 tables must be absent so the legacy start proves they are
            # created by init_db.
            connection.execute(text("DROP TABLE IF EXISTS run_node_deps"))
            connection.execute(text("DROP TABLE IF EXISTS runtime_counters"))
            for index in _DROPPED_INDEXES:
                connection.execute(text(f"DROP INDEX IF EXISTS {index}"))
            for table, column in _DROPPED_COLUMNS:
                connection.execute(text(f"ALTER TABLE {table} DROP COLUMN {column}"))
            connection.execute(
                text(
                    "ALTER TABLE dags ADD COLUMN single_run BOOLEAN NOT NULL DEFAULT FALSE"
                )
            )
            connection.execute(
                text("INSERT INTO dags (name, single_run) VALUES ('legacy', TRUE)")
            )
    finally:
        engine.dispose()


def _fresh_schema(make_url, monkeypatch) -> dict[str, frozenset[str]]:
    from app.database import init_db

    url = make_url()
    _activate(monkeypatch, url)
    init_db()
    return _schema_columns(url)


def test_legacy_startup_converges_on_the_fresh_schema(database, monkeypatch):
    from app.database import init_db

    _, make_url = database
    fresh = _fresh_schema(make_url, monkeypatch)

    legacy_url = make_url()
    _create_legacy_schema(legacy_url)
    _activate(monkeypatch, legacy_url)
    init_db()
    init_db()  # idempotent: a second start must neither fail nor lose data

    assert _schema_columns(legacy_url) == fresh
    assert "single_run" not in _schema_columns(legacy_url)["dags"]
    assert "concurrency" in _schema_columns(legacy_url)["dags"]

    engine = create_engine(legacy_url)
    try:
        with engine.connect() as connection:
            assert connection.execute(
                text("SELECT name, concurrency FROM dags")
            ).all() == [("legacy", 1)]
    finally:
        engine.dispose()


def test_failed_migration_rolls_back_create_all(database, monkeypatch):
    import app.database as database_module
    from app.database import init_db, reset_engine

    _, make_url = database
    legacy_url = make_url()
    _create_legacy_schema(legacy_url)
    _activate(monkeypatch, legacy_url)
    before = _schema_columns(legacy_url)
    original = database_module._ensure_dag_draft
    state = {"fail": True}

    def flaky_migration(connection):
        if state["fail"]:
            raise RuntimeError("injected mid-migration failure")
        return original(connection)

    monkeypatch.setattr(database_module, "_ensure_dag_draft", flaky_migration)

    with pytest.raises(RuntimeError, match="injected mid-migration failure"):
        init_db()

    reset_engine()
    after_failure = _schema_columns(legacy_url)
    # create_all's recreated table is gone, the dropped columns are still gone,
    # and single_run is still present: startup left the database untouched.
    assert "run_input_files" not in after_failure
    assert "single_run" in after_failure["dags"]
    assert "expires_at" not in after_failure["auth_sessions"]
    assert after_failure == before

    state["fail"] = False
    _activate(monkeypatch, legacy_url)
    init_db()
    fresh = _fresh_schema(make_url, monkeypatch)
    assert _schema_columns(legacy_url) == fresh


def test_failed_node_migration_rolls_back_its_columns_and_tables(database, monkeypatch):
    """A failure inside the Phase 2 migration leaves no partial node schema."""
    import app.database as database_module
    from app.database import init_db, reset_engine

    _, make_url = database
    legacy_url = make_url()
    _create_legacy_schema(legacy_url)
    _activate(monkeypatch, legacy_url)
    before = _schema_columns(legacy_url)

    original = database_module._ensure_node_level_concurrency

    def flaky_migration(connection):
        original(connection)
        raise RuntimeError("injected node migration failure")

    monkeypatch.setattr(database_module, "_ensure_node_level_concurrency", flaky_migration)

    with pytest.raises(RuntimeError, match="injected node migration failure"):
        init_db()

    reset_engine()
    after_failure = _schema_columns(legacy_url)
    assert after_failure == before
    assert "lease_owner" not in after_failure["attempts"]
    assert "node_mode" not in after_failure["runs"]
    assert {"run_node_deps", "runtime_counters"}.isdisjoint(after_failure)

    monkeypatch.setattr(database_module, "_ensure_node_level_concurrency", original)
    _activate(monkeypatch, legacy_url)
    init_db()
    assert _schema_columns(legacy_url) == _fresh_schema(make_url, monkeypatch)


def test_postgres_orphan_rows_abort_without_partial_schema(postgres_database, monkeypatch):
    from app.database import init_db, reset_engine

    legacy_url = postgres_database()
    engine = create_engine(legacy_url)
    try:
        with engine.begin() as connection:
            for statement in _LEGACY_POSTGRES_WITH_ORPHAN.split(";"):
                if statement.strip():
                    connection.execute(text(statement))
    finally:
        engine.dispose()

    _activate(monkeypatch, legacy_url)
    before = _schema_columns(legacy_url)

    # The orphan slot makes the foreign-key migration fail after create_all has
    # created the missing tables. The whole startup unit must roll back.
    with pytest.raises(IntegrityError):
        init_db()

    reset_engine()
    after_failure = _schema_columns(legacy_url)
    assert set(after_failure) == set(before)
    assert after_failure == before

    engine = create_engine(legacy_url)
    try:
        with engine.begin() as connection:
            connection.execute(text("DELETE FROM connection_slots"))
    finally:
        engine.dispose()

    _activate(monkeypatch, legacy_url)
    init_db()
    init_db()

    fresh = _fresh_schema(postgres_database, monkeypatch)
    assert set(_schema_columns(legacy_url)) == set(fresh)
    migrated = _schema_columns(legacy_url)
    assert {"concurrency", "schedule_enabled", "draft_definition"} <= migrated["dags"]
    assert "single_run" not in migrated["dags"]
    assert {"expires_at", "last_used_at"} <= migrated["auth_sessions"]
    assert "read_only" in migrated["attempts"]
    assert {"lease_owner", "retry_index", "selected_edge", "selected_nodes"} <= migrated["attempts"]
    assert {"node_mode", "node_max_parallel", "last_progress_at"} <= migrated["runs"]
    assert {"run_node_deps", "runtime_counters"} <= set(migrated)

    engine = create_engine(legacy_url)
    try:
        with engine.connect() as connection:
            assert connection.execute(
                text("SELECT id, running_nodes FROM runtime_counters")
            ).all() == [(1, 0)]
    finally:
        engine.dispose()
