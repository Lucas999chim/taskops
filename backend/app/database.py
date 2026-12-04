"""SQLite engine, sessions, and the immediate write-lock transaction.

``immediate_transaction`` is the SQLite mechanism (``BEGIN IMMEDIATE``) shared
by callers that must not interleave. It is not itself a business lock:

- the API concurrency trigger lock lives in ``app.services.trigger``
- the worker job-claim lock lives in ``app.services.job_claim``
"""

from __future__ import annotations

import logging
import time
from collections.abc import Generator, Iterator
from contextlib import contextmanager
from pathlib import Path

from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.exc import NoSuchTableError
from sqlalchemy.orm import Session, sessionmaker

from app.config import get_settings
from app.models import Base

logger = logging.getLogger("task_orchestrator.db")

_engine: Engine | None = None
_Session: sessionmaker[Session] | None = None

# One transaction-scoped PostgreSQL advisory lock serialises the critical
# sections that SQLite serialises with BEGIN IMMEDIATE (claim, trigger,
# heartbeat, clear, design lock, retention, schedule). Callers keep the same
# semantics: no two blocks run at once, and the lock is released on commit.
_POSTGRES_TRANSACTION_LOCK_KEY = 0x746F726F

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
        settings = get_settings()
        url = settings.sqlalchemy_url()
        connect_args: dict[str, object] = {}
        engine_kwargs: dict[str, object] = {}
        if url.startswith("sqlite"):
            connect_args["check_same_thread"] = False
            # Writers wait on BEGIN IMMEDIATE instead of failing at once.
            connect_args["timeout"] = 30
        elif url.startswith("postgresql"):
            engine_kwargs.update(
                pool_size=settings.db_pool_size,
                max_overflow=settings.db_max_overflow,
                pool_timeout=settings.db_pool_timeout,
                pool_recycle=settings.db_pool_recycle_seconds,
            )
        engine = create_engine(url, connect_args=connect_args, **engine_kwargs)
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
    """A session wrapped around one outer transaction.

    SQLite uses ``BEGIN IMMEDIATE`` (a reserved write lock before the first
    read). PostgreSQL takes a transaction-scoped advisory lock instead, because
    it has no equivalent statement. Both give the same guarantee to callers: one
    critical section at a time. ``Session.commit`` only releases the savepoint
    SQLAlchemy opens inside the outer transaction; ``commit`` also commits the
    outer transaction.
    """

    def __init__(
        self,
        session: Session,
        connection: Connection,
        dbapi: object | None,
        previous: str | None,
        previous_busy_timeout: int | None = None,
    ):
        self.session = session
        self._connection = connection
        self._dbapi = dbapi
        self._previous = previous
        self._previous_busy_timeout = previous_busy_timeout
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
                if self._dbapi is not None:
                    # PRAGMA settings belong to the connection, not the
                    # transaction; restore the pool's default before it goes
                    # back for other callers.
                    if self._previous_busy_timeout is not None:
                        try:
                            self._connection.exec_driver_sql(
                                f"PRAGMA busy_timeout = {self._previous_busy_timeout}"
                            )
                        except Exception:
                            pass
                    self._dbapi.isolation_level = self._previous  # type: ignore[attr-defined]
                self._connection.close()


@contextmanager
def immediate_transaction(
    timeout_ms: int | None = None,
    operation: str | None = None,
) -> Iterator[ImmediateTransaction]:
    """Open one critical-section transaction; SQLite takes a write reservation.

    ``timeout_ms`` makes a contended lock fail quickly instead of waiting for
    the connection's default busy/lock timeout. Callers that must surface a
    conflict to a request use it; background workers keep the default wait.

    ``operation`` is an optional label for the PostgreSQL lock-wait WARN, such
    as ``"claim"``; it never changes locking behaviour. SQLite ignores both the
    label and ``DB_LOCK_WAIT_WARN_MS``.
    """
    connection = get_engine().connect()
    if connection.dialect.name == "postgresql":
        tx = _postgres_transaction(connection, timeout_ms, operation)
    else:
        tx = _sqlite_transaction(connection, timeout_ms)
    try:
        yield tx
    finally:
        tx.close()


