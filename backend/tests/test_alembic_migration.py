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
import sqlalchemy as sa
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

    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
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
    for table, constraint in (
        ("folder_acls", "uq_folder_acls_folder_subject"),
        ("task_acls", "uq_task_acls_dag_subject"),
    ):
        assert "effect" not in _columns(database, table)
        assert constraint in _unique_constraint_names(database, table)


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

    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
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
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"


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
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"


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
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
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
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    for table in tables:
        assert "team_id" in _columns(database, table), table
        assert _scalar(database, f"SELECT count(*) FROM {table} WHERE team_id IS NULL") == 1
    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            command.check(_alembic_config(connection))
    finally:
        engine.dispose()


def _active_foreign_key(url: str) -> dict | None:
    engine = create_engine(url)
    try:
        for foreign_key in inspect(engine).get_foreign_keys("dags"):
            if list(foreign_key.get("constrained_columns") or []) == ["active_version_id"]:
                return foreign_key
    finally:
        engine.dispose()
    return None


def test_dag_active_version_migration_round_trip_keeps_existing_rows(database):
    lineage = "0002_connection_team_scope"
    _run_alembic(database, "upgrade", lineage)
    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            dag_id = connection.execute(
                text(
                    "INSERT INTO dags (name, concurrency, pass_output_to_downstream) "
                    "VALUES ('legacy-task', 1, FALSE) RETURNING id"
                )
            ).scalar_one()
            version_id = connection.execute(
                text(
                    "INSERT INTO dag_versions (dag_id, version, definition, published, archived) "
                    "VALUES (:dag, 1, '{\"nodes\": [], \"edges\": []}', TRUE, FALSE) "
                    "RETURNING id"
                ),
                {"dag": dag_id},
            ).scalar_one()
    finally:
        engine.dispose()

    assert "active_version_id" not in _columns(database, "dags")
    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert "active_version_id" in _columns(database, "dags")
    assert _scalar(database, "SELECT count(*) FROM dags WHERE active_version_id IS NULL") == 1
    assert "ix_dags_active_version_id" in _index_names(database, "dags")
    foreign_key = _active_foreign_key(database)
    assert foreign_key is not None
    assert foreign_key.get("name") == "fk_dags_active_version_id"
    assert foreign_key["referred_table"] == "dag_versions"
    assert (foreign_key.get("options") or {}).get("ondelete", "").upper() == "SET NULL"

    # The foreign key keeps its ON DELETE SET NULL contract at the database
    # level: removing a version clears the dangling active pointer.
    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            connection.execute(
                text("UPDATE dags SET active_version_id = :version WHERE id = :dag"),
                {"version": version_id, "dag": dag_id},
            )
            connection.execute(
                text("DELETE FROM dag_versions WHERE id = :version"),
                {"version": version_id},
            )
            assert connection.execute(
                text("SELECT active_version_id FROM dags WHERE id = :dag"),
                {"dag": dag_id},
            ).scalar_one() is None
            version_id = connection.execute(
                text(
                    "INSERT INTO dag_versions (dag_id, version, definition, published, archived) "
                    "VALUES (:dag, 2, '{\"nodes\": [], \"edges\": []}', TRUE, FALSE) "
                    "RETURNING id"
                ),
                {"dag": dag_id},
            ).scalar_one()
            connection.execute(
                text("UPDATE dags SET active_version_id = :version WHERE id = :dag"),
                {"version": version_id, "dag": dag_id},
            )
    finally:
        engine.dispose()

    _run_alembic(database, "downgrade", lineage)
    assert _scalar(database, "SELECT version_num FROM alembic_version") == lineage
    assert "active_version_id" not in _columns(database, "dags")
    assert "ix_dags_active_version_id" not in _index_names(database, "dags")
    assert _active_foreign_key(database) is None
    assert _scalar(database, "SELECT count(*) FROM dags WHERE name = 'legacy-task'") == 1
    assert _scalar(database, "SELECT count(*) FROM dag_versions WHERE dag_id = 1") == 1

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert "active_version_id" in _columns(database, "dags")
    assert _scalar(database, "SELECT count(*) FROM dags WHERE active_version_id IS NULL") == 1
    assert "ix_dags_active_version_id" in _index_names(database, "dags")
    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            from app.database import _alembic_config

            command.check(_alembic_config(connection))
    finally:
        engine.dispose()


