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
from sqlalchemy.exc import IntegrityError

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


def _index_definition(url: str, name: str) -> str:
    return _scalar(
        url,
        "SELECT indexdef FROM pg_indexes "
        f"WHERE schemaname = current_schema() AND indexname = '{name}'",
    ) or ""


def _example_key_index_is_partial(url: str) -> bool:
    definition = _index_definition(url, "ux_dags_example_key")
    return (
        "UNIQUE INDEX" in definition
        and "example_key" in definition
        and "WHERE (example_key IS NOT NULL)" in definition
    )


def test_fresh_database_starts_at_head_with_triggers(database):
    from app.database import init_db

    init_db()
    init_db()

    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0002_connection_team_scope"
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
    assert _example_key_index_is_partial(database)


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
            # A pre-Alembic database has the partial unique index, but the
            # model and the baseline revision must also declare it.
            connection.execute(text("DROP INDEX ux_dags_example_key"))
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

    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0002_connection_team_scope"
    assert "schedule_cron" in _columns(database, "dags")
    assert "read_only" in _columns(database, "attempts")
    assert {"run_node_deps", "runtime_counters"} <= _tables(database)
    assert _scalar(database, "SELECT concurrency FROM dags WHERE name = 'kept'") == 2
    assert _example_key_index_is_partial(database)
    assert {
        "audits_no_update",
        "audits_no_delete",
        "attempts_readonly_no_update",
        "runs_inputs_pinned",
        "run_input_files_no_update",
        "run_input_files_no_delete",
    } <= _triggers(database)

    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            connection.execute(
                text("INSERT INTO dags (name, example_key) VALUES ('one', 'same-key')")
            )
        with pytest.raises(IntegrityError):
            with engine.begin() as connection:
                connection.execute(
                    text("INSERT INTO dags (name, example_key) VALUES ('two', 'same-key')")
                )
    finally:
        engine.dispose()

    from app.database import _alembic_config, get_engine, reset_engine

    engine = get_engine()
    try:
        with engine.begin() as connection:
            command.check(_alembic_config(connection))
    finally:
        reset_engine()


def test_legacy_adoption_stamps_the_baseline_revision(database, monkeypatch):
    import app.database as database_module

    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            Base.metadata.create_all(bind=connection)
            connection.execute(text("ALTER TABLE dags DROP COLUMN schedule_cron"))
    finally:
        engine.dispose()

    stamps: list[str] = []
    original = database_module.command.stamp

    def record_stamp(config, revision):
        stamps.append(revision)
        return original(config, revision)

    monkeypatch.setattr(database_module.command, "stamp", record_stamp)
    database_module.init_db()

    assert stamps == ["0001_baseline"]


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
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0002_connection_team_scope"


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
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0002_connection_team_scope"


def _foreign_keys(url: str, table: str) -> list[dict]:
    engine = create_engine(url)
    try:
        return inspect(engine).get_foreign_keys(table)
    finally:
        engine.dispose()


def _index_names(url: str, table: str) -> set[str]:
    engine = create_engine(url)
    try:
        return {index["name"] for index in inspect(engine).get_indexes(table)}
    finally:
        engine.dispose()


def _run_alembic(database: str, action: str, revision: str) -> None:
    """Run a revision through an owned connection, like ``init_db`` does.

    Leaving ``connection`` unset takes the CLI path, whose ``fileConfig`` call
    disables existing loggers for the rest of the pytest process.
    """
    from app.database import _alembic_config

    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            getattr(command, action)(_alembic_config(connection), revision)
    finally:
        engine.dispose()


def test_connection_team_scope_migration_round_trip_keeps_existing_rows_global(database):
    from app.database import _alembic_config

    _run_alembic(database, "upgrade", "0001_baseline")
    tables = ("data_sources", "hosts", "http_connections", "smtp_connections")
    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            team_id = connection.execute(
                text("INSERT INTO teams (name) VALUES ('Team A') RETURNING id")
            ).scalar_one()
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
                    "INSERT INTO smtp_connections "
                    "(name, host, port, security, from_address) "
                    "VALUES ('legacy-smtp', 'smtp.example.test', 587, 'starttls', 'ops@example.test')"
                )
            )
    finally:
        engine.dispose()

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0002_connection_team_scope"
    for table in tables:
        assert "team_id" in _columns(database, table), table
        assert f"ix_{table}_team_id" in _index_names(database, table), table
        foreign_keys = [
            fk
            for fk in _foreign_keys(database, table)
            if list(fk.get("constrained_columns") or []) == ["team_id"]
        ]
        assert len(foreign_keys) == 1, (table, foreign_keys)
        assert foreign_keys[0]["referred_table"] == "teams"
        assert (foreign_keys[0].get("options") or {}).get("ondelete", "").upper() == "SET NULL"
        assert _scalar(database, f"SELECT count(*) FROM {table} WHERE team_id IS NULL") == 1

    # The foreign key keeps its ON DELETE SET NULL contract at the database
    # level even if a row is removed outside the guarded admin route.
    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            connection.execute(
                text("UPDATE data_sources SET team_id = :team WHERE name = 'legacy-db'"),
                {"team": team_id},
            )
            connection.execute(text("DELETE FROM teams WHERE id = :team"), {"team": team_id})
            assert connection.execute(
                text("SELECT team_id FROM data_sources WHERE name = 'legacy-db'")
            ).scalar_one() is None
    finally:
        engine.dispose()

    _run_alembic(database, "downgrade", "0001_baseline")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0001_baseline"
    for table in tables:
        assert "team_id" not in _columns(database, table), table
        assert f"ix_{table}_team_id" not in _index_names(database, table), table
        assert not any(
            list(fk.get("constrained_columns") or []) == ["team_id"]
            for fk in _foreign_keys(database, table)
        ), table
        assert _scalar(database, f"SELECT count(*) FROM {table}") == 1

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0002_connection_team_scope"
    for table in tables:
        assert "team_id" in _columns(database, table), table
        assert _scalar(database, f"SELECT count(*) FROM {table} WHERE team_id IS NULL") == 1
    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            command.check(_alembic_config(connection))
    finally:
        engine.dispose()