def _sqlite_transaction(
    connection: Connection, timeout_ms: int | None = None
) -> ImmediateTransaction:
    dbapi = connection.connection.driver_connection
    if dbapi is None:
        connection.close()
        raise RuntimeError("sqlite driver connection is unavailable")
    previous = dbapi.isolation_level
    previous_busy_timeout = None
    # Stop sqlite3 from emitting its own BEGIN so ours is IMMEDIATE.
    dbapi.isolation_level = None
    try:
        if timeout_ms is not None:
            previous_busy_timeout = int(
                connection.exec_driver_sql("PRAGMA busy_timeout").scalar() or 0
            )
            connection.exec_driver_sql(f"PRAGMA busy_timeout = {int(timeout_ms)}")
        connection.exec_driver_sql("BEGIN IMMEDIATE")
        session = Session(
            bind=connection,
            autoflush=False,
            join_transaction_mode="create_savepoint",
        )
        return ImmediateTransaction(
            session, connection, dbapi, previous, previous_busy_timeout
        )
    except Exception:
        if previous_busy_timeout is not None:
            try:
                connection.exec_driver_sql(
                    f"PRAGMA busy_timeout = {previous_busy_timeout}"
                )
            except Exception:
                pass
        dbapi.isolation_level = previous
        connection.close()
        raise


def _postgres_transaction(
    connection: Connection,
    timeout_ms: int | None = None,
    operation: str | None = None,
) -> ImmediateTransaction:
    """Serialise the critical section with a transaction-scoped advisory lock.

    The lock is released by the outer commit or rollback, so a crash cannot
    leave it held. It mirrors SQLite's single-writer reservation and keeps
    every caller's claim/trigger/clear semantics unchanged.

    The wait is measured without changing it. When it reaches
    ``DB_LOCK_WAIT_WARN_MS`` (default 1000 ms, 0 means every acquisition), one
    machine-readable WARN line is logged with ``elapsed_ms``, ``threshold_ms``
    and ``lock_key``; ``operation`` is appended when the caller supplied one.
    """
    try:
        if timeout_ms is not None:
            connection.execute(text(f"SET LOCAL lock_timeout = {int(timeout_ms)}"))
        warn_ms = get_settings().db_lock_wait_warn_ms
        started = time.monotonic()
        connection.execute(
            text("SELECT pg_advisory_xact_lock(:key)"),
            {"key": _POSTGRES_TRANSACTION_LOCK_KEY},
        )
        elapsed_ms = (time.monotonic() - started) * 1000.0
        if elapsed_ms >= warn_ms:
            message = (
                "db_lock_wait_exceeded"
                f" elapsed_ms={elapsed_ms:.3f}"
                f" threshold_ms={warn_ms}"
                f" lock_key={_POSTGRES_TRANSACTION_LOCK_KEY}"
            )
            if operation:
                message += f" operation={operation}"
            logger.warning(message)
        session = Session(
            bind=connection,
            autoflush=False,
            join_transaction_mode="create_savepoint",
        )
        return ImmediateTransaction(session, connection, None, None)
    except Exception:
        connection.close()
        raise


def init_db() -> None:
    url = get_settings().sqlalchemy_url()
    if url.startswith("sqlite:///"):
        raw = url.removeprefix("sqlite:///")
        if raw and raw != ":memory:":
            Path(raw).parent.mkdir(parents=True, exist_ok=True)
    engine = get_engine()
    # Create every table and migrate an older schema as one unit: a failure at
    # any step leaves the database exactly as it was before startup.
    with _startup_transaction(engine) as connection:
        # Importing Base via app.models registers every table.
        Base.metadata.create_all(bind=connection)
        _migrate_schema(connection)
        _ensure_audit_purge_guard(connection)
        if connection.dialect.name == "sqlite":
            # SQLite-only guards: these use RAISE(ABORT) triggers.
            connection.execute(text(_AUDIT_UPDATE_TRIGGER))
            connection.execute(text(_ATTEMPT_GUARD_SQL))
            _ensure_run_input_guards(connection)
        else:
            _ensure_postgres_triggers(connection)


