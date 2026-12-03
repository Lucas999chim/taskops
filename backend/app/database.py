"""SQLite engine, sessions, and the immediate write-lock transaction.

``immediate_transaction`` is the SQLite mechanism (``BEGIN IMMEDIATE``) shared
by callers that must not interleave. It is not itself a business lock:

- the API concurrency trigger lock lives in ``app.services.trigger``
- the worker job-claim lock lives in ``app.services.job_claim``
"""

from __future__ import annotations

from collections.abc import Generator, Iterator
from contextlib import contextmanager
from pathlib import Path

from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.orm import Session, sessionmaker

from app.config import get_settings
from app.models import Base

_engine: Engine | None = None
_Session: sessionmaker[Session] | None = None

_AUDIT_UPDATE_TRIGGER = """
CREATE TRIGGER IF NOT EXISTS audits_no_update
BEFORE UPDATE ON audits
BEGIN
    SELECT RAISE(ABORT, 'audit is append-only');
END
"""

# Deletes stay rejected unless this request set audit_purge_guard.flag to 1.
# IFNULL keeps a missing flag fail-closed.
_AUDIT_DELETE_TRIGGER = """
CREATE TRIGGER audits_no_delete
BEFORE DELETE ON audits
WHEN IFNULL((SELECT flag FROM audit_purge_guard WHERE id = 1), 0) != 1
BEGIN
    SELECT RAISE(ABORT, 'audit is append-only');
END
"""

# Allows the UPDATE that sets read_only from 0 to 1. Later updates abort.
_ATTEMPT_GUARD_SQL = """
CREATE TRIGGER IF NOT EXISTS attempts_readonly_no_update
BEFORE UPDATE ON attempts
WHEN OLD.read_only = 1
BEGIN
    SELECT RAISE(ABORT, 'attempt is read-only');
END
"""

_RUN_INPUTS_GUARD_SQL = """
CREATE TRIGGER runs_inputs_pinned
BEFORE UPDATE ON runs
WHEN OLD.inputs IS NOT NEW.inputs
BEGIN
    SELECT RAISE(ABORT, 'run inputs are pinned');
END
"""

_RUN_INPUT_FILES_UPDATE_SQL = """
CREATE TRIGGER run_input_files_no_update
BEFORE UPDATE ON run_input_files
BEGIN
    SELECT RAISE(ABORT, 'run input files are pinned');
END
"""

_RUN_INPUT_FILES_DELETE_SQL = """
CREATE TRIGGER run_input_files_no_delete
BEFORE DELETE ON run_input_files
BEGIN
    SELECT RAISE(ABORT, 'run input files are pinned');
END
"""


def _enable_sqlite_foreign_keys(dbapi_connection, _connection_record) -> None:
    cursor = dbapi_connection.cursor()
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.close()


def get_engine() -> Engine:
    global _engine, _Session
    if _engine is None:
        url = get_settings().sqlalchemy_url()
        connect_args: dict[str, object] = {}
        if url.startswith("sqlite"):
            connect_args["check_same_thread"] = False
            # Writers wait on BEGIN IMMEDIATE instead of failing at once.
            connect_args["timeout"] = 30
        engine = create_engine(url, connect_args=connect_args)
        if url.startswith("sqlite"):
            event.listen(engine, "connect", _enable_sqlite_foreign_keys)
        _engine = engine
        _Session = sessionmaker(bind=engine, autoflush=False, autocommit=False)
    return _engine


def get_session_factory() -> sessionmaker[Session]:
    get_engine()
    assert _Session is not None
    return _Session


def get_db() -> Generator[Session, None, None]:
    session = get_session_factory()()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def reset_engine() -> None:
    """Drop the cached engine. Tests use this after pointing DATABASE_URL elsewhere."""
    global _engine, _Session
    if _engine is not None:
        _engine.dispose()
    _engine = None
    _Session = None


