"""Lease watching and refreshes for claimed executable attempts."""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy import select, update

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.run import Run, RunStatus
from app.services.lifecycle import as_status

from ._lookup import facade

logger = logging.getLogger("task_orchestrator.worker")


def _watch_attempt(run_id: int, attempt_id: int, identity: str) -> str | None:
    """Return ``"healthy"``, ``"cancel"``, or ``None`` for a lost lease.

    ``"healthy"`` means this identity still owns an unexpired lease and the run
    is running. ``"cancel"`` means the run is no longer running or the attempt
    has ``cancel_requested_at``. ``None`` means the attempt row is missing, the
    lease belongs to someone else, or the lease expired; the caller must stop
    the child without writing a terminal status.
    """
    now = facade("_aware_now")()
    with get_session_factory()() as session:
        row = session.execute(
            select(
                Attempt.cancel_requested_at,
                Attempt.lease_owner,
                Attempt.lease_expires_at,
                Run.status,
            )
            .join(Run, Run.id == Attempt.run_id)
            .where(Attempt.id == attempt_id, Attempt.run_id == run_id)
        ).first()
    if row is None:
        return None
    cancel_at, owner, expires, run_status = row
    if as_status(run_status) is not RunStatus.RUNNING or cancel_at is not None:
        return "cancel"
    if owner != identity:
        return None
    expiry = expires if expires is not None and expires.tzinfo else facade("_aware")(expires)
    if expiry is None or expiry <= now:
        return None
    return "healthy"


def _run_status(run_id: int) -> RunStatus | None:
    with get_session_factory()() as session:
        status = session.scalar(select(Run.status).where(Run.id == run_id))
    return as_status(status) if status is not None else None


def _aware(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def _refresh_lease(attempt_id: int, identity: str) -> None:
    now = facade("_aware_now")()
    ttl = get_settings().node_lease_ttl_seconds
    with get_session_factory()() as session:
        try:
            session.execute(
                update(Attempt)
                .where(
                    Attempt.id == attempt_id,
                    Attempt.status == AttemptStatus.RUNNING,
                    Attempt.read_only.is_(False),
                    Attempt.lease_owner == identity,
                )
                .values(
                    heartbeat_at=now,
                    lease_expires_at=now + timedelta(seconds=ttl),
                )
            )
            session.commit()
        except Exception:
            session.rollback()
            logger.exception("node lease refresh failed for attempt %s", attempt_id)
