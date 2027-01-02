"""PostgreSQL startup contract: reject unversioned schemas, build fresh via Alembic.

The tests run only when TEST_POSTGRES_URL points at a real server; the CI
PostgreSQL job sets it, so they are not skipped there.
"""

from __future__ import annotations

import os
import uuid

import pytest
from sqlalchemy import create_engine, inspect, text

from app.config import get_settings

_OLD_SCHEMA = """
CREATE TABLE auth_sessions (
    id SERIAL PRIMARY KEY,
    token_hash VARCHAR(64) NOT NULL UNIQUE,
    username VARCHAR(255) NOT NULL,
    role VARCHAR(32) NOT NULL,
    auth_source VARCHAR(16) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT now(),
    revoked_at TIMESTAMP
);

CREATE TABLE dags (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    single_run BOOLEAN NOT NULL DEFAULT false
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
"""


@pytest.fixture()
def pg_schema(monkeypatch):
    base = os.environ.get("TEST_POSTGRES_URL", "").strip()
    if not base:
        pytest.skip("TEST_POSTGRES_URL is not set")
    schema = f"postgres_mig_{uuid.uuid4().hex[:12]}"
    admin = create_engine(base, isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    separator = "&" if "?" in base else "?"
    url = f"{base}{separator}options=-csearch_path%3D{schema}"

    from app.database import reset_engine

    monkeypatch.setenv("DATABASE_URL", url)
    get_settings.cache_clear()
    reset_engine()
    try:
        yield url
    finally:
        reset_engine()
        get_settings.cache_clear()
        with admin.connect() as connection:
            connection.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
        admin.dispose()


def _schema_shape(url: str) -> dict[str, frozenset[str]]:
    engine = create_engine(url)
    try:
        inspector = inspect(engine)
        return {
            table: frozenset(column["name"] for column in inspector.get_columns(table))
            for table in sorted(inspector.get_table_names())
        }
    finally:
        engine.dispose()


def _insert_slot(connection, attempt_id: int, run_id: int, state: str) -> None:
    connection.execute(
        text(
            "INSERT INTO connection_slots "
            "(attempt_id, run_id, worker_id, connection_kind, connection_id, state, polled_at) "
            "VALUES (:attempt, :run, 'worker', 'data_source', 1, :state, now())"
        ),
        {"attempt": attempt_id, "run": run_id, "state": state},
    )


def _slot_shape(url: str) -> tuple[set[str], str, str, set[str]]:
    engine = create_engine(url)
    try:
        inspector = inspect(engine)
        index_names = {index["name"] for index in inspector.get_indexes("connection_slots")}
        with engine.connect() as connection:
            unique_definition = connection.execute(
                text(
                    "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() "
                    "AND tablename = 'connection_slots' "
                    "AND indexname = 'uq_connection_slots_one_held_per_run'"
                )
            ).scalar()
        checks = " ".join(
            constraint.get("sqltext") or ""
            for constraint in inspector.get_check_constraints("connection_slots")
        )
        foreign_keys = {
            foreign_key.get("referred_table")
            for foreign_key in inspector.get_foreign_keys("connection_slots")
        }
        return index_names, unique_definition or "", checks, foreign_keys
    finally:
        engine.dispose()


def _columns(url: str, table: str) -> set[str]:
    engine = create_engine(url)
    try:
        return {column["name"] for column in inspect(engine).get_columns(table)}
    finally:
        engine.dispose()


def test_old_unversioned_postgres_schema_is_rejected_without_changes(pg_schema):
    from app.database import init_db

    engine = create_engine(pg_schema)
    try:
        with engine.begin() as connection:
            for statement in _OLD_SCHEMA.split(";"):
                if statement.strip():
                    connection.execute(text(statement))
            connection.execute(
                text("INSERT INTO dags (name, single_run) VALUES ('kept', TRUE)")
            )
    finally:
        engine.dispose()

    before = _schema_shape(pg_schema)
    with pytest.raises(RuntimeError, match="Unversioned non-empty database"):
        init_db()

    after = _schema_shape(pg_schema)
    assert after == before
    assert "alembic_version" not in after
    assert "single_run" in after["dags"]
    engine = create_engine(pg_schema)
    try:
        with engine.connect() as connection:
            assert connection.execute(
                text("SELECT name, single_run FROM dags")
            ).all() == [("kept", True)]
    finally:
        engine.dispose()


def test_fresh_postgres_schema_initializes_twice_with_expected_shape(pg_schema):
    from app.database import init_db

    init_db()
    init_db()

    assert {"expires_at", "last_used_at"} <= _columns(pg_schema, "auth_sessions")
    assert {
        "concurrency",
        "is_enabled",
        "schedule_enabled",
        "schedule_cron",
        "draft_definition",
        "active_version_id",
        "alert_on_failure",
        "alert_smtp_connection_id",
        "alert_http_connection_id",
        "alert_config",
        "sla_seconds",
    } <= _columns(pg_schema, "dags")
    assert "single_run" not in _columns(pg_schema, "dags")
    assert {
        "debug",
        "dry_run",
        "scheduled",
        "schedule_fire_key",
        "worker_id",
        "heartbeat_at",
        "requeue_count",
        "inputs",
        "sla_alerted_at",
        "node_mode",
        "node_max_parallel",
        "last_progress_at",
    } <= _columns(pg_schema, "runs")
    assert {
        "read_only",
        "lease_owner",
        "lease_expires_at",
        "heartbeat_at",
        "retry_index",
        "selected_edge",
        "selected_nodes",
        "failure_cause",
        "cancel_requested_at",
        "started_at",
        "finished_at",
        "error_summary",
    } <= _columns(pg_schema, "attempts")
    assert {"published", "archived"} <= _columns(pg_schema, "dag_versions")

    engine = create_engine(pg_schema)
    try:
        inspector = inspect(engine)
        with engine.connect() as connection:
            assert {"run_node_deps", "runtime_counters"} <= set(inspector.get_table_names())
            assert connection.execute(
                text("SELECT id, running_nodes FROM runtime_counters")
            ).all() == [(1, 0)]
            assert connection.execute(
                text("SELECT version_num FROM alembic_version")
            ).scalar_one() == "0012_simplify_acls"
        indexes = {index["name"] for index in inspector.get_indexes("auth_sessions")}
        assert {
            "ix_auth_sessions_expires_at",
            "ix_auth_sessions_last_used_at",
            "ix_auth_sessions_revoked_at",
        } <= indexes
        constraints = " ".join(
            constraint.get("sqltext") or ""
            for constraint in inspector.get_check_constraints("connection_slots")
        )
        assert "http_connection" in constraints
        assert "smtp_connection" in constraints
    finally:
        engine.dispose()


def test_connection_slots_allows_seats_per_node_on_fresh_schema(pg_schema):
    from app.database import init_db

    init_db()

    index_names, unique_definition, checks, foreign_keys = _slot_shape(pg_schema)
    assert "uq_connection_slots_one_held_per_run" not in index_names
    assert {
        "ix_connection_slots_run_state",
        "ix_connection_slots_target",
        "ix_connection_slots_run_id",
    } <= index_names
    assert unique_definition == ""
    assert "waiting" in checks and "held" in checks
    assert {"attempts", "runs"} <= foreign_keys

    engine = create_engine(pg_schema)
    try:
        with engine.begin() as connection:
            dag_id = connection.execute(
                text(
                    "INSERT INTO dags (name, concurrency, pass_output_to_downstream) "
                    "VALUES ('slot-task', 1, FALSE) RETURNING id"
                )
            ).scalar_one()
            version_id = connection.execute(
                text(
                    "INSERT INTO dag_versions (dag_id, version, definition, published, archived) "
                    "VALUES (:dag, 1, '{\"nodes\": [], \"edges\": []}', TRUE, FALSE) RETURNING id"
                ),
                {"dag": dag_id},
            ).scalar_one()
            run_id = connection.execute(
                text(
                    "INSERT INTO runs (dag_id, dag_version_id, status) "
                    "VALUES (:dag, :version, 'queued') RETURNING id"
                ),
                {"dag": dag_id, "version": version_id},
            ).scalar_one()
            attempt_ids = connection.execute(
                text(
                    "INSERT INTO attempts (run_id, node_id, attempt_number, status) VALUES "
                    "(:run, 'n1', 1, 'queued'), (:run, 'n2', 1, 'queued'), (:run, 'n3', 1, 'queued') "
                    "RETURNING id"
                ),
                {"run": run_id},
            ).scalars().all()
            _insert_slot(connection, attempt_ids[0], run_id, "waiting")
            _insert_slot(connection, attempt_ids[1], run_id, "held")
            _insert_slot(connection, attempt_ids[2], run_id, "held")
            held = connection.execute(
                text("SELECT count(*) FROM connection_slots WHERE state = 'held'")
            ).scalar()
            assert held == 2
    finally:
        engine.dispose()


def test_fresh_connection_tables_have_team_scope_fk(pg_schema):
    from app.database import init_db

    init_db()

    engine = create_engine(pg_schema)
    try:
        inspector = inspect(engine)
        for table in ("data_sources", "hosts", "http_connections", "smtp_connections"):
            assert "team_id" in {column["name"] for column in inspector.get_columns(table)}, table
            referred = {
                fk.get("referred_table")
                for fk in inspector.get_foreign_keys(table)
                if list(fk.get("constrained_columns") or []) == ["team_id"]
            }
            assert referred == {"teams"}, table
    finally:
        engine.dispose()