class ImmediateTransaction:
    """A session whose outer SQLite transaction is ``BEGIN IMMEDIATE``.

    ``Session.commit`` only releases the savepoint SQLAlchemy opens inside the
    already-started transaction. ``commit`` also commits the outer transaction.
    """

    def __init__(self, session: Session, connection: Connection, dbapi: object, previous: str | None):
        self.session = session
        self._connection = connection
        self._dbapi = dbapi
        self._previous = previous
        self._committed = False
        self._closed = False

    def commit(self) -> None:
        self.session.commit()
        self._connection.commit()
        self._committed = True

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            if not self._committed:
                try:
                    self.session.rollback()
                except Exception:
                    pass
                try:
                    if getattr(self._dbapi, "in_transaction", False):
                        self._connection.rollback()
                except Exception:
                    pass
        finally:
            try:
                self.session.close()
            finally:
                self._dbapi.isolation_level = self._previous  # type: ignore[attr-defined]
                self._connection.close()


@contextmanager
def immediate_transaction() -> Iterator[ImmediateTransaction]:
    """Take SQLite's reserved lock before the first read of this transaction."""
    connection = get_engine().connect()
    dbapi = connection.connection.driver_connection
    if dbapi is None:
        connection.close()
        raise RuntimeError("sqlite driver connection is unavailable")
    previous = dbapi.isolation_level
    # Stop sqlite3 from emitting its own BEGIN so ours is IMMEDIATE.
    dbapi.isolation_level = None
    try:
        connection.exec_driver_sql("BEGIN IMMEDIATE")
        session = Session(
            bind=connection,
            autoflush=False,
            join_transaction_mode="create_savepoint",
        )
        tx = ImmediateTransaction(session, connection, dbapi, previous)
    except Exception:
        dbapi.isolation_level = previous
        connection.close()
        raise
    try:
        yield tx
    finally:
        tx.close()


def init_db() -> None:
    url = get_settings().sqlalchemy_url()
    if url.startswith("sqlite:///"):
        raw = url.removeprefix("sqlite:///")
        if raw and raw != ":memory:":
            Path(raw).parent.mkdir(parents=True, exist_ok=True)
    engine = get_engine()
    # Importing Base via app.models registers every table.
    Base.metadata.create_all(bind=engine)
    if url.startswith("sqlite"):
        with engine.begin() as connection:
            _ensure_attempt_read_only(connection)
            _ensure_password_ciphertext(connection)
            _ensure_host_secrets(connection)
            _ensure_connection_extra(connection)
            _ensure_connection_max_concurrency(connection)
            _ensure_slot_kind_http(connection)
            _ensure_slot_kind_smtp(connection)
            _ensure_version_published(connection)
            _ensure_version_archived(connection)
            _ensure_run_debug(connection)
            _ensure_run_try_node(connection)
            _ensure_run_dry_run(connection)
            _ensure_run_worker_heartbeat(connection)
            _ensure_run_scheduled(connection)
            _ensure_run_inputs(connection)
            _ensure_auth_session_lifetime(connection)
            _ensure_dag_concurrency(connection)
            _ensure_dag_schedule(connection)
            _ensure_dag_draft(connection)
            connection.execute(text(_AUDIT_UPDATE_TRIGGER))
            _ensure_audit_purge_guard(connection)
            connection.execute(text(_ATTEMPT_GUARD_SQL))
            _ensure_run_input_guards(connection)


def _ensure_audit_purge_guard(connection: Connection) -> None:
    """Install the admin purge switch and refresh the delete trigger."""
    connection.execute(
        text(
            """
            CREATE TABLE IF NOT EXISTS audit_purge_guard (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                flag INTEGER NOT NULL
            )
            """
        )
    )
    connection.execute(text("INSERT OR IGNORE INTO audit_purge_guard (id, flag) VALUES (1, 0)"))
    connection.execute(text("DROP TRIGGER IF EXISTS audits_no_delete"))
    connection.execute(text(_AUDIT_DELETE_TRIGGER))