def test_dag_failure_alerts_migration_round_trip_keeps_existing_rows(database):
    lineage = "0003_dag_active_version"
    _run_alembic(database, "upgrade", lineage)
    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            smtp_id = connection.execute(
                text(
                    "INSERT INTO smtp_connections "
                    "(name, host, port, security, from_address) "
                    "VALUES ('alert-smtp', 'smtp.example.test', 587, 'starttls', "
                    "'ops@example.test') RETURNING id"
                )
            ).scalar_one()
            http_id = connection.execute(
                text(
                    "INSERT INTO http_connections (name, base_url) "
                    "VALUES ('alert-http', 'https://hooks.example.test') RETURNING id"
                )
            ).scalar_one()
            dag_id = connection.execute(
                text(
                    "INSERT INTO dags (name, concurrency, pass_output_to_downstream) "
                    "VALUES ('existing-task', 1, FALSE) RETURNING id"
                )
            ).scalar_one()
    finally:
        engine.dispose()

    assert "alert_on_failure" not in _columns(database, "dags")
    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert {
        "alert_on_failure",
        "alert_smtp_connection_id",
        "alert_http_connection_id",
        "alert_config",
    } <= _columns(database, "dags")
    assert _scalar(
        database, "SELECT alert_on_failure FROM dags WHERE name = 'existing-task'"
    ) is False
    assert _scalar(
        database, "SELECT alert_config FROM dags WHERE name = 'existing-task'"
    ) is None
    indexes = _index_names(database, "dags")
    assert "ix_dags_alert_smtp_connection_id" in indexes
    assert "ix_dags_alert_http_connection_id" in indexes
    alerts_fk = {
        tuple(fk.get("constrained_columns") or []): fk
        for fk in _foreign_keys(database, "dags")
        if (fk.get("constrained_columns") or [])
        and (fk.get("constrained_columns") or [])[0]
        in {"alert_smtp_connection_id", "alert_http_connection_id"}
    }
    assert alerts_fk[("alert_smtp_connection_id",)]["referred_table"] == "smtp_connections"
    assert alerts_fk[("alert_http_connection_id",)]["referred_table"] == "http_connections"
    for foreign_key in alerts_fk.values():
        assert (foreign_key.get("options") or {}).get("ondelete", "").upper() == "RESTRICT"

    # The RESTRICT foreign keys protect bound connections even below the API.
    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "UPDATE dags SET alert_on_failure = TRUE, "
                    "alert_smtp_connection_id = :smtp, alert_http_connection_id = :http "
                    "WHERE id = :dag"
                ),
                {"smtp": smtp_id, "http": http_id, "dag": dag_id},
            )
        with pytest.raises(IntegrityError):
            with engine.begin() as connection:
                connection.execute(
                    text("DELETE FROM smtp_connections WHERE id = :id"), {"id": smtp_id}
                )
        with pytest.raises(IntegrityError):
            with engine.begin() as connection:
                connection.execute(
                    text("DELETE FROM http_connections WHERE id = :id"), {"id": http_id}
                )
        with engine.begin() as connection:
            connection.execute(
                text(
                    "UPDATE dags SET alert_on_failure = FALSE, "
                    "alert_smtp_connection_id = NULL, alert_http_connection_id = NULL "
                    "WHERE id = :dag"
                ),
                {"dag": dag_id},
            )
    finally:
        engine.dispose()

    _run_alembic(database, "downgrade", lineage)
    assert _scalar(database, "SELECT version_num FROM alembic_version") == lineage
    remaining = _columns(database, "dags")
    assert not remaining & {
        "alert_on_failure",
        "alert_smtp_connection_id",
        "alert_http_connection_id",
        "alert_config",
    }
    indexes = _index_names(database, "dags")
    assert "ix_dags_alert_smtp_connection_id" not in indexes
    assert "ix_dags_alert_http_connection_id" not in indexes
    assert _scalar(database, "SELECT count(*) FROM dags WHERE name = 'existing-task'") == 1
    assert _scalar(database, "SELECT count(*) FROM smtp_connections") == 1
    assert _scalar(database, "SELECT count(*) FROM http_connections") == 1

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert "alert_on_failure" in _columns(database, "dags")
    assert _scalar(
        database, "SELECT alert_on_failure FROM dags WHERE name = 'existing-task'"
    ) is False


def test_dag_active_version_migration_round_trip_on_sqlite(tmp_path):
    """The active-version and failure-alert revisions round-trip on SQLite."""
    from pathlib import Path

    from alembic import command as alembic_command
    from alembic.config import Config

    backend_root = Path(__file__).resolve().parents[1]
    sqlite_path = tmp_path / "active-version.sqlite3"
    engine = create_engine(f"sqlite:///{sqlite_path}")
    try:
        with engine.begin() as connection:
            connection.execute(
                text("CREATE TABLE dags (id INTEGER PRIMARY KEY, name VARCHAR(255) NOT NULL)")
            )
            connection.execute(
                text(
                    "CREATE TABLE dag_versions ("
                    "id INTEGER PRIMARY KEY, "
                    "dag_id INTEGER NOT NULL REFERENCES dags(id), "
                    "version INTEGER NOT NULL, definition JSON NOT NULL)"
                )
            )
            connection.execute(
                text(
                    "CREATE TABLE alembic_version "
                    "(version_num VARCHAR(32) NOT NULL PRIMARY KEY)"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO alembic_version (version_num) "
                    "VALUES ('0002_connection_team_scope')"
                )
            )
            connection.execute(text("INSERT INTO dags (id, name) VALUES (1, 'sqlite-task')"))
            connection.execute(
                text(
                    "INSERT INTO dag_versions (id, dag_id, version, definition) "
                    "VALUES (1, 1, 1, '{\"nodes\": [], \"edges\": []}')"
                )
            )
        config = Config(str(backend_root / "alembic.ini"))
        config.set_main_option("script_location", str(backend_root / "alembic"))
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            alembic_command.upgrade(config, "head")
        with engine.begin() as connection:
            columns = {column["name"] for column in inspect(connection).get_columns("dags")}
            indexes = {index["name"] for index in inspect(connection).get_indexes("dags")}
            foreign_keys = [
                fk
                for fk in inspect(connection).get_foreign_keys("dags")
                if list(fk.get("constrained_columns") or []) == ["active_version_id"]
            ]
            assert "active_version_id" in columns
            assert "sla_seconds" in columns
            assert "ix_dags_active_version_id" in indexes
            assert len(foreign_keys) == 1
            assert foreign_keys[0]["referred_table"] == "dag_versions"
            assert connection.execute(text("SELECT count(*) FROM dags")).scalar_one() == 1
            assert connection.execute(
                text("SELECT version_num FROM alembic_version")
            ).scalar_one() == "0012_simplify_acls"

        with engine.begin() as connection:
            config.attributes["connection"] = connection
            alembic_command.downgrade(config, "0002_connection_team_scope")
        with engine.begin() as connection:
            columns = {column["name"] for column in inspect(connection).get_columns("dags")}
            indexes = {index["name"] for index in inspect(connection).get_indexes("dags")}
            foreign_keys = [
                fk
                for fk in inspect(connection).get_foreign_keys("dags")
                if list(fk.get("constrained_columns") or []) == ["active_version_id"]
            ]
            assert "active_version_id" not in columns
            assert "sla_seconds" not in columns
            assert "ix_dags_active_version_id" not in indexes
            assert foreign_keys == []
            assert connection.execute(text("SELECT count(*) FROM dags")).scalar_one() == 1
            assert connection.execute(
                text("SELECT version_num FROM alembic_version")
            ).scalar_one() == "0002_connection_team_scope"

        with engine.begin() as connection:
            config.attributes["connection"] = connection
            alembic_command.upgrade(config, "head")
        with engine.begin() as connection:
            columns = {column["name"] for column in inspect(connection).get_columns("dags")}
            assert "active_version_id" in columns
            assert connection.execute(text("SELECT count(*) FROM dags")).scalar_one() == 1
    finally:
        engine.dispose()


