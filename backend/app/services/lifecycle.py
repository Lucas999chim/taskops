"""Run / Attempt status transitions.

Writable Attempt rows are updated in the same transaction as Run.status.
Attempts that Clear marked read-only keep their historical status. Success and
failure are only reachable from running. Cancel is also allowed from queued so
a single_run occupancy can be released before a worker claims the run.
Reopening a terminal run is not a transition; that is ``app.services.clear``.
"""

from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.errors import InvalidTransition, RunNotFound
from app.models.attempt import Attempt
from app.models.run import Run, RunStatus

# queued → running → success | failed | cancelled
# queued → cancelled releases a single_run hold that has not started.
ALLOWED_TRANSITIONS: dict[RunStatus, frozenset[RunStatus]] = {
    RunStatus.QUEUED: frozenset({RunStatus.RUNNING, RunStatus.CANCELLED}),
    RunStatus.RUNNING: frozenset(
        {RunStatus.SUCCESS, RunStatus.FAILED, RunStatus.CANCELLED}
    ),
    RunStatus.SUCCESS: frozenset(),
    RunStatus.FAILED: frozenset(),
    RunStatus.CANCELLED: frozenset(),
}

ACTIVE_STATUSES: frozenset[RunStatus] = frozenset(
    {RunStatus.QUEUED, RunStatus.RUNNING}
)
TERMINAL_STATUSES: frozenset[RunStatus] = frozenset(
    {RunStatus.SUCCESS, RunStatus.FAILED, RunStatus.CANCELLED}
)


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def status_value(status: RunStatus | str) -> str:
    if isinstance(status, RunStatus):
        return status.value
    return str(status)


def as_status(status: RunStatus | str) -> RunStatus:
    if isinstance(status, RunStatus):
        return status
    return RunStatus(status)


def transition_run(session: Session, run: Run, target: RunStatus) -> Run:
    """Move ``run`` and every attempt on it to ``target``.

    The run update is conditional on the status we just read, so a worker claim
    and a cancel cannot both win.
    """
    current = as_status(run.status)
    if target not in ALLOWED_TRANSITIONS[current]:
        raise InvalidTransition(current, target)
    values: dict[str, object] = {"status": target}
    now = utcnow()
    if target is RunStatus.RUNNING:
        values["started_at"] = now
    if target in TERMINAL_STATUSES:
        values["finished_at"] = now
    result = session.execute(
        update(Run).where(Run.id == run.id, Run.status == current).values(**values)
    )
    if result.rowcount != 1:
        raise InvalidTransition(current, target, lost_update=True)
    attempt_result = session.execute(
        update(Attempt)
        .where(Attempt.run_id == run.id, Attempt.read_only.is_(False))
        .values(status=target)
    )
    if attempt_result.rowcount < 1:
        raise InvalidTransition(current, target)
    session.flush()
    # Bulk UPDATE does not refresh objects already in the identity map.
    session.expire_all()
    fresh = session.get(Run, run.id)
    if fresh is None:
        raise RunNotFound(run.id)
    return fresh


def load_attempts(session: Session, run_id: int) -> list[Attempt]:
    return list(
        session.scalars(
            select(Attempt).where(Attempt.run_id == run_id).order_by(Attempt.id.asc())
        ).all()
    )


def attempts_match_run(session: Session, run: Run) -> bool:
    """Writable attempts share the run status. Read-only history does not."""
    attempts = list(
        session.scalars(
            select(Attempt)
            .where(Attempt.run_id == run.id, Attempt.read_only.is_(False))
            .order_by(Attempt.id.asc())
        ).all()
    )
    if not attempts:
        return False
    expected = as_status(run.status)
    return all(as_status(attempt.status) is expected for attempt in attempts)
