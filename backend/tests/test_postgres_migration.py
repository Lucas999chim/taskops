"""Old PostgreSQL schemas get the same idempotent migration as SQLite.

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
    assert {"concurrency", "schedule_enabled", "schedule_cron", "draft_definition"} <= _columns(
        legacy_postgres, "dags"
    )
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
    } <= _columns(legacy_postgres, "runs")
    assert "read_only" in _columns(legacy_postgres, "attempts")
    assert {"published", "archived"} <= _columns(legacy_postgres, "dag_versions")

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