def _variable_global_index_is_partial(url: str) -> bool:
    definition = _index_definition(url, "ux_variables_global_key")
    return (
        "UNIQUE INDEX" in definition
        and "team_id IS NULL" in definition
        and "key" in definition
    )


def test_variables_migration_round_trip_and_constraints(database):
    assert "variables" not in _tables(database)
    _run_alembic(database, "upgrade", "0004_dag_failure_alerts")
    assert "variables" not in _tables(database)

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert "variables" in _tables(database)
    assert {
        "id",
        "key",
        "value",
        "is_secret",
        "description",
        "team_id",
        "created_at",
        "updated_at",
    } <= _columns(database, "variables")
    assert "ix_variables_team_id" in _index_names(database, "variables")
    assert _variable_global_index_is_partial(database)
    foreign_keys = [
        fk
        for fk in _foreign_keys(database, "variables")
        if list(fk.get("constrained_columns") or []) == ["team_id"]
    ]
    assert len(foreign_keys) == 1, foreign_keys
    assert foreign_keys[0]["referred_table"] == "teams"
    assert (foreign_keys[0].get("options") or {}).get("ondelete", "").upper() == "SET NULL"

    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            team_a = connection.execute(
                text("INSERT INTO teams (name) VALUES ('Variables A') RETURNING id")
            ).scalar_one()
            team_b = connection.execute(
                text("INSERT INTO teams (name) VALUES ('Variables B') RETURNING id")
            ).scalar_one()
            connection.execute(
                text(
                    "INSERT INTO variables (key, value) VALUES ('API_HOST', 'global.example')"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO variables (key, value, team_id) "
                    "VALUES ('API_HOST', 'a.example', :team)"
                ),
                {"team": team_a},
            )
            connection.execute(
                text(
                    "INSERT INTO variables (key, value, team_id) "
                    "VALUES ('API_HOST', 'b.example', :team)"
                ),
                {"team": team_b},
            )
            # Defaults populate the required columns when callers omit them.
            row = connection.execute(
                text(
                    "SELECT is_secret, description FROM variables "
                    "WHERE key = 'API_HOST' AND team_id IS NULL"
                )
            ).one()
            assert row.is_secret is False
            assert row.description == ""

        # A second Global row with the same key violates the partial unique index.
        with pytest.raises(IntegrityError):
            with engine.begin() as connection:
                connection.execute(
                    text(
                        "INSERT INTO variables (key, value) "
                        "VALUES ('API_HOST', 'duplicate.example')"
                    )
                )
        # The same key twice in one team violates (team_id, key).
        with pytest.raises(IntegrityError):
            with engine.begin() as connection:
                connection.execute(
                    text(
                        "INSERT INTO variables (key, value, team_id) "
                        "VALUES ('API_HOST', 'duplicate.example', :team)"
                    ),
                    {"team": team_a},
                )
        # Removing a team keeps a unique-key row and clears team_id (SET NULL).
        with engine.begin() as connection:
            connection.execute(
                text("DELETE FROM variables WHERE key = 'API_HOST' AND team_id = :team"),
                {"team": team_b},
            )
            connection.execute(
                text(
                    "INSERT INTO variables (key, value, team_id) "
                    "VALUES ('TEAM_ONLY', 'kept', :team)"
                ),
                {"team": team_b},
            )
            connection.execute(text("DELETE FROM teams WHERE id = :team"), {"team": team_b})
            assert connection.execute(
                text("SELECT team_id FROM variables WHERE key = 'TEAM_ONLY'")
            ).scalar_one() is None
    finally:
        engine.dispose()

    _run_alembic(database, "downgrade", "0004_dag_failure_alerts")
    assert "variables" not in _tables(database)
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0004_dag_failure_alerts"

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert "variables" in _tables(database)
    assert _variable_global_index_is_partial(database)


def _check_constraints(url: str, table: str) -> dict[str, str]:
    engine = create_engine(url)
    try:
        return {
            str(constraint.get("name")): str(constraint.get("sqltext") or "")
            for constraint in inspect(engine).get_check_constraints(table)
        }
    finally:
        engine.dispose()