@contextmanager
def _startup_transaction(engine: Engine) -> Iterator[Connection]:
    """One all-or-nothing transaction around table creation and migration.

    PostgreSQL has transactional DDL, so ``engine.begin`` is enough. SQLite's
    DBAPI does not open a transaction for DDL on its own (CREATE/ALTER would
    autocommit), so the transaction is opened explicitly before the first
    statement. Foreign keys stay off for the whole unit on SQLite: the
    ``connection_slots`` rebuild needs them off, and SQLite refuses to change
    the pragma while a transaction is active. The connection is returned to the
    pool with them on again.
    """
    if engine.dialect.name != "sqlite":
        with engine.begin() as connection:
            yield connection
        return

    connection = engine.connect()
    dbapi = connection.connection.driver_connection
    if dbapi is None:
        connection.close()
        raise RuntimeError("sqlite driver connection is unavailable")
    previous = dbapi.isolation_level
    # Stop sqlite3 from emitting its own BEGIN/COMMIT around statements.
    dbapi.isolation_level = None
    try:
        connection.exec_driver_sql("PRAGMA foreign_keys=OFF")
        connection.exec_driver_sql("BEGIN IMMEDIATE")
        try:
            yield connection
        except BaseException:
            connection.rollback()
            raise
        else:
            connection.commit()
    finally:
        try:
            connection.exec_driver_sql("PRAGMA foreign_keys=ON")
        except Exception:
            pass
        dbapi.isolation_level = previous
        connection.close()


def _migrate_schema(connection: Connection) -> None:
    """Idempotent column and index migration for SQLite and PostgreSQL.

    Every check uses SQLAlchemy's inspector, not ``sqlite_master``, so the same
    path runs on both dialects. SQLite-only checks that rebuild a table (the
    ``connection_slots`` kind constraint) branch inside their own helper.
    """
    _ensure_attempt_read_only(connection)
    _ensure_password_ciphertext(connection)
    _ensure_host_secrets(connection)
    _ensure_connection_extra(connection)
    _ensure_connection_max_concurrency(connection)
    _ensure_slot_kind_http(connection)
    _ensure_slot_kind_smtp(connection)
    _ensure_connection_slot_schema(connection)
    _ensure_version_published(connection)
    _ensure_version_archived(connection)
    _ensure_run_debug(connection)
    _ensure_run_try_node(connection)
    _ensure_run_dry_run(connection)
    _ensure_run_worker_heartbeat(connection)
    _ensure_run_scheduled(connection)
    _ensure_run_inputs(connection)
    _ensure_auth_session_lifetime(connection)
    _ensure_auth_session_indexes(connection)
    _ensure_dag_concurrency(connection)
    _ensure_dag_schedule(connection)
    _ensure_dag_draft(connection)


def _ensure_audit_purge_guard(connection: Connection) -> None:
    """Install the admin purge switch. Its triggers are SQLite-only."""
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
    if connection.dialect.name == "sqlite":
        connection.execute(
            text("INSERT OR IGNORE INTO audit_purge_guard (id, flag) VALUES (1, 0)")
        )
        connection.execute(text("DROP TRIGGER IF EXISTS audits_no_delete"))
        connection.execute(text(_AUDIT_DELETE_TRIGGER))
    else:
        connection.execute(
            text(
                "INSERT INTO audit_purge_guard (id, flag) VALUES (1, 0) "
                "ON CONFLICT (id) DO NOTHING"
            )
        )


def _ensure_attempt_read_only(connection: Connection) -> None:
    """Add ``attempts.read_only`` on databases created before Clear execution."""
    columns = _table_columns(connection, "attempts")
    if columns is None or "read_only" in columns:
        return
    connection.execute(
        text("ALTER TABLE attempts ADD COLUMN read_only BOOLEAN NOT NULL DEFAULT FALSE")
    )


def _ensure_password_ciphertext(connection: Connection) -> None:
    """Add ``data_sources.password_ciphertext`` on databases created before it."""
    columns = _table_columns(connection, "data_sources")
    if columns is None or "password_ciphertext" in columns:
        return
    connection.execute(text("ALTER TABLE data_sources ADD COLUMN password_ciphertext TEXT"))