def _ensure_attempt_read_only(connection: Connection) -> None:
    """Add ``attempts.read_only`` on databases created before Clear execution."""
    tables = {
        row[0]
        for row in connection.execute(
            text("SELECT name FROM sqlite_master WHERE type = 'table'")
        )
    }
    if "attempts" not in tables:
        return
    columns = {row[1] for row in connection.execute(text("PRAGMA table_info(attempts)"))}
    if "read_only" in columns:
        return
    connection.execute(
        text("ALTER TABLE attempts ADD COLUMN read_only BOOLEAN NOT NULL DEFAULT 0")
    )


def _ensure_password_ciphertext(connection: Connection) -> None:
    """Add ``data_sources.password_ciphertext`` on databases created before it."""
    tables = {
        row[0]
        for row in connection.execute(
            text("SELECT name FROM sqlite_master WHERE type = 'table'")
        )
    }
    if "data_sources" not in tables:
        return
    columns = {
        row[1] for row in connection.execute(text("PRAGMA table_info(data_sources)"))
    }
    if "password_ciphertext" in columns:
        return
    connection.execute(text("ALTER TABLE data_sources ADD COLUMN password_ciphertext TEXT"))


def _ensure_auth_session_lifetime(connection: Connection) -> None:
    """Add session lifetime columns; existing rows get NULL and are rejected."""
    columns = _table_columns(connection, "auth_sessions")
    if columns is None:
        return
    if "expires_at" not in columns:
        connection.execute(text("ALTER TABLE auth_sessions ADD COLUMN expires_at DATETIME"))
    if "last_used_at" not in columns:
        connection.execute(text("ALTER TABLE auth_sessions ADD COLUMN last_used_at DATETIME"))


def _ensure_connection_extra(connection: Connection) -> None:
    """Add nullable ``extra`` on connections created before Airflow-style extra."""
    for table in ("data_sources", "hosts"):
        columns = _table_columns(connection, table)
        if columns is None or "extra" in columns:
            continue
        connection.execute(text(f"ALTER TABLE {table} ADD COLUMN extra JSON"))


def _ensure_connection_max_concurrency(connection: Connection) -> None:
    """Add nullable ``max_concurrency`` on connections created before connection seats."""
    for table in ("data_sources", "hosts"):
        columns = _table_columns(connection, table)
        if columns is None or "max_concurrency" in columns:
            continue
        connection.execute(
            text(
                f"ALTER TABLE {table} ADD COLUMN max_concurrency INTEGER "
                "CHECK (max_concurrency IS NULL OR max_concurrency >= 1)"
            )
        )


def _ensure_slot_kind_http(connection: Connection) -> None:
    """SQLite will not rewrite a check constraint in place."""
    row = connection.execute(
        text("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connection_slots'")
    ).one_or_none()
    if row is None or "http_connection" in (row[0] or ""):
        return
    connection.execute(text("PRAGMA foreign_keys=OFF"))
    connection.execute(
        text(
            """
            CREATE TABLE connection_slots_new (
                id INTEGER NOT NULL PRIMARY KEY,
                attempt_id INTEGER NOT NULL,
                run_id INTEGER NOT NULL,
                worker_id VARCHAR(255) NOT NULL,
                connection_kind VARCHAR(16) NOT NULL,
                connection_id INTEGER NOT NULL,
                state VARCHAR(8) NOT NULL,
                polled_at DATETIME NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
                CONSTRAINT ck_connection_slots_state CHECK (state IN ('waiting', 'held')),
                CONSTRAINT ck_connection_slots_kind CHECK (
                    connection_kind IN ('data_source', 'host', 'http_connection')
                ),
                UNIQUE (attempt_id),
                FOREIGN KEY(attempt_id) REFERENCES attempts (id),
                FOREIGN KEY(run_id) REFERENCES runs (id)
            )
            """
        )
    )
    connection.execute(
        text(
            """
            INSERT INTO connection_slots_new (
                id, attempt_id, run_id, worker_id, connection_kind,
                connection_id, state, polled_at, created_at
            )
            SELECT
                id, attempt_id, run_id, worker_id, connection_kind,
                connection_id, state, polled_at, created_at
            FROM connection_slots
            """
        )
    )
    connection.execute(text("DROP TABLE connection_slots"))
    connection.execute(text("ALTER TABLE connection_slots_new RENAME TO connection_slots"))
    connection.execute(
        text(
            "CREATE UNIQUE INDEX uq_connection_slots_one_held_per_run "
            "ON connection_slots (run_id) WHERE state = 'held'"
        )
    )
    connection.execute(
        text(
            "CREATE INDEX ix_connection_slots_target "
            "ON connection_slots (connection_kind, connection_id, state)"
        )
    )
    connection.execute(
        text("CREATE INDEX ix_connection_slots_run_id ON connection_slots (run_id)")
    )
    connection.execute(text("PRAGMA foreign_keys=ON"))