def test_dag_sla_alerts_migration_round_trip_and_constraints(database):
    assert _tables(database) == set()
    _run_alembic(database, "upgrade", "0005_variables")
    assert "sla_seconds" not in _columns(database, "dags")
    assert "sla_alerted_at" not in _columns(database, "runs")

    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            dag_id = connection.execute(
                text(
                    "INSERT INTO dags (name, concurrency, pass_output_to_downstream) "
                    "VALUES ('sla-existing-task', 1, FALSE) RETURNING id"
                )
            ).scalar_one()
            version_id = connection.execute(
                text(
                    "INSERT INTO dag_versions (dag_id, version, definition, published) "
                    "VALUES (:dag, 1, '{\"nodes\": [], \"edges\": []}'::json, TRUE) "
                    "RETURNING id"
                ),
                {"dag": dag_id},
            ).scalar_one()
            run_id = connection.execute(
                text(
                    "INSERT INTO runs (dag_id, dag_version_id, status, triggered_by, started_at) "
                    "VALUES (:dag, :version, 'running', 'legacy', now()) RETURNING id"
                ),
                {"dag": dag_id, "version": version_id},
            ).scalar_one()
    finally:
        engine.dispose()
    assert "sla_seconds" not in _columns(database, "dags")
    assert "sla_alerted_at" not in _columns(database, "runs")

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert {"sla_seconds"} <= _columns(database, "dags")
    assert {"sla_alerted_at"} <= _columns(database, "runs")
    checks = _check_constraints(database, "dags")
    assert "ck_dags_sla_seconds_min" in checks
    check_sql = checks["ck_dags_sla_seconds_min"].replace('"', "")
    assert "sla_seconds" in check_sql and "60" in check_sql and "NULL" in check_sql.upper()

    engine = create_engine(database)
    try:
        dag_columns = {
            column["name"]: column for column in inspect(engine).get_columns("dags")
        }
        run_columns = {
            column["name"]: column for column in inspect(engine).get_columns("runs")
        }
    finally:
        engine.dispose()
    assert dag_columns["sla_seconds"]["nullable"] is True
    assert isinstance(dag_columns["sla_seconds"]["type"], sa.Integer)
    assert run_columns["sla_alerted_at"]["nullable"] is True
    assert isinstance(run_columns["sla_alerted_at"]["type"], sa.DateTime)

    # Existing rows stay valid; NULL is allowed and the lower bound is enforced.
    assert _scalar(database, "SELECT sla_seconds FROM dags WHERE name = 'sla-existing-task'") is None
    assert (
        _scalar(
            database,
            "SELECT count(*) FROM runs WHERE status = 'running' AND sla_alerted_at IS NULL",
        )
        == 1
    )
    engine = create_engine(database)
    try:
        for valid in (60, 300, 604800, None):
            with engine.begin() as connection:
                connection.execute(
                    text("UPDATE dags SET sla_seconds = :value WHERE id = :dag"),
                    {"value": valid, "dag": dag_id},
                )
        with pytest.raises(IntegrityError):
            with engine.begin() as connection:
                connection.execute(
                    text("UPDATE dags SET sla_seconds = 59 WHERE id = :dag"),
                    {"dag": dag_id},
                )
        with pytest.raises(IntegrityError):
            with engine.begin() as connection:
                connection.execute(
                    text("UPDATE dags SET sla_seconds = -1 WHERE id = :dag"),
                    {"dag": dag_id},
                )
        with engine.begin() as connection:
            connection.execute(
                text("UPDATE dags SET sla_seconds = 60 WHERE id = :dag"), {"dag": dag_id}
            )
            connection.execute(
                text("UPDATE runs SET sla_alerted_at = now() WHERE id = :run"),
                {"run": run_id},
            )
            claimed = connection.execute(
                text("SELECT sla_alerted_at FROM runs WHERE id = :run"), {"run": run_id}
            ).scalar_one()
            assert claimed is not None
    finally:
        engine.dispose()

    _run_alembic(database, "upgrade", "head")  # idempotent at head

    _run_alembic(database, "downgrade", "0005_variables")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0005_variables"
    assert "sla_seconds" not in _columns(database, "dags")
    assert "sla_alerted_at" not in _columns(database, "runs")
    assert "ck_dags_sla_seconds_min" not in _check_constraints(database, "dags")
    assert _scalar(database, "SELECT count(*) FROM dags WHERE name = 'sla-existing-task'") == 1
    assert _scalar(database, f"SELECT count(*) FROM runs WHERE id = {int(run_id)}") == 1

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert {"sla_seconds"} <= _columns(database, "dags")
    assert {"sla_alerted_at"} <= _columns(database, "runs")
    assert _scalar(database, "SELECT sla_seconds FROM dags WHERE name = 'sla-existing-task'") is None


def test_trigger_task_parent_migration_round_trip_and_constraints(database):
    _run_alembic(database, "upgrade", "0006_dag_sla_alerts")
    assert "parent_run_id" not in _columns(database, "runs")
    assert "trigger_depth" not in _columns(database, "runs")

    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            dag_id = connection.execute(
                text(
                    "INSERT INTO dags (name, concurrency, pass_output_to_downstream) "
                    "VALUES ('trigger-task-parent', 1, FALSE) RETURNING id"
                )
            ).scalar_one()
            version_id = connection.execute(
                text(
                    "INSERT INTO dag_versions (dag_id, version, definition, published) "
                    "VALUES (:dag, 1, '{\"nodes\": [], \"edges\": []}'::json, TRUE) "
                    "RETURNING id"
                ),
                {"dag": dag_id},
            ).scalar_one()
            root_run = connection.execute(
                text(
                    "INSERT INTO runs (dag_id, dag_version_id, status, triggered_by) "
                    "VALUES (:dag, :version, 'success', 'alice') RETURNING id"
                ),
                {"dag": dag_id, "version": version_id},
            ).scalar_one()
    finally:
        engine.dispose()

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert {"parent_run_id", "trigger_depth"} <= _columns(database, "runs")
    foreign_keys = [
        fk
        for fk in _foreign_keys(database, "runs")
        if list(fk.get("constrained_columns") or []) == ["parent_run_id"]
    ]
    assert len(foreign_keys) == 1
    assert foreign_keys[0]["referred_table"] == "runs"
    assert list(foreign_keys[0]["referred_columns"] or []) == ["id"]
    assert (foreign_keys[0].get("options") or {}).get("ondelete", "").upper() == "SET NULL"
    assert "ix_runs_parent_run_id" in _index_names(database, "runs")
    assert _scalar(
        database, f"SELECT trigger_depth FROM runs WHERE id = {int(root_run)}"
    ) == 0

    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            child_run = connection.execute(
                text(
                    "INSERT INTO runs "
                    "(dag_id, dag_version_id, status, triggered_by, parent_run_id, trigger_depth) "
                    "VALUES (:dag, :version, 'success', 'task:1:run:1', :parent, 1) "
                    "RETURNING id"
                ),
                {"dag": dag_id, "version": version_id, "parent": int(root_run)},
            ).scalar_one()
            connection.execute(
                text("DELETE FROM runs WHERE id = :root"), {"root": int(root_run)}
            )
            assert connection.execute(
                text("SELECT parent_run_id FROM runs WHERE id = :child"),
                {"child": int(child_run)},
            ).scalar_one() is None
    finally:
        engine.dispose()

    _run_alembic(database, "downgrade", "0006_dag_sla_alerts")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0006_dag_sla_alerts"
    assert not {"parent_run_id", "trigger_depth"} & _columns(database, "runs")
    assert "ix_runs_parent_run_id" not in _index_names(database, "runs")
    assert not any(
        list(fk.get("constrained_columns") or []) == ["parent_run_id"]
        for fk in _foreign_keys(database, "runs")
    )
    assert _scalar(database, "SELECT count(*) FROM runs") == 1

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert {"parent_run_id", "trigger_depth"} <= _columns(database, "runs")
    assert _scalar(database, "SELECT trigger_depth FROM runs") == 0
    assert _scalar(database, "SELECT parent_run_id FROM runs") is None


