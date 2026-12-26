"""Old PostgreSQL schemas get the same idempotent migration as a fresh database.

The test runs only when TEST_POSTGRES_URL points at a real server; the CI
PostgreSQL job sets it, so this is not skipped there.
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

CREATE TABLE dag_versions (
    id SERIAL PRIMARY KEY,
    dag_id INTEGER NOT NULL,
    version INTEGER NOT NULL,
    definition JSON NOT NULL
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
def legacy_postgres(tmp_path, monkeypatch):
    base = os.environ.get("TEST_POSTGRES_URL", "").strip()
    if not base:
        pytest.skip("TEST_POSTGRES_URL is not set")
    schema = f"legacy_{uuid.uuid4().hex[:12]}"
    admin = create_engine(base, isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    separator = "&" if "?" in base else "?"
    url = f"{base}{separator}options=-csearch_path%3D{schema}"

    from app.database import get_engine, reset_engine

    engine = create_engine(url)
    try:
        with engine.begin() as connection:
            for statement in _OLD_SCHEMA.split(";"):
                if statement.strip():
                    connection.execute(text(statement))
        monkeypatch.setenv("DATABASE_URL", url)
        get_settings.cache_clear()
        reset_engine()
        yield url
    finally:
        reset_engine()
        get_settings.cache_clear()
        engine.dispose()
        with admin.connect() as connection:
            connection.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
        admin.dispose()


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
        index_names = {index["name"] for index in inspect(engine).get_indexes("connection_slots")}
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
            for constraint in inspect(engine).get_check_constraints("connection_slots")
        )
        foreign_keys = {
            foreign_key.get("referred_table")
            for foreign_key in inspect(engine).get_foreign_keys("connection_slots")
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


def test_old_postgres_schema_migrates_twice(legacy_postgres, monkeypatch):
    from app.database import init_db

    init_db()
    init_db()  # idempotent: a second start must not fail

    assert {"expires_at", "last_used_at"} <= _columns(legacy_postgres, "auth_sessions")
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
    } <= _columns(legacy_postgres, "dags")
    assert "single_run" not in _columns(legacy_postgres, "dags")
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
    } <= _columns(legacy_postgres, "runs")
    assert "read_only" in _columns(legacy_postgres, "attempts")
    assert {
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
    } <= _columns(legacy_postgres, "attempts")
    assert {"node_mode", "node_max_parallel", "last_progress_at"} <= _columns(
        legacy_postgres, "runs"
    )
    assert {"published", "archived"} <= _columns(legacy_postgres, "dag_versions")

    engine = create_engine(legacy_postgres)
    try:
        with engine.connect() as connection:
            tables = set(
                inspect(connection).get_table_names()
            )
            assert {"run_node_deps", "runtime_counters"} <= tables
            assert connection.execute(
                text("SELECT id, running_nodes FROM runtime_counters")
            ).all() == [(1, 0)]
            counters = connection.execute(
                text("SELECT to_regclass('run_node_deps')")
            ).scalar()
            assert counters == "run_node_deps"
            active_foreign_keys = [
                fk
                for fk in inspect(connection).get_foreign_keys("dags")
                if list(fk.get("constrained_columns") or []) == ["active_version_id"]
            ]
            assert len(active_foreign_keys) == 1
            assert active_foreign_keys[0]["referred_table"] == "dag_versions"
            assert (active_foreign_keys[0].get("options") or {}).get(
                "ondelete", ""
            ).upper() == "SET NULL"
            dag_indexes = {index["name"] for index in inspect(connection).get_indexes("dags")}
            assert "ix_dags_active_version_id" in dag_indexes
            assert "ix_dags_alert_smtp_connection_id" in dag_indexes
            assert "ix_dags_alert_http_connection_id" in dag_indexes
            alert_fks = {
                tuple(fk.get("constrained_columns") or []): fk
                for fk in inspect(connection).get_foreign_keys("dags")
                if (fk.get("constrained_columns") or [])
                and (fk.get("constrained_columns") or [])[0]
                in {"alert_smtp_connection_id", "alert_http_connection_id"}
            }
            assert set(alert_fks) == {
                ("alert_smtp_connection_id",),
                ("alert_http_connection_id",),
            }
            assert alert_fks[("alert_smtp_connection_id",)]["referred_table"] == "smtp_connections"
            assert alert_fks[("alert_http_connection_id",)]["referred_table"] == "http_connections"
            for foreign_key in alert_fks.values():
                assert (foreign_key.get("options") or {}).get("ondelete", "").upper() == "RESTRICT"
            assert connection.execute(
                text("SELECT version_num FROM alembic_version")
            ).scalar_one() == "0009_users_admin_drop_mappings"
    finally:
        engine.dispose()

    engine = create_engine(legacy_postgres)
    try:
        indexes = {index["name"] for index in inspect(engine).get_indexes("auth_sessions")}
        constraints = " ".join(
            constraint.get("sqltext") or ""
            for constraint in inspect(engine).get_check_constraints("connection_slots")
        )
    finally:
        engine.dispose()
    assert {
        "ix_auth_sessions_expires_at",
        "ix_auth_sessions_last_used_at",
        "ix_auth_sessions_revoked_at",
    } <= indexes
    assert "http_connection" in constraints
    assert "smtp_connection" in constraints


def test_connection_slots_allows_seats_per_node(legacy_postgres, monkeypatch):
    from app.database import init_db

    init_db()

    index_names, unique_definition, checks, foreign_keys = _slot_shape(legacy_postgres)
    assert "uq_connection_slots_one_held_per_run" not in index_names
    assert {
        "ix_connection_slots_run_state",
        "ix_connection_slots_target",
        "ix_connection_slots_run_id",
    } <= index_names
    assert unique_definition == ""
    assert "waiting" in checks and "held" in checks
    assert {"attempts", "runs"} <= foreign_keys

    engine = create_engine(legacy_postgres)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO runs (id, dag_id, dag_version_id, status) "
                    "VALUES (1, 1, 1, 'queued')"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO attempts (id, run_id, node_id, status) VALUES "
                    "(1, 1, 'n', 'queued'), (2, 1, 'n', 'queued'), (3, 1, 'n', 'queued')"
                )
            )
            _insert_slot(connection, 1, 1, "waiting")
            _insert_slot(connection, 2, 1, "held")
            # Two different nodes of the same run may hold a seat at once.
            _insert_slot(connection, 3, 1, "held")
            held = connection.execute(
                text("SELECT count(*) FROM connection_slots WHERE state = 'held'")
            ).scalar()
            assert held == 2
    finally:
        engine.dispose()


def test_full_unique_index_is_replaced_with_a_non_unique_run_state_index(
    legacy_postgres, monkeypatch
):
    from app.database import init_db

    engine = create_engine(legacy_postgres)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "CREATE UNIQUE INDEX uq_connection_slots_one_held_per_run "
                    "ON connection_slots (run_id)"
                )
            )
    finally:
        engine.dispose()

    init_db()

    index_names, unique_definition, _, _ = _slot_shape(legacy_postgres)
    assert "uq_connection_slots_one_held_per_run" not in index_names
    assert "ix_connection_slots_run_state" in index_names
    assert unique_definition == ""

    engine = create_engine(legacy_postgres)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO runs (id, dag_id, dag_version_id, status) "
                    "VALUES (1, 1, 1, 'queued')"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO attempts (id, run_id, node_id, status) VALUES "
                    "(1, 1, 'n', 'queued'), (2, 1, 'n', 'queued')"
                )
            )
            # Two held seats for one run must be allowed in node mode.
            _insert_slot(connection, 1, 1, "held")
            _insert_slot(connection, 2, 1, "held")
    finally:
        engine.dispose()


def test_legacy_connection_tables_gain_team_scope_without_losing_rows(legacy_postgres, monkeypatch):
    from app.database import init_db

    engine = create_engine(legacy_postgres)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "CREATE TABLE data_sources ("
                    "id SERIAL PRIMARY KEY, name VARCHAR(255) NOT NULL UNIQUE, "
                    "jdbc_url VARCHAR(1024), driver VARCHAR(255), username VARCHAR(255), "
                    "password_ref VARCHAR(255), password_ciphertext TEXT, extra JSON, "
                    "max_concurrency INTEGER, "
                    "created_at TIMESTAMP NOT NULL DEFAULT now(), "
                    "updated_at TIMESTAMP NOT NULL DEFAULT now())"
                )
            )
            connection.execute(
                text(
                    "CREATE TABLE hosts ("
                    "id SERIAL PRIMARY KEY, name VARCHAR(255) NOT NULL UNIQUE, "
                    "hostname VARCHAR(255) NOT NULL, port INTEGER NOT NULL DEFAULT 22, "
                    "username VARCHAR(255), credential_ref VARCHAR(255), "
                    "password_ciphertext TEXT, private_key_ciphertext TEXT, extra JSON, "
                    "max_concurrency INTEGER, "
                    "created_at TIMESTAMP NOT NULL DEFAULT now(), "
                    "updated_at TIMESTAMP NOT NULL DEFAULT now())"
                )
            )
            connection.execute(
                text(
                    "CREATE TABLE http_connections ("
                    "id SERIAL PRIMARY KEY, name VARCHAR(255) NOT NULL UNIQUE, "
                    "base_url VARCHAR(1024) NOT NULL, username VARCHAR(255), "
                    "password_ciphertext TEXT, max_concurrency INTEGER, "
                    "created_at TIMESTAMP NOT NULL DEFAULT now(), "
                    "updated_at TIMESTAMP NOT NULL DEFAULT now())"
                )
            )
            connection.execute(
                text(
                    "CREATE TABLE smtp_connections ("
                    "id SERIAL PRIMARY KEY, name VARCHAR(255) NOT NULL UNIQUE, "
                    "host VARCHAR(255) NOT NULL, port INTEGER NOT NULL DEFAULT 587, "
                    "security VARCHAR(16) NOT NULL DEFAULT 'starttls', "
                    "username VARCHAR(255), password_ciphertext TEXT, "
                    "from_address VARCHAR(320) NOT NULL, max_concurrency INTEGER, "
                    "created_at TIMESTAMP NOT NULL DEFAULT now(), "
                    "updated_at TIMESTAMP NOT NULL DEFAULT now())"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO data_sources (name, jdbc_url) "
                    "VALUES ('legacy-db', 'jdbc:postgresql://db:5432/app')"
                )
            )
            connection.execute(
                text("INSERT INTO hosts (name, hostname) VALUES ('legacy-host', '10.0.0.5')")
            )
            connection.execute(
                text(
                    "INSERT INTO http_connections (name, base_url) "
                    "VALUES ('legacy-http', 'https://example.test')"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO smtp_connections (name, host, from_address) "
                    "VALUES ('legacy-smtp', 'smtp.example.test', 'ops@example.test')"
                )
            )
    finally:
        engine.dispose()

    init_db()
    init_db()

    for table in ("data_sources", "hosts", "http_connections", "smtp_connections"):
        assert "team_id" in _columns(legacy_postgres, table), table
        engine = create_engine(legacy_postgres)
        try:
            with engine.connect() as connection:
                assert connection.execute(
                    text(f"SELECT count(*) FROM {table} WHERE team_id IS NULL")
                ).scalar_one() == 1
                referred = {
                    fk.get("referred_table")
                    for fk in inspect(connection).get_foreign_keys(table)
                    if list(fk.get("constrained_columns") or []) == ["team_id"]
                }
                assert referred == {"teams"}, table
        finally:
            engine.dispose()