def _ensure_slot_kind_smtp(connection: Connection) -> None:
    """SQLite will not rewrite a check constraint in place."""
    row = connection.execute(
        text("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connection_slots'")
    ).one_or_none()
    if row is None or "smtp_connection" in (row[0] or ""):
        return
    connection.execute(text("PRAGMA foreign_keys=OFF"))
    connection.execute(
        text(
            """
            CREATE TABLE connection_slots_new (
                id INTEGER NOT NULL PRIMARY KEY,
                attempt_id INTEGER NOT NULL,
                run_id INTEGER NOT NULL,
                worker_id VARCHAR(255) NOT NULL,
                connection_kind VARCHAR(16) NOT NULL,
                connection_id INTEGER NOT NULL,
                state VARCHAR(8) NOT NULL,
                polled_at DATETIME NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
                CONSTRAINT ck_connection_slots_state CHECK (state IN ('waiting', 'held')),
                CONSTRAINT ck_connection_slots_kind CHECK (
                    connection_kind IN ('data_source', 'host', 'http_connection', 'smtp_connection')
                ),
                UNIQUE (attempt_id),
                FOREIGN KEY(attempt_id) REFERENCES attempts (id),
                FOREIGN KEY(run_id) REFERENCES runs (id)
            )
            """
        )
    )
    connection.execute(
        text(
            """
            INSERT INTO connection_slots_new (
                id, attempt_id, run_id, worker_id, connection_kind,
                connection_id, state, polled_at, created_at
            )
            SELECT
                id, attempt_id, run_id, worker_id, connection_kind,
                connection_id, state, polled_at, created_at
            FROM connection_slots
            """
        )
    )
    connection.execute(text("DROP TABLE connection_slots"))
    connection.execute(text("ALTER TABLE connection_slots_new RENAME TO connection_slots"))
    connection.execute(
        text(
            "CREATE UNIQUE INDEX uq_connection_slots_one_held_per_run "
            "ON connection_slots (run_id) WHERE state = 'held'"
        )
    )
    connection.execute(
        text(
            "CREATE INDEX ix_connection_slots_target "
            "ON connection_slots (connection_kind, connection_id, state)"
        )
    )
    connection.execute(
        text("CREATE INDEX ix_connection_slots_run_id ON connection_slots (run_id)")
    )
    connection.execute(text("PRAGMA foreign_keys=ON"))


def _ensure_host_secrets(connection: Connection) -> None:
    """Add host ciphertext columns on databases created before ssh execution."""
    tables = {
        row[0]
        for row in connection.execute(
            text("SELECT name FROM sqlite_master WHERE type = 'table'")
        )
    }
    if "hosts" not in tables:
        return
    columns = {row[1] for row in connection.execute(text("PRAGMA table_info(hosts)"))}
    if "password_ciphertext" not in columns:
        connection.execute(text("ALTER TABLE hosts ADD COLUMN password_ciphertext TEXT"))
    if "private_key_ciphertext" not in columns:
        connection.execute(text("ALTER TABLE hosts ADD COLUMN private_key_ciphertext TEXT"))