def test_dag_enabled_switch_migration_round_trip_and_index(database):
    _run_alembic(database, "upgrade", "0007_trigger_task_parent")
    assert "is_enabled" not in _columns(database, "dags")
    assert "ix_dags_is_enabled" not in _index_names(database, "dags")

    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO dags (name, concurrency, pass_output_to_downstream) "
                    "VALUES ('enabled-switch-existing', 1, FALSE)"
                )
            )
    finally:
        engine.dispose()

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert "is_enabled" in _columns(database, "dags")
    assert "ix_dags_is_enabled" in _index_names(database, "dags")
    assert _scalar(
        database, "SELECT is_enabled FROM dags WHERE name = 'enabled-switch-existing'"
    ) is True
    assert _index_definition(database, "ix_dags_is_enabled") != ""

    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            # The server default keeps raw inserts enabled without naming the column.
            connection.execute(
                text(
                    "INSERT INTO dags (name, concurrency, pass_output_to_downstream) "
                    "VALUES ('enabled-switch-default', 1, FALSE)"
                )
            )
    finally:
        engine.dispose()
    assert _scalar(
        database, "SELECT is_enabled FROM dags WHERE name = 'enabled-switch-default'"
    ) is True

    _run_alembic(database, "downgrade", "0007_trigger_task_parent")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0007_trigger_task_parent"
    assert "is_enabled" not in _columns(database, "dags")
    assert "ix_dags_is_enabled" not in _index_names(database, "dags")
    assert _scalar(database, "SELECT count(*) FROM dags") == 2

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert _scalar(database, "SELECT count(*) FROM dags WHERE is_enabled IS TRUE") == 2


def test_users_global_admin_and_drop_role_mappings_round_trip(database):
    _run_alembic(database, "upgrade", "0008_dag_enabled_switch")
    assert "role_mappings" in _tables(database)
    assert "is_global_admin" not in _columns(database, "user_identities")

    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO local_users (username, password_hash, is_global_admin, created_at) "
                    "VALUES ('mig-admin', 'hash', TRUE, now()), "
                    "('mig-user', 'hash', FALSE, now()), "
                    "('mig-missing-identity', 'hash', TRUE, now())"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO user_identities (username, auth_source, is_active) "
                    "VALUES ('mig-admin', 'local', TRUE), ('mig-user', 'local', TRUE), "
                    "('mig-ldap', 'ldap', TRUE)"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO local_admins (username, password_hash, created_at) "
                    "VALUES ('builtin-root', 'hash', now())"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO role_mappings (ldap_group, role) "
                    "VALUES ('legacy-group', 'viewer')"
                )
            )
    finally:
        engine.dispose()

    # 0008 -> 0009
    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert "role_mappings" not in _tables(database)
    assert "is_global_admin" in _columns(database, "user_identities")
    assert _scalar(
        database, "SELECT is_global_admin FROM user_identities WHERE username = 'mig-admin'"
    ) is True
    assert _scalar(
        database, "SELECT is_global_admin FROM user_identities WHERE username = 'mig-user'"
    ) is False
    assert _scalar(
        database,
        "SELECT is_global_admin FROM user_identities WHERE username = 'mig-missing-identity'",
    ) is True
    assert _scalar(
        database, "SELECT is_global_admin FROM user_identities WHERE username = 'builtin-root'"
    ) is True
    assert _scalar(
        database, "SELECT is_global_admin FROM user_identities WHERE username = 'mig-ldap'"
    ) is False

    # 0009 -> 0008
    _run_alembic(database, "downgrade", "0008_dag_enabled_switch")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0008_dag_enabled_switch"
    assert "role_mappings" in _tables(database)
    assert "is_global_admin" not in _columns(database, "user_identities")

    # 0008 -> 0009 again
    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert "role_mappings" not in _tables(database)
    assert "is_global_admin" in _columns(database, "user_identities")
    assert _scalar(
        database, "SELECT is_global_admin FROM user_identities WHERE username = 'mig-admin'"
    ) is True
    assert _scalar(
        database, "SELECT is_global_admin FROM user_identities WHERE username = 'builtin-root'"
    ) is True


def _service_account_role_fk(url: str) -> dict | None:
    for foreign_key in _foreign_keys(url, "service_accounts"):
        if list(foreign_key.get("constrained_columns") or []) == ["role_id"]:
            return foreign_key
    return None


