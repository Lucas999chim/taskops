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
from sqlalchemy.exc import NoSuchTableError
from sqlalchemy.orm import Session, sessionmaker

from app.config import get_settings
from app.models import Base

_engine: Engine | None = None
_Session: sessionmaker[Session] | None = None

# One transaction-scoped PostgreSQL advisory lock serialises the critical
# sections (claim, trigger, heartbeat, clear, design lock, retention,
# schedule). Callers keep the same semantics: no two blocks run at once, and
# the lock is released on commit.
_POSTGRES_TRANSACTION_LOCK_KEY = 0x746F726F

# A second advisory lock serialises schema startup. Every API and worker
# process runs ``init_db``; without the lock two of them can inspect an
# unversioned database at the same time and both try to adopt it. The key is
# distinct from the critical-section key so a restart never blocks a running
# claim, trigger, or heartbeat.
_POSTGRES_STARTUP_LOCK_KEY = 0x746F7269

_BACKEND_ROOT = Path(__file__).resolve().parents[1]
_ALEMBIC_INI = _BACKEND_ROOT / "alembic.ini"
_ALEMBIC_SCRIPTS = _BACKEND_ROOT / "alembic"
# The revision that describes the schema every pre-Alembic database already
# has. Adoption stamps exactly this revision, never "head": if a later
# revision is added, the following upgrade must still apply it.
_ALEMBIC_BASELINE_REVISION = "0001_baseline"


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

    PostgreSQL takes a transaction-scoped advisory lock, which gives callers
    one critical section at a time. ``Session.commit`` only releases the
    savepoint SQLAlchemy opens inside the outer transaction; ``commit`` also
    commits the outer transaction.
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

    By default the transaction takes the shared transaction-scoped advisory
    lock that serialises claim, trigger, heartbeat, Clear, and retention.
    ``advisory_lock=False`` is for the node-executor hot path, which uses row
    locks, ``SKIP LOCKED``, and the atomic counter instead. ``timeout_ms``
    makes a contended lock fail quickly instead of waiting for the connection's
    default lock timeout.

    The path never nests two non-advisory transactions in one thread; each
    claim, completion, and finalization owns exactly one short transaction.
    """
    connection = get_engine().connect()
    tx = _postgres_transaction(connection, timeout_ms, advisory_lock=advisory_lock)
    try:
        yield tx
    finally:
        tx.close()


def lock_trigger_section(session) -> None:
    """Take the critical-section advisory lock inside an existing transaction.

    The node-mode control lane opens its own attempt transaction without the
    global advisory lock. A ``trigger_task`` evaluation that queues a child
    run takes this same transaction-scoped lock first, so its concurrency
    check and insert serialize with every API trigger exactly like
    ``immediate_transaction()``.
    """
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
    """Serialise the critical section with a transaction-scoped advisory lock.

    The lock is released by the outer commit or rollback, so a crash cannot
    leave it held. It keeps every caller's claim/trigger/clear semantics
    unchanged. Node-mode claims pass ``advisory_lock=False`` and rely on row
    locks plus ``SKIP LOCKED`` so different runs can be claimed concurrently.
    """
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
    """Bring the PostgreSQL schema to Alembic head as one transaction.

    Three database states are supported:

    * **Fresh**: no business tables and no ``alembic_version``. Alembic runs
      the baseline revision and creates every table.
    * **Legacy**: business tables exist but ``alembic_version`` does not.
      ``create_all`` adds missing tables, the idempotent ``_migrate_schema``
      helpers add missing columns, then Alembic is stamped at the baseline
      revision and any revision after it is applied. Existing rows are never
      dropped.
    * **Versioned**: ``alembic_version`` exists. Alembic upgrades from the
      recorded revision.

    The transaction-scoped startup advisory lock makes concurrent API/worker
    starts serial. A second process waits, then sees the version row written by
    the first and upgrades instead of adopting again. PostgreSQL DDL is
    transactional, so a failed step leaves the database untouched.
    """
    engine = get_engine()
    with _startup_transaction(engine) as connection:
        _acquire_startup_lock(connection)
        if inspect(connection).has_table("alembic_version"):
            _upgrade_to_head(connection)
        elif _has_any_table(connection):
            _adopt_legacy_schema(connection)
        else:
            _upgrade_to_head(connection)
        _ensure_runtime_counter(connection)
        _ensure_audit_purge_guard(connection)
        _ensure_postgres_triggers(connection)


@contextmanager
def _startup_transaction(engine: Engine) -> Iterator[Connection]:
    """One all-or-nothing transaction around schema creation and migration.

    PostgreSQL has transactional DDL, so ``engine.begin`` is enough. Alembic
    runs on the same connection and never commits on its own.
    """
    with engine.begin() as connection:
        yield connection


def _acquire_startup_lock(connection: Connection) -> None:
    """Serialise concurrent ``init_db`` calls for this transaction."""
    connection.execute(
        text("SELECT pg_advisory_xact_lock(:key)"),
        {"key": _POSTGRES_STARTUP_LOCK_KEY},
    )


def _has_any_table(connection: Connection) -> bool:
    """True when the search path already contains at least one table.

    A legacy database may have only part of the schema (an older release, or a
    startup that failed before Alembic existed). Any table means the baseline
    must not create tables blindly; the adoption path fills the gaps first.
    """
    return bool(inspect(connection).get_table_names())


def _alembic_config(connection: Connection | None = None) -> Config:
    """Build a Config that points at this checkout's migration scripts.

    ``init_db`` passes the open startup connection, so ``upgrade`` and
    ``stamp`` join the caller's transaction. The CLI path leaves it unset and
    ``env.py`` builds an engine from ``DATABASE_URL``.
    """
    config = Config(str(_ALEMBIC_INI))
    config.set_main_option("script_location", str(_ALEMBIC_SCRIPTS))
    if connection is not None:
        config.attributes["connection"] = connection
    return config


def _upgrade_to_head(connection: Connection) -> None:
    command.upgrade(_alembic_config(connection), "head")


def _stamp_baseline(connection: Connection) -> None:
    """Record the baseline as applied without skipping future revisions."""
    command.stamp(_alembic_config(connection), _ALEMBIC_BASELINE_REVISION)


def _adopt_legacy_schema(connection: Connection) -> None:
    """Converge an unversioned database, then record the baseline as applied.

    ``create_all`` creates tables that the column-level helpers do not, and
    ``_migrate_schema`` adds every historical column and index in place. Once
    the shape matches the models, stamping the baseline records that revision
    as applied; any later revision still applies through ``upgrade``.
    """
    Base.metadata.create_all(bind=connection)
    _migrate_schema(connection)
    _stamp_baseline(connection)
    _upgrade_to_head(connection)


def _migrate_schema(connection: Connection) -> None:
    """Idempotent column and index migration for unversioned databases.

    This is the adoption path only. A database that already has
    ``alembic_version`` upgrades through revisions instead. Every check uses
    SQLAlchemy's inspector, and the whole sequence runs inside the startup
    transaction, so a failure leaves the previous shape in place.
    """
    _ensure_attempt_read_only(connection)
    _ensure_password_ciphertext(connection)
    _ensure_host_secrets(connection)
    _ensure_connection_extra(connection)
    _ensure_connection_max_concurrency(connection)
    _ensure_connection_team_scope(connection)
    _ensure_slot_kind_http(connection)
    _ensure_slot_kind_smtp(connection)
    _ensure_connection_slot_schema(connection)
    _ensure_connection_slot_multi_target(connection)
    _ensure_version_published(connection)
    _ensure_version_archived(connection)
    _ensure_run_debug(connection)
    _ensure_run_try_node(connection)
    _ensure_run_dry_run(connection)
    _ensure_run_worker_heartbeat(connection)
    _ensure_run_scheduled(connection)
    _ensure_run_scheduled_for(connection)
    _ensure_run_inputs(connection)
    _ensure_run_parent_trigger(connection)
    _ensure_auth_session_lifetime(connection)
    _ensure_auth_session_indexes(connection)
    _ensure_auth_session_identity(connection)
    _ensure_user_identities(connection)
    _ensure_dag_concurrency(connection)
    _ensure_dag_enabled(connection)
    _ensure_dag_schedule(connection)
    _ensure_dag_draft(connection)
    _ensure_dag_folder(connection)
    _ensure_dag_active_version(connection)
    _ensure_builtin_example_columns(connection)
    _ensure_node_level_concurrency(connection)
    _ensure_attempt_reschedule(connection)
    _ensure_attempt_summary_columns(connection)
    _ensure_run_node_dep_trigger_rule(connection)
    _ensure_hot_table_indexes(connection)


def _ensure_attempt_reschedule(connection: Connection) -> None:
    """Add the Phase B1 reschedule columns and wake index.

    The attempt status column is a plain VARCHAR, so adding the Python-only
    ``rescheduled`` value needs no PostgreSQL type change. The column
    statements are additive. The wake index uses a normal ``CREATE INDEX``,
    which can briefly block writes to ``attempts`` while it builds.
    """
    attempts = _table_columns(connection, "attempts")
    if attempts is None:
        return
    additions = (
        ("first_started_at", "TIMESTAMPTZ"),
        ("reschedule_at", "TIMESTAMPTZ"),
        ("sensor_state", "JSON"),
    )
    for column, sql_type in additions:
        if column not in attempts:
            connection.execute(
                text(f"ALTER TABLE attempts ADD COLUMN {column} {sql_type}")
            )
    connection.execute(
        text(
            "CREATE INDEX IF NOT EXISTS ix_attempts_reschedule "
            "ON attempts (status, reschedule_at)"
        )
    )


def _ensure_attempt_summary_columns(connection: Connection) -> None:
    """Add persisted attempt timing and failure-summary columns.

    Every column is nullable and has no default, so adding it to an existing
    table is an additive metadata change with no table rewrite. Rows that
    predate the columns keep ``NULL`` and the read paths fall back to the
    attempt log file.
    """
    attempts = _table_columns(connection, "attempts")
    if attempts is None:
        return
    additions = (
        ("started_at", "TIMESTAMPTZ"),
        ("finished_at", "TIMESTAMPTZ"),
        ("error_summary", "VARCHAR(256)"),
    )
    for column, sql_type in additions:
        if column not in attempts:
            connection.execute(
                text(f"ALTER TABLE attempts ADD COLUMN {column} {sql_type}")
            )


def _ensure_hot_table_indexes(connection: Connection) -> None:
    """Add indexes the audit and performance review asked for, idempotently.

    ``create_all`` already creates them on a fresh database (the models declare
    them); this adds the same names to an existing database. ``IF NOT EXISTS``
    makes a second startup a no-op.
    """
    wanted = (
        ("audits", "created_at", "ix_audits_created_at"),
        ("audits", "actor", "ix_audits_actor"),
        ("attempt_xcom", "created_at", "ix_attempt_xcom_created_at"),
        ("runs", "created_at", "ix_runs_created_at"),
        ("runs", "triggered_by", "ix_runs_triggered_by"),
        ("runs", "heartbeat_at", "ix_runs_heartbeat_at"),
        ("attempts", "run_id, node_id, read_only, attempt_number, retry_index",
         "ix_attempts_current"),
    )
    for table, columns, name in wanted:
        existing = _table_columns(connection, table)
        if existing is None:
            continue
        if any(column.strip() not in existing for column in columns.split(",")):
            # An old schema the create_all step did not alter: index only
            # columns that exist, never turn a migration into an error.
            continue
        connection.execute(
            text(f"CREATE INDEX IF NOT EXISTS {name} ON {table} ({columns})")
        )


def _ensure_runtime_counter(connection: Connection) -> None:
    """Seed the single global counter row, whichever path created the table."""
    if _table_columns(connection, "runtime_counters") is None:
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


def _ensure_user_identities(connection: Connection) -> None:
    """Backfill the unified directory from existing local accounts.

    New installations get the table from ``create_all``. Old ones may already
    have local users and the built-in admin, so seed those rows once.
    """
    columns = _table_columns(connection, "user_identities")
    if columns is None:
        return
    has_admin_col = "is_global_admin" in columns
    if _table_columns(connection, "local_users") is not None:
        if has_admin_col:
            connection.execute(
                text(
                    "INSERT INTO user_identities "
                    "(username, auth_source, is_active, is_global_admin) "
                    "SELECT username, 'local', TRUE, is_global_admin FROM local_users "
                    "ON CONFLICT (username) DO NOTHING"
                )
            )
            connection.execute(
                text(
                    "UPDATE user_identities SET is_global_admin = TRUE "
                    "WHERE username IN ("
                    "SELECT username FROM local_users WHERE is_global_admin = TRUE"
                    ")"
                )
            )
        else:
            connection.execute(
                text(
                    "INSERT INTO user_identities (username, auth_source, is_active) "
                    "SELECT username, 'local', TRUE FROM local_users "
                    "ON CONFLICT (username) DO NOTHING"
                )
            )
    if _table_columns(connection, "local_admins") is not None:
        if has_admin_col:
            connection.execute(
                text(
                    "INSERT INTO user_identities "
                    "(username, auth_source, is_active, is_global_admin) "
                    "SELECT username, 'local', TRUE, TRUE FROM local_admins "
                    "ON CONFLICT (username) DO NOTHING"
                )
            )
            connection.execute(
                text(
                    "UPDATE user_identities SET is_global_admin = TRUE "
                    "WHERE username IN (SELECT username FROM local_admins)"
                )
            )
        else:
            connection.execute(
                text(
                    "INSERT INTO user_identities (username, auth_source, is_active) "
                    "SELECT username, 'local', TRUE FROM local_admins "
                    "ON CONFLICT (username) DO NOTHING"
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


def _ensure_auth_session_identity(connection: Connection) -> None:
    """Keep the LDAP group claim so roles can be recomputed on every request."""
    columns = _table_columns(connection, "auth_sessions")
    if columns is None or "ldap_groups" in columns:
        return
    connection.execute(text("ALTER TABLE auth_sessions ADD COLUMN ldap_groups JSON"))


def _ensure_dag_folder(connection: Connection) -> None:
    """A task belongs to zero or one folder; folder id is added in place."""
    columns = _table_columns(connection, "dags")
    if columns is None:
        return
    if "folder_id" not in columns:
        connection.execute(
            text(
                "ALTER TABLE dags ADD COLUMN folder_id INTEGER "
                "REFERENCES task_folders(id) ON DELETE SET NULL"
            )
        )
    connection.execute(
        text("CREATE INDEX IF NOT EXISTS ix_dags_folder_id ON dags (folder_id)")
    )


def _ensure_dag_active_version(connection: Connection) -> None:
    """Add the nullable active version pointer and its FK/index in place.

    Existing rows keep NULL, which the trigger service treats as the newest
    published non-archived version. Matches revision 0003 on fresh databases;
    the FK on ``dags`` -> ``dag_versions`` is added without touching the
    existing ``dag_versions`` -> ``dags`` FK.
    """
    columns = _table_columns(connection, "dags")
    if columns is None:
        return
    if "active_version_id" not in columns:
        connection.execute(text("ALTER TABLE dags ADD COLUMN active_version_id INTEGER"))
    has_fk = any(
        list(fk.get("constrained_columns") or []) == ["active_version_id"]
        and fk.get("referred_table") == "dag_versions"
        for fk in inspect(connection).get_foreign_keys("dags")
    )
    if not has_fk:
        connection.execute(
            text(
                "ALTER TABLE dags ADD CONSTRAINT fk_dags_active_version_id "
                "FOREIGN KEY (active_version_id) REFERENCES dag_versions (id) "
                "ON DELETE SET NULL"
            )
        )
    connection.execute(
        text(
            "CREATE INDEX IF NOT EXISTS ix_dags_active_version_id "
            "ON dags (active_version_id)"
        )
    )


def _ensure_builtin_example_columns(connection: Connection) -> None:
    """Add the built-in example flags on databases created before the seed.

    ``system_settings`` itself is created by ``create_all``; the two task
    tables only need additive columns. Existing rows keep ``false`` and keep
    their current visibility.
    """
    dag_columns = _table_columns(connection, "dags")
    if dag_columns is not None:
        if "is_example" not in dag_columns:
            connection.execute(
                text("ALTER TABLE dags ADD COLUMN is_example BOOLEAN NOT NULL DEFAULT FALSE")
            )
        if "example_key" not in dag_columns:
            connection.execute(text("ALTER TABLE dags ADD COLUMN example_key VARCHAR(64)"))
        connection.execute(
            text("CREATE INDEX IF NOT EXISTS ix_dags_is_example ON dags (is_example)")
        )
        connection.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS ux_dags_example_key "
                "ON dags (example_key) WHERE example_key IS NOT NULL"
            )
        )
    folder_columns = _table_columns(connection, "task_folders")
    if folder_columns is not None and "is_example" not in folder_columns:
        connection.execute(
            text(
                "ALTER TABLE task_folders ADD COLUMN is_example "
                "BOOLEAN NOT NULL DEFAULT FALSE"
            )
        )
        connection.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_task_folders_is_example "
                "ON task_folders (is_example)"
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


def _ensure_connection_team_scope(connection: Connection) -> None:
    """Add nullable ``team_id`` and its index to existing connection tables.

    The column references ``teams(id)`` with ``ON DELETE SET NULL`` so it
    matches revision ``0002_connection_team_scope`` on both legacy adoption
    and a fresh database. Existing rows keep NULL (Global).
    """
    for table in ("data_sources", "hosts", "http_connections", "smtp_connections"):
        columns = _table_columns(connection, table)
        if columns is None:
            continue
        if "team_id" not in columns:
            connection.execute(
                text(
                    f"ALTER TABLE {table} ADD COLUMN team_id INTEGER "
                    "REFERENCES teams (id) ON DELETE SET NULL"
                )
            )
        has_fk = any(
            list(fk.get("constrained_columns") or []) == ["team_id"]
            and fk.get("referred_table") == "teams"
            for fk in inspect(connection).get_foreign_keys(table)
        )
        if not has_fk:
            connection.execute(
                text(
                    f"ALTER TABLE {table} ADD FOREIGN KEY (team_id) "
                    "REFERENCES teams (id) ON DELETE SET NULL"
                )
            )
        connection.execute(
            text(f"CREATE INDEX IF NOT EXISTS ix_{table}_team_id ON {table} (team_id)")
        )


def _ensure_slot_kind_http(connection: Connection) -> None:
    """Extend the connection kind check constraint for HTTP connections."""
    _ensure_postgres_slot_kind(connection, "http_connection")


def _ensure_slot_kind_smtp(connection: Connection) -> None:
    """Extend the connection kind check constraint for SMTP connections."""
    _ensure_postgres_slot_kind(connection, "smtp_connection")


def _ensure_postgres_slot_kind(connection: Connection, kind: str) -> None:
    """Extend the connection kind check constraint on PostgreSQL.

    Older databases were created before the http/smtp kinds existed.
    PostgreSQL can drop and re-add the named constraint.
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

    Older databases predate the state check and the foreign keys. PostgreSQL
    adds them in place. The old run-level unique index
    ``uq_connection_slots_one_held_per_run`` is gone: node-level execution can
    hold several seats for one run, because two nodes of the run may use the
    same connection up to its own limit. ``attempt_id`` still keeps one attempt
    from holding two seats. A non-unique ``(run_id, state)`` index replaces the
    dropped one for the sweeper and the wait lookup.
    """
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

    # Node-level concurrency removes the run-level uniqueness: two nodes of
    # one run may hold a connection seat at the same time. ``attempt_id``
    # uniqueness still keeps one attempt from holding two seats, and the
    # per-connection limit is unchanged. Replaced by a non-unique lookup index.
    connection.execute(text("DROP INDEX IF EXISTS uq_connection_slots_one_held_per_run"))
    connection.execute(
        text(
            "CREATE INDEX IF NOT EXISTS ix_connection_slots_run_state "
            "ON connection_slots (run_id, state)"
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


def _ensure_connection_slot_multi_target(connection: Connection) -> None:
    """Allow several targets per attempt for custom operators.

    Older databases had a single-column unique constraint on ``attempt_id``.
    A custom operator can hold a data source and a host in the same node, so
    that uniqueness is replaced by ``(attempt_id, kind, id)``. A non-unique
    ``attempt_id`` index keeps the per-attempt sweep and wait lookup fast.
    """
    if _table_columns(connection, "connection_slots") is None:
        return
    inspector = inspect(connection)
    for constraint in inspector.get_unique_constraints("connection_slots"):
        if list(constraint.get("column_names") or []) != ["attempt_id"]:
            continue
        name = constraint.get("name")
        if name:
            connection.execute(
                text(f'ALTER TABLE connection_slots DROP CONSTRAINT "{name}"')
            )
    for index in inspector.get_indexes("connection_slots"):
        if not index.get("unique"):
            continue
        if list(index.get("column_names") or []) != ["attempt_id"]:
            continue
        name = index.get("name")
        if name:
            connection.execute(text(f'DROP INDEX IF EXISTS "{name}"'))
    connection.execute(
        text(
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_connection_slots_attempt_target "
            "ON connection_slots (attempt_id, connection_kind, connection_id)"
        )
    )
    connection.execute(
        text(
            "CREATE INDEX IF NOT EXISTS ix_connection_slots_attempt_id "
            "ON connection_slots (attempt_id)"
        )
    )


def _ensure_run_parent_trigger(connection: Connection) -> None:
    """Add trigger_task lineage columns, FK, and index to existing runs.

    Matches revision 0007 on fresh databases: ``parent_run_id`` is nullable
    with ON DELETE SET NULL, ``trigger_depth`` defaults to 0 for every
    existing row.
    """
    columns = _table_columns(connection, "runs")
    if columns is None:
        return
    if "parent_run_id" not in columns:
        connection.execute(text("ALTER TABLE runs ADD COLUMN parent_run_id INTEGER"))
    if "trigger_depth" not in columns:
        connection.execute(
            text(
                "ALTER TABLE runs ADD COLUMN trigger_depth INTEGER NOT NULL DEFAULT 0"
            )
        )
    has_fk = any(
        list(fk.get("constrained_columns") or []) == ["parent_run_id"]
        for fk in inspect(connection).get_foreign_keys("runs")
    )
    if not has_fk:
        connection.execute(
            text(
                "ALTER TABLE runs ADD CONSTRAINT fk_runs_parent_run_id "
                "FOREIGN KEY (parent_run_id) REFERENCES runs (id) ON DELETE SET NULL"
            )
        )
    connection.execute(
        text(
            "CREATE INDEX IF NOT EXISTS ix_runs_parent_run_id "
            "ON runs (parent_run_id)"
        )
    )


def _ensure_run_node_dep_trigger_rule(connection: Connection) -> None:
    """Add the snapshotted child rule on databases created before it."""
    columns = _table_columns(connection, "run_node_deps")
    if columns is None or "trigger_rule" in columns:
        return
    connection.execute(
        text(
            "ALTER TABLE run_node_deps ADD COLUMN trigger_rule VARCHAR(32) "
            "NOT NULL DEFAULT 'all_success'"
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


def _ensure_node_level_concurrency(connection: Connection) -> None:
    """Add the Phase 2 node-level concurrency schema on PostgreSQL.

    Every statement is additive and idempotent. ``create_all`` creates the two
    new tables on both a fresh database and an existing one, while this helper
    adds the missing columns and indexes to existing ``attempts`` and ``runs``
    tables (``create_all`` never alters an existing table).
    """
    attempts = _table_columns(connection, "attempts")
    if attempts is not None:
        additions = (
            ("lease_owner", "VARCHAR(255)"),
            ("lease_expires_at", "TIMESTAMPTZ"),
            ("heartbeat_at", "TIMESTAMPTZ"),
            ("retry_index", "INTEGER NOT NULL DEFAULT 0"),
            ("selected_edge", "VARCHAR(16)"),
            ("selected_nodes", "JSON"),
            ("failure_cause", "VARCHAR(64)"),
            ("cancel_requested_at", "TIMESTAMPTZ"),
        )
        for column, sql_type in additions:
            if column not in attempts:
                connection.execute(
                    text(f"ALTER TABLE attempts ADD COLUMN {column} {sql_type}")
                )
        connection.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_attempts_ready "
                "ON attempts (run_id, status, read_only)"
            )
        )
        connection.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_attempts_lease "
                "ON attempts (status, lease_expires_at)"
            )
        )
        connection.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_attempts_owner "
                "ON attempts (lease_owner, status)"
            )
        )

    runs = _table_columns(connection, "runs")
    if runs is not None:
        run_additions = (
            ("node_mode", "BOOLEAN NOT NULL DEFAULT FALSE"),
            ("node_max_parallel", "INTEGER"),
            ("last_progress_at", "TIMESTAMPTZ"),
        )
        for column, sql_type in run_additions:
            if column not in runs:
                connection.execute(text(f"ALTER TABLE runs ADD COLUMN {column} {sql_type}"))
        connection.execute(
            text("CREATE INDEX IF NOT EXISTS ix_runs_node_mode ON runs (status, node_mode)")
        )

    connection.execute(
        text(
            """
            CREATE TABLE IF NOT EXISTS runtime_counters (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                running_nodes INTEGER NOT NULL DEFAULT 0,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
            """
        )
    )
    _ensure_runtime_counter(connection)


def _table_columns(connection: Connection, table: str) -> set[str] | None:
    """Return the column names of ``table`` on any dialect, or None if absent."""
    try:
        return {column["name"] for column in inspect(connection).get_columns(table)}
    except NoSuchTableError:
        return None


def _datetime_type(connection: Connection) -> str:
    """The PostgreSQL type used for timestamps."""
    return "TIMESTAMP"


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


def _ensure_dag_enabled(connection: Connection) -> None:
    """Add the Task Master Enable/Disable switch on pre-0008 databases."""
    columns = _table_columns(connection, "dags")
    if columns is None:
        return
    if "is_enabled" not in columns:
        connection.execute(
            text("ALTER TABLE dags ADD COLUMN is_enabled BOOLEAN NOT NULL DEFAULT TRUE")
        )
    connection.execute(
        text("CREATE INDEX IF NOT EXISTS ix_dags_is_enabled ON dags (is_enabled)")
    )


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


def _ensure_run_scheduled_for(connection: Connection) -> None:
    """Add the fire timestamp the scheduler copied onto a scheduled run.

    Runs created before this column existed are backfilled from the schedule
    fire that produced them, so their queue delay can still be shown.
    """
    columns = _table_columns(connection, "runs")
    if columns is None:
        return
    if "scheduled_for" not in columns:
        connection.execute(
            text(f"ALTER TABLE runs ADD COLUMN scheduled_for {_datetime_type(connection)}")
        )
        if _table_columns(connection, "schedule_fires") is not None:
            connection.execute(
                text(
                    "UPDATE runs AS r SET scheduled_for = f.scheduled_for "
                    "FROM schedule_fires AS f "
                    "WHERE f.run_id = r.id AND r.scheduled_for IS NULL"
                )
            )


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
    """Allow deleting pinned run_input_files rows in this transaction only.

    The delete trigger raises unless ``tor.run_history_purge`` is ``on``. The
    setting is transaction-local (``set_config(..., true)``) so it clears on
    commit or rollback and never leaks to another statement.
    """
    session.execute(
        text("SELECT set_config(:setting, 'on', true)"),
        {"setting": RUN_HISTORY_PURGE_SETTING},
    )