def _table_columns(connection: Connection, table: str) -> set[str] | None:
    tables = {
        row[0]
        for row in connection.execute(
            text("SELECT name FROM sqlite_master WHERE type = 'table'")
        )
    }
    if table not in tables:
        return None
    return {row[1] for row in connection.execute(text(f"PRAGMA table_info({table})"))}


def _ensure_version_published(connection: Connection) -> None:
    """Add ``dag_versions.published`` on databases created before debug snapshots."""
    columns = _table_columns(connection, "dag_versions")
    if columns is None or "published" in columns:
        return
    connection.execute(
        text("ALTER TABLE dag_versions ADD COLUMN published BOOLEAN NOT NULL DEFAULT 1")
    )


def _ensure_version_archived(connection: Connection) -> None:
    """Add ``dag_versions.archived`` on databases created before archive.

    Existing rows stay selectable until archived. There is no unarchive.
    """
    columns = _table_columns(connection, "dag_versions")
    if columns is None or "archived" in columns:
        return
    connection.execute(
        text("ALTER TABLE dag_versions ADD COLUMN archived BOOLEAN NOT NULL DEFAULT 0")
    )


def _ensure_run_debug(connection: Connection) -> None:
    """Add ``runs.debug`` on databases created before separate debug history."""
    columns = _table_columns(connection, "runs")
    if columns is None or "debug" in columns:
        return
    connection.execute(text("ALTER TABLE runs ADD COLUMN debug BOOLEAN NOT NULL DEFAULT 0"))


def _ensure_run_try_node(connection: Connection) -> None:
    """Add ``runs.try_node_id`` on databases created before single-node try-run."""
    columns = _table_columns(connection, "runs")
    if columns is None or "try_node_id" in columns:
        return
    connection.execute(text("ALTER TABLE runs ADD COLUMN try_node_id VARCHAR(255)"))


def _ensure_dag_concurrency(connection: Connection) -> None:
    """Replace ``dags.single_run`` with ``dags.concurrency``.

    Existing rows become ``concurrency = 1`` whether ``single_run`` was true or
    false. Both historical values match the new default. This slice has no
    unlimited value.
    """
    columns = _table_columns(connection, "dags")
    if columns is None:
        return
    if "concurrency" not in columns:
        connection.execute(
            text(
                "ALTER TABLE dags ADD COLUMN concurrency INTEGER NOT NULL "
                "DEFAULT 1 CHECK (concurrency >= 1)"
            )
        )
    if "single_run" in columns:
        connection.execute(text("ALTER TABLE dags DROP COLUMN single_run"))


def _ensure_run_dry_run(connection: Connection) -> None:
    """Add ``runs.dry_run`` on databases created before developer dry-run."""
    columns = _table_columns(connection, "runs")
    if columns is None or "dry_run" in columns:
        return
    connection.execute(text("ALTER TABLE runs ADD COLUMN dry_run BOOLEAN NOT NULL DEFAULT 0"))


def _ensure_dag_draft(connection: Connection) -> None:
    """Add ``dags.draft_definition`` on databases created before saved drafts."""
    columns = _table_columns(connection, "dags")
    if columns is None or "draft_definition" in columns:
        return
    connection.execute(text("ALTER TABLE dags ADD COLUMN draft_definition JSON"))


