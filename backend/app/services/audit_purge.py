"""Admin-only audit cleanup.

Business writes stay append-only. ORM events and the PostgreSQL triggers still
reject UPDATE and DELETE. This module sets ``audit_purge_guard.flag`` for the
current transaction so the delete trigger allows that statement, then clears
the flag before the transaction ends.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import delete, select, text
from sqlalchemy.orm import Session

from app.models.audit import Audit
from app.services.run_range import naive_utc

_GUARD_ON = "UPDATE audit_purge_guard SET flag = 1 WHERE id = 1"
_GUARD_OFF = "UPDATE audit_purge_guard SET flag = 0 WHERE id = 1"
# One DELETE keeps its row locks and trigger work bounded. A cutoff purge on a
# busy table can otherwise hold a lock for a long time.
PURGE_BATCH_SIZE = 1000


def delete_audit_rows(
    session: Session,
    *,
    audit_id: int | None = None,
    before: datetime | None = None,
    batch_size: int | None = None,
) -> int:
    """Delete one row, or every row strictly older than ``before``.

    A cutoff purge deletes in batches so a large audit table does not hold one
    long transaction. The trigger guard stays on for the whole purge.
    """
    if audit_id is None and before is None:
        raise ValueError("audit purge needs an id or a cutoff")
    if batch_size is None:
        batch_size = PURGE_BATCH_SIZE
    if batch_size < 1:
        raise ValueError("batch_size must be positive")
    # Convert before opening the trigger-guard transaction: an out-of-range
    # offset raises RangeError here without touching the database.
    cutoff = naive_utc(before) if before is not None else None
    session.execute(text(_GUARD_ON))
    total = 0
    try:
        if audit_id is not None:
            result = session.execute(delete(Audit).where(Audit.id == audit_id))
            count = result.rowcount
            return count if count is not None and count > 0 else 0
        assert cutoff is not None
        while True:
            ids = session.scalars(
                select(Audit.id)
                .where(Audit.created_at < cutoff)
                .order_by(Audit.id.asc())
                .limit(batch_size)
            ).all()
            if not ids:
                break
            result = session.execute(delete(Audit).where(Audit.id.in_(ids)))
            removed = result.rowcount if result.rowcount is not None else 0
            total += max(0, removed)
            session.flush()
        return total
    finally:
        session.execute(text(_GUARD_OFF))