def test_service_account_role_migration_default_legacy_role_moves_clients_to_runner(database):
    from app.database import _alembic_config

    legacy = "0009_users_admin_drop_mappings"
    _run_alembic(database, "upgrade", legacy)
    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            service_role_id = connection.execute(
                text(
                    "INSERT INTO rbac_roles (name, permissions, is_system) "
                    "VALUES ('Service Account', '[\"task.trigger\", \"task.view\"]'::json, TRUE) "
                    "RETURNING id"
                )
            ).scalar_one()
            runner_id = connection.execute(
                text(
                    "INSERT INTO rbac_roles (name, permissions, is_system) "
                    "VALUES ('Runner', '[\"task.download_artifacts\", \"task.trigger\", \"task.view\"]'::json, TRUE) "
                    "RETURNING id"
                )
            ).scalar_one()
            connection.execute(
                text(
                    "INSERT INTO service_accounts (name, client_id, enabled, created_at) "
                    "VALUES ('billing-sync', 'cid-billing', TRUE, now()), "
                    "('etl-bot', 'cid-etl', TRUE, now())"
                )
            )
            folder_id = connection.execute(
                text("INSERT INTO task_folders (name) VALUES ('Finance') RETURNING id")
            ).scalar_one()
            dag_id = connection.execute(
                text(
                    "INSERT INTO dags (name, concurrency, pass_output_to_downstream) "
                    "VALUES ('billing-task', 1, FALSE) RETURNING id"
                )
            ).scalar_one()
            connection.execute(
                text(
                    "INSERT INTO task_acls (dag_id, subject_type, subject_id, role_id, effect, created_at) "
                    "VALUES (:dag, 'user', 'alice', :role, 'allow', now())"
                ),
                {"dag": dag_id, "role": service_role_id},
            )
            connection.execute(
                text(
                    "INSERT INTO folder_acls (folder_id, subject_type, subject_id, role_id, effect, created_at) "
                    "VALUES (:folder, 'user', 'bob', :role, 'deny', now())"
                ),
                {"folder": folder_id, "role": service_role_id},
            )
    finally:
        engine.dispose()

    assert "role_id" not in _columns(database, "service_accounts")
    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert "role_id" in _columns(database, "service_accounts")
    assert _scalar(database, "SELECT count(*) FROM service_accounts WHERE role_id = %d" % int(runner_id)) == 2
    assert _scalar(database, "SELECT count(*) FROM rbac_roles WHERE name = 'Service Account'") == 0
    assert _scalar(database, "SELECT count(*) FROM rbac_roles WHERE name = 'Runner'") == 1
    assert _scalar(database, "SELECT role_id FROM task_acls WHERE subject_id = 'alice'") == runner_id
    # 0012 removes legacy deny rows while keeping the allow entry above.
    assert _scalar(database, "SELECT count(*) FROM folder_acls WHERE subject_id = 'bob'") == 0

    foreign_key = _service_account_role_fk(database)
    assert foreign_key is not None
    assert foreign_key["referred_table"] == "rbac_roles"
    assert (foreign_key.get("options") or {}).get("ondelete", "").upper() == "RESTRICT"
    assert "ix_service_accounts_role_id" in _index_names(database, "service_accounts")
    assert _scalar(
        database,
        "SELECT is_nullable FROM information_schema.columns "
        "WHERE table_schema = current_schema() AND table_name = 'service_accounts' "
        "AND column_name = 'role_id'",
    ) == "NO"

    # ON DELETE RESTRICT is enforced by the database, not only by the route.
    engine = create_engine(database)
    try:
        with pytest.raises(IntegrityError):
            with engine.begin() as connection:
                connection.execute(
                    text("DELETE FROM rbac_roles WHERE id = :role"), {"role": runner_id}
                )
    finally:
        engine.dispose()

    engine = get_engine_for_check(database)
    try:
        with engine.begin() as connection:
            command.check(_alembic_config(connection))
    finally:
        engine.dispose()

    _run_alembic(database, "downgrade", legacy)
    assert _scalar(database, "SELECT version_num FROM alembic_version") == legacy
    assert "role_id" not in _columns(database, "service_accounts")
    assert _scalar(database, "SELECT count(*) FROM service_accounts") == 2
    assert _scalar(database, "SELECT count(*) FROM rbac_roles WHERE name = 'Service Account' AND is_system IS TRUE") == 1
    assert _scalar(
        database,
        "SELECT permissions::text FROM rbac_roles WHERE name = 'Service Account'",
    ) == '["task.trigger", "task.view"]'

    # Re-upgrading is idempotent and moves the clients back to Runner.
    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT count(*) FROM service_accounts WHERE role_id = %d" % int(runner_id)) == 2
    assert _scalar(database, "SELECT count(*) FROM rbac_roles WHERE name = 'Service Account'") == 0


def test_service_account_role_migration_customized_legacy_role_becomes_custom(database):
    legacy = "0009_users_admin_drop_mappings"
    _run_alembic(database, "upgrade", legacy)
    custom_permissions = ["task.trigger", "task.view", "task.view_logs"]
    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            custom_role_id = connection.execute(
                text(
                    "INSERT INTO rbac_roles (name, permissions, is_system) "
                    "VALUES ('Service Account', '[\"task.trigger\", \"task.view\", \"task.view_logs\"]'::json, TRUE) "
                    "RETURNING id"
                )
            ).scalar_one()
            connection.execute(
                text(
                    "INSERT INTO rbac_roles (name, permissions, is_system) "
                    "VALUES ('Runner', '[\"task.download_artifacts\", \"task.trigger\", \"task.view\"]'::json, TRUE)"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO service_accounts (name, client_id, enabled, created_at) "
                    "VALUES ('billing-sync', 'cid-billing', TRUE, now())"
                )
            )
    finally:
        engine.dispose()

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert _scalar(database, "SELECT role_id FROM service_accounts WHERE name = 'billing-sync'") == custom_role_id
    assert _scalar(database, "SELECT is_system FROM rbac_roles WHERE id = %d" % int(custom_role_id)) is False
    assert _scalar(database, "SELECT name FROM rbac_roles WHERE id = %d" % int(custom_role_id)) == "Service Account"
    permissions_text = _scalar(
        database, "SELECT permissions::text FROM rbac_roles WHERE id = %d" % int(custom_role_id)
    )
    import json

    assert sorted(json.loads(permissions_text)) == custom_permissions
    assert _scalar(
        database,
        "SELECT count(*) FROM rbac_roles WHERE is_system IS TRUE AND name <> 'Service Account'",
    ) == 1

    _run_alembic(database, "downgrade", legacy)
    assert "role_id" not in _columns(database, "service_accounts")
    assert _scalar(database, "SELECT count(*) FROM rbac_roles WHERE name = 'Service Account'") == 1
    assert _scalar(database, "SELECT is_system FROM rbac_roles WHERE id = %d" % int(custom_role_id)) is True
    assert sorted(
        json.loads(
            _scalar(
                database,
                "SELECT permissions::text FROM rbac_roles WHERE id = %d" % int(custom_role_id),
            )
        )
    ) == custom_permissions