def _ensure_dag_schedule(connection: Connection) -> None:
    """Add schedule columns on databases created before task schedules."""
    columns = _table_columns(connection, "dags")
    if columns is None:
        return
    if "schedule_enabled" not in columns:
        connection.execute(
            text("ALTER TABLE dags ADD COLUMN schedule_enabled BOOLEAN NOT NULL DEFAULT 0")
        )
    if "schedule_cron" not in columns:
        connection.execute(text("ALTER TABLE dags ADD COLUMN schedule_cron VARCHAR(128)"))
    if "schedule_daily_time" not in columns:
        connection.execute(text("ALTER TABLE dags ADD COLUMN schedule_daily_time VARCHAR(5)"))
    if "schedule_timezone" not in columns:
        connection.execute(text("ALTER TABLE dags ADD COLUMN schedule_timezone VARCHAR(64)"))
    if "schedule_cursor" not in columns:
        connection.execute(text("ALTER TABLE dags ADD COLUMN schedule_cursor DATETIME"))
    if "schedule_updated_at" not in columns:
        connection.execute(text("ALTER TABLE dags ADD COLUMN schedule_updated_at DATETIME"))
    if "schedule_catch_up" not in columns:
        connection.execute(
            text(
                "ALTER TABLE dags ADD COLUMN schedule_catch_up BOOLEAN NOT NULL DEFAULT 1"
            )
        )
    if "schedule_start" not in columns:
        connection.execute(text("ALTER TABLE dags ADD COLUMN schedule_start VARCHAR(16)"))
    if "schedule_end" not in columns:
        connection.execute(text("ALTER TABLE dags ADD COLUMN schedule_end VARCHAR(16)"))


def _ensure_run_scheduled(connection: Connection) -> None:
    """Add the scheduled marker and the unique fire key."""
    columns = _table_columns(connection, "runs")
    if columns is None:
        return
    if "scheduled" not in columns:
        connection.execute(
            text("ALTER TABLE runs ADD COLUMN scheduled BOOLEAN NOT NULL DEFAULT 0")
        )
    if "schedule_fire_key" not in columns:
        connection.execute(text("ALTER TABLE runs ADD COLUMN schedule_fire_key VARCHAR(255)"))
    connection.execute(
        text(
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_runs_schedule_fire_key "
            "ON runs (schedule_fire_key)"
        )
    )


def _ensure_run_inputs(connection: Connection) -> None:
    """Add ``runs.inputs`` on databases created before pinned run inputs."""
    columns = _table_columns(connection, "runs")
    if columns is None or "inputs" in columns:
        return
    connection.execute(
        text("ALTER TABLE runs ADD COLUMN inputs JSON NOT NULL DEFAULT '{}'")
    )


def _ensure_run_input_guards(connection: Connection) -> None:
    """Reject updates of the pin and any change to stored file bytes."""
    if _table_columns(connection, "runs") is None:
        return
    connection.execute(text("DROP TRIGGER IF EXISTS runs_inputs_pinned"))
    connection.execute(text(_RUN_INPUTS_GUARD_SQL))
    if _table_columns(connection, "run_input_files") is None:
        return
    connection.execute(text("DROP TRIGGER IF EXISTS run_input_files_no_update"))
    connection.execute(text("DROP TRIGGER IF EXISTS run_input_files_no_delete"))
    connection.execute(text(_RUN_INPUT_FILES_UPDATE_SQL))
    connection.execute(text(_RUN_INPUT_FILES_DELETE_SQL))


def _ensure_run_worker_heartbeat(connection: Connection) -> None:
    """Add claim heartbeat columns on databases created before worker recovery.

    ``worker_id`` and ``heartbeat_at`` are nullable: a queued run has neither.
    ``requeue_count`` stays for old databases and is reset by Clear; stale
    recovery no longer increments it.
    """
    columns = _table_columns(connection, "runs")
    if columns is None:
        return
    if "worker_id" not in columns:
        connection.execute(text("ALTER TABLE runs ADD COLUMN worker_id VARCHAR(255)"))
    if "heartbeat_at" not in columns:
        connection.execute(text("ALTER TABLE runs ADD COLUMN heartbeat_at DATETIME"))
    if "requeue_count" not in columns:
        connection.execute(
            text("ALTER TABLE runs ADD COLUMN requeue_count INTEGER NOT NULL DEFAULT 0")
        )