def _ensure_auth_session_lifetime(connection: Connection) -> None:
    """Add session lifetime columns; existing rows get NULL and are rejected."""
    columns = _table_columns(connection, "auth_sessions")
    if columns is None:
        return
    if "expires_at" not in columns:
        connection.execute(
            text(f"ALTER TABLE auth_sessions ADD COLUMN expires_at {_datetime_type(connection)}")
        )
    if "last_used_at" not in columns:
        connection.execute(
            text(
                f"ALTER TABLE auth_sessions ADD COLUMN last_used_at {_datetime_type(connection)}"
            )
        )


def _ensure_auth_session_indexes(connection: Connection) -> None:
    """Index the three columns the session checks and purge filter on."""
    if _table_columns(connection, "auth_sessions") is None:
        return
    for column in ("expires_at", "last_used_at", "revoked_at"):
        connection.execute(
            text(
                f"CREATE INDEX IF NOT EXISTS ix_auth_sessions_{column} "
                f"ON auth_sessions ({column})"
            )
        )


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
    if connection.dialect.name != "sqlite":
        _ensure_postgres_slot_kind(connection, "http_connection")
        return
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
    if connection.dialect.name != "sqlite":
        _ensure_postgres_slot_kind(connection, "smtp_connection")
        return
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


def _ensure_postgres_slot_kind(connection: Connection, kind: str) -> None:
    """Extend the connection kind check constraint on PostgreSQL.

    Older databases were created before the http/smtp kinds existed. SQLite
    rebuilds the table; PostgreSQL can drop and re-add the named constraint.
    """
    constraint_name: str | None = None
    constraint_sql = ""
    for constraint in inspect(connection).get_check_constraints("connection_slots"):
        sqltext = constraint.get("sqltext") or ""
        if "connection_kind" in sqltext:
            constraint_name = constraint.get("name")
            constraint_sql = sqltext
            break
    if kind in constraint_sql:
        return
    if constraint_name:
        connection.execute(
            text(f'ALTER TABLE connection_slots DROP CONSTRAINT "{constraint_name}"')
        )
    connection.execute(
        text(
            "ALTER TABLE connection_slots ADD CONSTRAINT ck_connection_slots_kind "
            "CHECK (connection_kind IN "
            "('data_source', 'host', 'http_connection', 'smtp_connection'))"
        )
    )


def _ensure_connection_slot_schema(connection: Connection) -> None:
    """Finish the connection_slots shape on PostgreSQL.

    Older databases predate the held-only partial unique index, the state check,
    and the foreign keys. SQLite gets these from its table rebuild; PostgreSQL
    adds them in place. A full unique index on run_id (from an older model) is
    replaced with the partial index so a waiting and a held slot can coexist.
    """
    if connection.dialect.name != "postgresql":
        return
    if _table_columns(connection, "connection_slots") is None:
        return
    inspector = inspect(connection)

    state_sql = " ".join(
        constraint.get("sqltext") or ""
        for constraint in inspector.get_check_constraints("connection_slots")
        if "state" in (constraint.get("sqltext") or "")
    )
    if "'waiting'" not in state_sql or "'held'" not in state_sql:
        connection.execute(
            text(
                "ALTER TABLE connection_slots ADD CONSTRAINT ck_connection_slots_state "
                "CHECK (state IN ('waiting', 'held'))"
            )
        )

    index_def = connection.execute(
        text(
            "SELECT indexdef FROM pg_indexes "
            "WHERE schemaname = current_schema() AND tablename = 'connection_slots' "
            "AND indexname = 'uq_connection_slots_one_held_per_run'"
        )
    ).scalar()
    if index_def is None:
        connection.execute(
            text(
                "CREATE UNIQUE INDEX uq_connection_slots_one_held_per_run "
                "ON connection_slots (run_id) WHERE state = 'held'"
            )
        )
    elif " WHERE " not in index_def.upper():
        connection.execute(text("DROP INDEX uq_connection_slots_one_held_per_run"))
        connection.execute(
            text(
                "CREATE UNIQUE INDEX uq_connection_slots_one_held_per_run "
                "ON connection_slots (run_id) WHERE state = 'held'"
            )
        )

    connection.execute(
        text(
            "CREATE INDEX IF NOT EXISTS ix_connection_slots_target "
            "ON connection_slots (connection_kind, connection_id, state)"
        )
    )
    connection.execute(
        text(
            "CREATE INDEX IF NOT EXISTS ix_connection_slots_run_id "
            "ON connection_slots (run_id)"
        )
    )

    referred = {
        foreign_key.get("referred_table")
        for foreign_key in inspector.get_foreign_keys("connection_slots")
    }
    if "attempts" not in referred:
        connection.execute(
            text(
                "ALTER TABLE connection_slots ADD CONSTRAINT fk_connection_slots_attempt "
                "FOREIGN KEY (attempt_id) REFERENCES attempts (id)"
            )
        )
    if "runs" not in referred:
        connection.execute(
            text(
                "ALTER TABLE connection_slots ADD CONSTRAINT fk_connection_slots_run "
                "FOREIGN KEY (run_id) REFERENCES runs (id)"
            )
        )


