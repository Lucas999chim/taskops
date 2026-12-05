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
        session.rollback()…e-level execution can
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
    i…before worker recovery.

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
    "DROP TRIGGER IF EXISTS attempts_…