def test_service_account_role_migration_creates_runner_when_legacy_roles_are_missing(database):
    legacy = "0009_users_admin_drop_mappings"
    _run_alembic(database, "upgrade", legacy)
    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO service_accounts (name, client_id, enabled, created_at) "
                    "VALUES ('orphan-bot', 'cid-orphan', TRUE, now())"
                )
            )
    finally:
        engine.dispose()

    _run_alembic(database, "upgrade", "head")
    runner_id = _scalar(database, "SELECT id FROM rbac_roles WHERE name = 'Runner'")
    assert runner_id is not None
    assert _scalar(database, "SELECT is_system FROM rbac_roles WHERE id = %d" % int(runner_id)) is True
    assert sorted(
        __import__("json").loads(
            _scalar(database, "SELECT permissions::text FROM rbac_roles WHERE id = %d" % int(runner_id))
        )
    ) == ["task.download_artifacts", "task.trigger", "task.view"]
    assert _scalar(database, "SELECT role_id FROM service_accounts WHERE name = 'orphan-bot'") == runner_id
    assert _scalar(database, "SELECT count(*) FROM rbac_roles WHERE name = 'Service Account'") == 0

    _run_alembic(database, "downgrade", legacy)
    assert _scalar(
        database,
        "SELECT count(*) FROM rbac_roles WHERE name = 'Service Account' AND is_system IS TRUE",
    ) == 1


def get_engine_for_check(url: str):
    return create_engine(url)


def test_mark_success_metadata_migration_round_trip_preserves_rows(database):
    _run_alembic(database, "upgrade", "0010_service_account_role_id")
    assert "marked_success_by" not in _columns(database, "runs")
    assert "marked_success_at" not in _columns(database, "runs")
    assert "marked_success_by" not in _columns(database, "attempts")
    assert "marked_success_at" not in _columns(database, "attempts")

    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            dag_id = connection.execute(
                text(
                    "INSERT INTO dags (name, concurrency, pass_output_to_downstream) "
                    "VALUES ('mark-success-metadata', 1, FALSE) RETURNING id"
                )
            ).scalar_one()
            version_id = connection.execute(
                text(
                    "INSERT INTO dag_versions (dag_id, version, definition, published) "
                    "VALUES (:dag, 1, '{\"nodes\": [], \"edges\": []}'::json, TRUE) "
                    "RETURNING id"
                ),
                {"dag": dag_id},
            ).scalar_one()
            run_id = connection.execute(
                text(
                    "INSERT INTO runs (dag_id, dag_version_id, status, triggered_by) "
                    "VALUES (:dag, :version, 'success', 'legacy-user') RETURNING id"
                ),
                {"dag": dag_id, "version": version_id},
            ).scalar_one()
            connection.execute(
                text(
                    "INSERT INTO attempts (run_id, node_id, attempt_number, retry_index, status) "
                    "VALUES (:run, 'legacy-node', 1, 0, 'success')"
                ),
                {"run": int(run_id)},
            )
    finally:
        engine.dispose()

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    for table in ("runs", "attempts"):
        columns = _columns(database, table)
        assert {"marked_success_by", "marked_success_at"} <= columns
    assert _scalar(database, f"SELECT marked_success_by FROM runs WHERE id = {int(run_id)}") is None
    assert _scalar(database, f"SELECT marked_success_at FROM runs WHERE id = {int(run_id)}") is None
    assert _scalar(database, "SELECT marked_success_by FROM attempts LIMIT 1") is None
    assert _scalar(database, "SELECT marked_success_at FROM attempts LIMIT 1") is None

    _run_alembic(database, "downgrade", "0010_service_account_role_id")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0010_service_account_role_id"
    for table in ("runs", "attempts"):
        columns = _columns(database, table)
        assert "marked_success_by" not in columns
        assert "marked_success_at" not in columns
    assert _scalar(database, "SELECT count(*) FROM runs WHERE id = %d" % int(run_id)) == 1
    assert _scalar(database, "SELECT count(*) FROM attempts") == 1
    assert _scalar(database, "SELECT status FROM attempts LIMIT 1") == "success"

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    assert {"marked_success_by", "marked_success_at"} <= _columns(database, "runs")
    assert {"marked_success_by", "marked_success_at"} <= _columns(database, "attempts")
    assert _scalar(database, "SELECT count(*) FROM runs") == 1
    assert _scalar(database, "SELECT count(*) FROM attempts") == 1


def _unique_constraint_names(url: str, table: str) -> set[str]:
    engine = create_engine(url)
    try:
        return {
            str(row["name"])
            for row in inspect(engine).get_unique_constraints(table)
            if row.get("name")
        }
    finally:
        engine.dispose()