def _ensure_host_secrets(connection: Connection) -> None:
    """Add host ciphertext columns on databases created before ssh execution."""
    columns = _table_columns(connection, "hosts")
    if columns is None:
        return
    if "password_ciphertext" not in columns:
        connection.execute(text("ALTER TABLE hosts ADD COLUMN password_ciphertext TEXT"))
    if "private_key_ciphertext" not in columns:
        connection.execute(text("ALTER TABLE hosts ADD COLUMN private_key_ciphertext TEXT"))


def _table_columns(connection: Connection, table: str) -> set[str] | None:
    """Return the column names of ``table`` on any dialect, or None if absent."""
    try:
        return {column["name"] for column in inspect(connection).get_columns(table)}
    except NoSuchTableError:
        return None


def _datetime_type(connection: Connection) -> str:
    """``DATETIME`` is SQLite-only; PostgreSQL spells the same type TIMESTAMP."""
    return "TIMESTAMP" if connection.dialect.name == "postgresql" else "DATETIME"


def _ensure_version_published(connection: Connection) -> None:
    """Add ``dag_versions.published`` on databases created before debug snapshots."""
    columns = _table_columns(connection, "dag_versions")
    if columns is None or "published" in columns:
        return
    connection.execute(
        text("ALTER TABLE dag_versions ADD COLUMN published BOOLEAN NOT NULL DEFAULT TRUE")
    )


def _ensure_version_archived(connection: Connection) -> None:
    """Add ``dag_versions.archived`` on databases created before archive.

    Existing rows stay selectable until archived. There is no unarchive.
    """
    columns = _table_columns(connection, "dag_versions")
    if columns is None or "archived" in columns:
        return
    connection.execute(
        text("ALTER TABLE dag_versions ADD COLUMN archived BOOLEAN NOT NULL DEFAULT FALSE")
    )


