"""Purge login sessions that have been invalid past a grace period.

A session is invalid when it is revoked, when its absolute expiry has passed,
when it has been idle past the timeout, or when it predates the lifetime
columns (NULL). A valid session is never deleted.

Deletes go in batches of about 500 so one sweep cannot hold the SQLite write
lock for the whole table. The API sweeps once at startup and then at most once
every 24 hours per process, triggered by a login; ``SESSION_PURGE_GRACE_DAYS``
defaults to 7 and 0 deletes as soon as a session is invalid.

Grace is measured from the moment the session became invalid: the latest of
``expires_at`` (once reached) and ``revoked_at``, ``last_used_at`` plus the idle
timeout for an idle session, or ``created_at`` for a row that predates the
lifetime columns. A second sweep with the same cutoff finds nothing left.

Within each batch the candidate ids are re-read inside the delete transaction
before the DELETE, so a session that becomes active after the scan (for
example a login refreshing ``last_used_at``) is never deleted.
"""

from __future__ import annotations

import threading
from datetime import datetime, timedelta

from sqlalchemy import delete, or_, select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import immediate_transaction
from app.models.auth_session import AuthSession
from app.services.lifecycle import utcnow

# Rows deleted per batch, so one transaction stays short.
BATCH_ROWS = 500
# The runtime sweep runs at most this often after the startup sweep.
SWEEP_INTERVAL = timedelta(hours=24)

_sweep_lock = threading.Lock()
_last_sweep_at: datetime | None = None


def purge_expired_sessions(*, now: datetime | None = None) -> int:
    """Delete invalid sessions past the grace period and return the count."""
    settings = get_settings()
    moment = utcnow() if now is None else now
    grace = timedelta(days=settings.session_purge_grace_days)
    idle = timedelta(minutes=settings.session_idle_timeout_minutes)
    deleted = 0
    last_id = 0
    while True:
        with immediate_transaction() as tx:
            rows = tx.session.execute(
                select(
                    AuthSession.id,
                    AuthSession.created_at,
                    AuthSession.expires_at,
                    AuthSession.last_used_at,
                    AuthSession.revoked_at,
                )
                .where(
                    AuthSession.id > last_id,
                    or_(
                        AuthSession.revoked_at.is_not(None),
                        AuthSession.expires_at.is_(None),
                        AuthSession.last_used_at.is_(None),
                        AuthSession.expires_at <= moment,
                        AuthSession.last_used_at < moment - idle,
                    ),
                )
                .order_by(AuthSession.id.asc())
                .limit(BATCH_ROWS)
            ).all()
            if not rows:
                tx.commit()
                return deleted
            candidates = [
                row.id for row in rows if _due_for_purge(row, moment, grace, idle)
            ]
            ids = _select_still_due(tx.session, candidates, moment, grace, idle)
            if ids:
                tx.session.execute(delete(AuthSession).where(AuthSession.id.in_(ids)))
                deleted += len(ids)
            tx.commit()
        last_id = rows[-1].id


def _select_still_due(
    session: Session,
    candidate_ids: list[int],
    now: datetime,
    grace: timedelta,
    idle: timedelta,
) -> list[int]:
    """Re-read the candidates inside the delete transaction.

    A request can touch a session after the scan (a login refreshes
    ``last_used_at``, or a row is revoked or updated). Re-reading by id in the
    same transaction means a row that became active is never deleted, even if
    the scanner had already selected it.
    """
    if not candidate_ids:
        return []
    rows = session.execute(
        select(
            AuthSession.id,
            AuthSession.created_at,
            AuthSession.expires_at,
            AuthSession.last_used_at,
            AuthSession.revoked_at,
        ).where(AuthSession.id.in_(candidate_ids))
    ).all()
    return [row.id for row in rows if _due_for_purge(row, now, grace, idle)]


def maybe_purge_expired_sessions(*, now: datetime | None = None) -> int:
    """Run at most one sweep per 24 hours; the caller runs it at startup too."""
    global _last_sweep_at
    moment = utcnow() if now is None else now
    with _sweep_lock:
        if _last_sweep_at is not None and moment - _last_sweep_at < SWEEP_INTERVAL:
            return 0
        _last_sweep_at = moment
        return purge_expired_sessions(now=moment)


def reset_purge_throttle() -> None:
    """Clear the in-process throttle. Tests use it between controlled clocks."""
    global _last_sweep_at
    with _sweep_lock:
        _last_sweep_at = None


def _due_for_purge(
    row: object,
    now: datetime,
    grace: timedelta,
    idle: timedelta,
) -> bool:
    """True when the row is invalid and has been so for at least ``grace``."""
    invalid_since: list[datetime] = []
    expires_at = getattr(row, "expires_at")
    last_used_at = getattr(row, "last_used_at")
    revoked_at = getattr(row, "revoked_at")

    if expires_at is None or last_used_at is None:
        # A row from before the lifetime columns has no usable expiry data.
        invalid_since.append(getattr(row, "created_at"))
    else:
        if expires_at <= now:
            invalid_since.append(expires_at)
        idle_deadline = last_used_at + idle
        if idle_deadline < now:
            invalid_since.append(idle_deadline)
    if revoked_at is not None:
        invalid_since.append(revoked_at)

    if not invalid_since:
        return False
    return max(invalid_since) + grace <= now