def test_simplify_acls_migration_cleans_deny_and_duplicates_and_round_trips(database):
    _run_alembic(database, "upgrade", "0011_mark_success_metadata")
    engine = create_engine(database)
    try:
        with engine.begin() as connection:
            viewer = connection.execute(
                text(
                    "INSERT INTO rbac_roles (name, permissions, is_system) "
                    "VALUES ('Migration A', '[\"task.view\"]'::json, FALSE) RETURNING id"
                )
            ).scalar_one()
            editor = connection.execute(
                text(
                    "INSERT INTO rbac_roles (name, permissions, is_system) "
                    "VALUES ('Migration B', '[\"task.view\", \"task.edit\"]'::json, FALSE) RETURNING id"
                )
            ).scalar_one()
            runner = connection.execute(
                text(
                    "INSERT INTO rbac_roles (name, permissions, is_system) "
                    "VALUES ('Migration C', '[\"task.view\", \"task.trigger\"]'::json, FALSE) RETURNING id"
                )
            ).scalar_one()
            team_id = connection.execute(
                text("INSERT INTO teams (name) VALUES ('Ops') RETURNING id")
            ).scalar_one()
            folder_id = connection.execute(
                text("INSERT INTO task_folders (name) VALUES ('Finance') RETURNING id")
            ).scalar_one()
            dag_id = connection.execute(
                text(
                    "INSERT INTO dags (name, concurrency, pass_output_to_downstream) "
                    "VALUES ('billing', 1, FALSE) RETURNING id"
                )
            ).scalar_one()
            for role in viewer, editor, runner:
                connection.execute(
                    text(
                        "INSERT INTO folder_acls (folder_id, subject_type, subject_id, role_id, effect, created_at) "
                        "VALUES (:f, 'user', 'alice', :r, 'allow', now())"
                    ),
                    {"f": folder_id, "r": role},
                )
            connection.execute(
                text(
                    "INSERT INTO folder_acls (folder_id, subject_type, subject_id, role_id, effect, created_at) "
                    "VALUES (:f, 'user', 'bob', :r, 'deny', now())"
                ),
                {"f": folder_id, "r": runner},
            )
            for role in viewer, runner:
                connection.execute(
                    text(
                        "INSERT INTO folder_acls (folder_id, subject_type, subject_id, role_id, effect, created_at) "
                        "VALUES (:f, 'team', :s, :r, 'allow', now())"
                    ),
                    {"f": folder_id, "s": str(team_id), "r": role},
                )
                connection.execute(
                    text(
                        "INSERT INTO task_acls (dag_id, subject_type, subject_id, role_id, effect, created_at) "
                        "VALUES (:d, 'user', 'alice', :r, 'allow', now())"
                    ),
                    {"d": dag_id, "r": role},
                )
                connection.execute(
                    text(
                        "INSERT INTO task_acls (dag_id, subject_type, subject_id, role_id, effect, created_at) "
                        "VALUES (:d, 'team', :s, :r, 'allow', now())"
                    ),
                    {"d": dag_id, "s": str(team_id), "r": role},
                )
            connection.execute(
                text(
                    "INSERT INTO task_acls (dag_id, subject_type, subject_id, role_id, effect, created_at) "
                    "VALUES (:d, 'user', 'carol', :r, 'deny', now())"
                ),
                {"d": dag_id, "r": viewer},
            )
    finally:
        engine.dispose()

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0012_simplify_acls"
    for table in ("folder_acls", "task_acls"):
        assert "effect" not in _columns(database, table)
    assert "uq_folder_acls_folder_subject" in _unique_constraint_names(database, "folder_acls")
    assert "uq_task_acls_dag_subject" in _unique_constraint_names(database, "task_acls")
    assert "uq_folder_acls_subject_role_effect" not in _unique_constraint_names(database, "folder_acls")
    assert "uq_task_acls_subject_role_effect" not in _unique_constraint_names(database, "task_acls")
    assert _scalar(database, "SELECT count(*) FROM folder_acls WHERE subject_id = 'bob'") == 0
    assert _scalar(database, "SELECT count(*) FROM task_acls WHERE subject_id = 'carol'") == 0
    assert _scalar(database, "SELECT count(*) FROM folder_acls WHERE subject_id = 'alice'") == 1
    assert _scalar(database, "SELECT role_id FROM folder_acls WHERE subject_id = 'alice'") == runner
    assert _scalar(database, "SELECT count(*) FROM folder_acls WHERE subject_type = 'team'") == 1
    assert _scalar(database, "SELECT role_id FROM folder_acls WHERE subject_type = 'team'") == runner
    assert _scalar(database, "SELECT count(*) FROM task_acls WHERE subject_id = 'alice'") == 1
    assert _scalar(database, "SELECT role_id FROM task_acls WHERE subject_id = 'alice'") == runner
    assert _scalar(database, "SELECT count(*) FROM task_acls WHERE subject_type = 'team'") == 1
    assert _scalar(database, "SELECT role_id FROM task_acls WHERE subject_type = 'team'") == runner

    _run_alembic(database, "downgrade", "-1")
    assert _scalar(database, "SELECT version_num FROM alembic_version") == "0011_mark_success_metadata"
    for table in ("folder_acls", "task_acls"):
        assert "effect" in _columns(database, table)
        assert _scalar(database, f"SELECT count(*) FROM {table} WHERE effect <> 'allow'") == 0
    assert "uq_folder_acls_subject_role_effect" in _unique_constraint_names(database, "folder_acls")
    assert "uq_task_acls_subject_role_effect" in _unique_constraint_names(database, "task_acls")
    assert "uq_folder_acls_folder_subject" not in _unique_constraint_names(database, "folder_acls")
    assert "uq_task_acls_dag_subject" not in _unique_constraint_names(database, "task_acls")

    _run_alembic(database, "upgrade", "head")
    assert _scalar(database, "SELECT count(*) FROM folder_acls") == 2
    assert _scalar(database, "SELECT count(*) FROM task_acls") == 2
