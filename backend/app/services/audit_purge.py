"""Admin-only audit cleanup.

Business writes stay append-only. ORM events and the PostgreSQL triggers still
reject UPDATE and DELETE. This module sets ``audit_purge_guard.flag`` for the
current transaction so the delete trigger allows that statement, then clears
the flag before the transaction ends.
"""

from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import delete, text
from sqlalchemy.orm import Session

from app.models.audit import Audit

_GUARD_ON = "UPDATE audit_purge_guard SET flag = 1 WHERE id = 1"
_GUARD_OFF = "UPDATE audit_purge_guard SET flag = 0 WHERE id = 1"


def delete_audit_rows(
    session: Session,
    *,
    audit_id: int | None = None,
    before: datetime | None = None,
) -> int:
    """Delete one row, or every row strictly older than ``before``."""
    if audit_id is None and before is None:
        raise ValueError("audit purge needs an id or a cutoff")
    session.execute(text(_GUARD_ON))
    try:
        statement = delete(Audit)
        if audit_id is not None:
            statement = statement.where(Audit.id == audit_id)
        if before is not None:
            statement = statement.where(Audit.created_at < _naive_utc(before))
        result = session.execute(statement)
        count = result.rowcount
        return count if count is not None and count > 0 else 0
    finally:
        session.execute(text(_GUARD_OFF))


def _naive_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)