def _ensure_run_debug(connection: Connection) -> None:
    """Add ``runs.debug`` on databases created before separate debug history."""
    columns = _table_columns(connection, "runs")
    if columns is None or "debug" in columns:
        return
    connection.execute(text("ALTER TABLE runs ADD COLUMN debug BOOLEAN NOT NULL DEFAULT FALSE"))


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
    connection.execute(text("ALTER TABLE runs ADD COLUMN dry_run BOOLEAN NOT NULL DEFAULT FALSE"))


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
            text("ALTER TABLE dags ADD COLUMN schedule_enabled BOOLEAN NOT NULL DEFAULT FALSE")
        )
    if "schedule_cron" not in columns:
        connection.execute(text("ALTER TABLE dags ADD COLUMN schedule_cron VARCHAR(128)"))
    if "schedule_daily_time" not in columns:
        connection.execute(text("ALTER TABLE dags ADD COLUMN schedule_daily_time VARCHAR(5)"))
    if "schedule_timezone" not in columns:
        connection.execute(text("ALTER TABLE dags ADD COLUMN schedule_timezone VARCHAR(64)"))
    if "schedule_cursor" not in columns:
        connection.execute(
            text(f"ALTER TABLE dags ADD COLUMN schedule_cursor {_datetime_type(connection)}")
        )
    if "schedule_updated_at" not in columns:
        connection.execute(
            text(
                f"ALTER TABLE dags ADD COLUMN schedule_updated_at {_datetime_type(connection)}"
            )
        )
    if "schedule_catch_up" not in columns:
        connection.execute(
            text(
                "ALTER TABLE dags ADD COLUMN schedule_catch_up BOOLEAN NOT NULL DEFAULT TRUE"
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
            text("ALTER TABLE runs ADD COLUMN scheduled BOOLEAN NOT NULL DEFAULT FALSE")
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
        connection.execute(
            text(f"ALTER TABLE runs ADD COLUMN heartbeat_at {_datetime_type(connection)}")
        )
    if "requeue_count" not in columns:
        connection.execute(
            text("ALTER TABLE runs ADD COLUMN requeue_count INTEGER NOT NULL DEFAULT 0")
        )


_POSTGRES_TRIGGER_SQL = (
    # Audit rows are append-only unless the admin purge guard is on.
    """
    CREATE OR REPLACE FUNCTION tor_audits_no_update() RETURNS trigger AS $$
    BEGIN
        RAISE EXCEPTION 'audit is append-only';
    END;
    $$ LANGUAGE plpgsql
    """,
    "DROP TRIGGER IF EXISTS audits_no_update ON audits",
    "CREATE TRIGGER audits_no_update BEFORE UPDATE ON audits "
    "FOR EACH ROW EXECUTE FUNCTION tor_audits_no_update()",
    """
    CREATE OR REPLACE FUNCTION tor_audits_no_delete() RETURNS trigger AS $$
    BEGIN
        IF COALESCE((SELECT flag FROM audit_purge_guard WHERE id = 1), 0) != 1 THEN
            RAISE EXCEPTION 'audit is append-only';
        END IF;
        RETURN OLD;
    END;
    $$ LANGUAGE plpgsql
    """,
    "DROP TRIGGER IF EXISTS audits_no_delete ON audits",
    "CREATE TRIGGER audits_no_delete BEFORE DELETE ON audits "
    "FOR EACH ROW EXECUTE FUNCTION tor_audits_no_delete()",
    # A read-only attempt cannot be updated again.
    """
    CREATE OR REPLACE FUNCTION tor_attempts_readonly_no_update() RETURNS trigger AS $$
    BEGIN
        RAISE EXCEPTION 'attempt is read-only';
    END;
    $$ LANGUAGE plpgsql
    """,
    "DROP TRIGGER IF EXISTS attempts_readonly_no_update ON attempts",
    "CREATE TRIGGER attempts_readonly_no_update BEFORE UPDATE ON attempts "
    "FOR EACH ROW WHEN (OLD.read_only) "
    "EXECUTE FUNCTION tor_attempts_readonly_no_update()",
    # A run's pinned inputs never change.
    """
    CREATE OR REPLACE FUNCTION tor_runs_inputs_pinned() RETURNS trigger AS $$
    BEGIN
        IF OLD.inputs::text IS DISTINCT FROM NEW.inputs::text THEN
            RAISE EXCEPTION 'run inputs are pinned';
        END IF;
        RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
    """,
    "DROP TRIGGER IF EXISTS runs_inputs_pinned ON runs",
    "CREATE TRIGGER runs_inputs_pinned BEFORE UPDATE ON runs "
    "FOR EACH ROW EXECUTE FUNCTION tor_runs_inputs_pinned()",
    # Stored input file bytes are immutable after the run starts.
    """
    CREATE OR REPLACE FUNCTION tor_run_input_files_immutable() RETURNS trigger AS $$
    BEGIN
        RAISE EXCEPTION 'run input files are pinned';
    END;
    $$ LANGUAGE plpgsql
    """,
    "DROP TRIGGER IF EXISTS run_input_files_no_update ON run_input_files",
    "CREATE TRIGGER run_input_files_no_update BEFORE UPDATE ON run_input_files "
    "FOR EACH ROW EXECUTE FUNCTION tor_run_input_files_immutable()",
    "DROP TRIGGER IF EXISTS run_input_files_no_delete ON run_input_files",
    "CREATE TRIGGER run_input_files_no_delete BEFORE DELETE ON run_input_files "
    "FOR EACH ROW EXECUTE FUNCTION tor_run_input_files_immutable()",
)


def _ensure_postgres_triggers(connection: Connection) -> None:
    """Install the same append-only and pin guards SQLite gets from triggers."""
    for statement in _POSTGRES_TRIGGER_SQL:
        connection.execute(text(statement))
