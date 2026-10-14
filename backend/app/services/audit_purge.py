"""Admin-only audit cleanup.

Business writes stay append-only. ORM events and the SQLite triggers still
reject UPDATE and DELETE. This module drops only the delete trigger for the
current transaction, deletes the chosen rows, and creates the trigger again
before the transaction ends.
"""

from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import delete, text
from sqlalchemy.orm import Session

from app.models.audit import Audit

_DROP_DELETE_TRIGGER = "DROP TRIGGER IF EXISTS audits_no_delete"

_CREATE_DELETE_TRIGGER = """
CREATE TRIGGER IF NOT EXISTS audits_no_delete
BEFORE DELETE ON audits
BEGIN
    SELECT RAISE(ABORT, 'audit is append-only');
END
"""


def delete_audit_rows(
    session: Session,
    *,
    audit_id: int | None = None,
    before: datetime | None = None,
) -> int:
    """Delete one row, or every row strictly older than ``before``."""
    if audit_id is None and before is None:
        raise ValueError("audit purge needs an id or a cutoff")
    connection = session.connection()
    connection.execute(text(_DROP_DELETE_TRIGGER))
    try:
        statement = delete(Audit)
        if audit_id is not None:
            statement = statement.where(Audit.id == audit_id)
        if before is not None:
            statement = statement.where(Audit.created_at < _naive_utc(before))
        result = session.execute(statement)
        return int(result.rowcount or 0)
    finally:
        connection.execute(text(_CREATE_DELETE_TRIGGER))


def _naive_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)
