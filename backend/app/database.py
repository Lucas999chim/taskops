"""PostgreSQL engine, sessions, and the serialised critical-section transaction.

``immediate_transaction`` takes one transaction-scoped PostgreSQL advisory
lock, shared by callers that must not interleave. It is not itself a business
lock:

- the API concurrency trigger lock lives in ``app.services.trigger``
- the worker job-claim lock lives in ``app.services.job_claim``
"""

from __future__ import annotations

from collections.abc import Generator, Iterator
from contextlib import contextmanager
from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.orm import Session, sessionmaker

from app.config import get_settings

_engine: Engine | None = None
_Session: sessionmaker[Session] | None = None

# One transaction-scoped advisory lock serialises critical sections
# (claim, trigger, heartbeat, clear, design lock, retention, schedule).
_POSTGRES_TRANSACTION_LOCK_KEY = 0x746F726F

# Distinct advisory lock that serialises concurrent ``init_db`` runs.
_POSTGRES_STARTUP_LOCK_KEY = 0x746F7269

_BACKEND_ROOT = Path(__file__).resolve().parents[1]
_ALEMBIC_INI = _BACKEND_ROOT / "alembic.ini"
_ALEMBIC_SCRIPTS = _BACKEND_ROOT / "alembic"


def get_engine() -> Engine:
    global _engine, _Session
    if _engine is None:
        settings = get_settings()
        url = settings.sqlalchemy_url()
        engine = create_engine(
            url,
            pool_size=settings.db_pool_size,
            max_overflow=settings.db_max_overflow,
            pool_timeout=settings.db_pool_timeout,
            pool_recycle=settings.db_pool_recycle_seconds,
            pool_pre_ping=True,
        )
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

    ``Session.commit`` only releases the inner savepoint; ``commit`` also
    commits the outer transaction and releases any advisory lock.
    """

    def __init__(self, session: Session, connection: Connection):
        self.session = session
        self._connection = connection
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
                    self._connection.rollback()
                except Exception:
                    pass
        finally:
            try:
                self.session.close()
            finally:
                self._connection.close()


@contextmanager
def immediate_transaction(
    timeout_ms: int | None = None,
    *,
    advisory_lock: bool = True,
) -> Iterator[ImmediateTransaction]:
    """Open one critical-section transaction.

    Takes the shared advisory lock by default. ``advisory_lock=False`` is for
    the node-executor hot path (row locks, ``SKIP LOCKED``, atomic counter).
    ``timeout_ms`` fails quickly when a lock is contended.
    """
    connection = get_engine().connect()
    tx = _postgres_transaction(connection, timeout_ms, advisory_lock=advisory_lock)
    try:
        yield tx
    finally:
        tx.close()


def lock_trigger_section(session) -> None:
    """Take the critical-section advisory lock inside an existing transaction."""
    session.execute(
        text("SELECT pg_advisory_xact_lock(:key)"),
        {"key": _POSTGRES_TRANSACTION_LOCK_KEY},
    )


def _postgres_transaction(
    connection: Connection,
    timeout_ms: int | None = None,
    *,
    advisory_lock: bool = True,
) -> ImmediateTransaction:
    """Serialise the critical section with a transaction-scoped advisory lock."""
    try:
        if timeout_ms is not None:
            connection.execute(text(f"SET LOCAL lock_timeout = {int(timeout_ms)}"))
        if advisory_lock:
            connection.execute(
                text("SELECT pg_advisory_xact_lock(:key)"),
                {"key": _POSTGRES_TRANSACTION_LOCK_KEY},
            )
        session = Session(
            bind=connection,
            autoflush=False,
            join_transaction_mode="create_savepoint",
        )
        return ImmediateTransaction(session, connection)
    except Exception:
        connection.close()
        raise


def init_db() -> None:
    """Bring the PostgreSQL schema to Alembic head in one locked transaction.

    * **Fresh** (no tables, no ``alembic_version``): upgrade ``0001`` to head.
    * **Versioned** (``alembic_version`` exists): upgrade to head.
    * **Unversioned non-empty**: fail fast with ``RuntimeError`` untouched.
    """
    engine = get_engine()
    with _startup_transaction(engine) as connection:
        _acquire_startup_lock(connection)
        if inspect(connection).has_table("alembic_version"):
            _upgrade_to_head(connection)
        elif _has_any_table(connection):
            raise RuntimeError(
                "Unversioned non-empty database detected (tables exist without "
                "alembic_version). Automatic adoption of pre-Alembic schemas is "
                "no longer supported; reset/recreate the database or bring it "
                "under Alembic management before starting."
            )
        else:
            _upgrade_to_head(connection)
        _ensure_runtime_counter(connection)
        _ensure_audit_purge_guard(connection)
        _ensure_postgres_triggers(connection)


@contextmanager
def _startup_transaction(engine: Engine) -> Iterator[Connection]:
    """All-or-nothing transaction around schema creation and migration."""
    with engine.begin() as connection:
        yield connection


def _acquire_startup_lock(connection: Connection) -> None:
    """Serialise concurrent ``init_db`` calls for this transaction."""
    connection.execute(
        text("SELECT pg_advisory_xact_lock(:key)"),
        {"key": _POSTGRES_STARTUP_LOCK_KEY},
    )


def _has_any_table(connection: Connection) -> bool:
    """True when the search path already contains at least one table."""
    return bool(inspect(connection).get_table_names())


def _alembic_config(connection: Connection | None = None) -> Config:
    """Build an Alembic Config, binding ``connection`` when passed from ``init_db``."""
    config = Config(str(_ALEMBIC_INI))
    config.set_main_option("script_location", str(_ALEMBIC_SCRIPTS))
    if connection is not None:
        config.attributes["connection"] = connection
    return config


def _upgrade_to_head(connection: Connection) -> None:
    command.upgrade(_alembic_config(connection), "head")


def _ensure_runtime_counter(connection: Connection) -> None:
    """Seed the single global counter row once Alembic has created the table."""
    if not inspect(connection).has_table("runtime_counters"):
        return
    connection.execute(
        text(
            "INSERT INTO runtime_counters (id, running_nodes) VALUES (1, 0) "
            "ON CONFLICT (id) DO NOTHING"
        )
    )


def _ensure_audit_purge_guard(connection: Connection) -> None:
    """Install the admin purge switch that the delete trigger reads."""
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
    connection.execute(
        text(
            "INSERT INTO audit_purge_guard (id, flag) VALUES (1, 0) "
            "ON CONFLICT (id) DO NOTHING"
        )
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
    # Stored input file bytes are immutable after the run starts. The only
    # allowed delete is the retention sweep, which opts in per transaction.
    """
    CREATE OR REPLACE FUNCTION tor_run_input_files_immutable() RETURNS trigger AS $$
    BEGIN
        IF TG_OP = 'DELETE'
           AND current_setting('tor.run_history_purge', true) = 'on' THEN
            RETURN OLD;
        END IF;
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
    """Install the append-only and pin guards as PostgreSQL triggers."""
    for statement in _POSTGRES_TRIGGER_SQL:
        connection.execute(text(statement))


RUN_HISTORY_PURGE_SETTING = "tor.run_history_purge"


def allow_run_history_purge(session: Session) -> None:
    """Allow deleting pinned run_input_files rows in this transaction only."""
    session.execute(
        text("SELECT set_config(:setting, 'on', true)"),
        {"setting": RUN_HISTORY_PURGE_SETTING},
    )
