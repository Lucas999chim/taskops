"""Run / Attempt status transitions.

``transition_run`` moves the run and every writable attempt that is still on
the run's previous status. Attempts that operator execution already moved, and
attempts Clear marked read-only, keep their status. ``set_attempt_status``
moves a single writable attempt and does not change the run. Success and
failure are only reachable from running. Cancel is allowed only from queued or
running and lands on cancelled in that same transition. Cancel from queued
releases a concurrency slot before a worker claims the run.
Reopening a terminal run is not a transition; that is ``app.services.clear``.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.errors import InvalidTransition, RunNotFound
from app.models.attempt import (
    TERMINAL_ATTEMPT_STATUSES,
    Attempt,
    AttemptReadOnlyError,
    AttemptStatus,
)
from app.models.run import Run, RunStatus
from app.services.logs import bounded_error_summary

logger = logging.getLogger("task_orchestrator.lifecycle")

# queued → running → success | failed | cancelled
# queued → cancelled releases a concurrency slot that has not started.
ALLOWED_TRANSITIONS: dict[RunStatus, frozenset[RunStatus]] = {
    RunStatus.QUEUED: frozenset({RunStatus.RUNNING, RunStatus.CANCELLED}),
    RunStatus.RUNNING: frozenset(
        {RunStatus.SUCCESS, RunStatus.FAILED, RunStatus.CANCELLED}
    ),
    RunStatus.SUCCESS: frozenset(),
    RunStatus.FAILED: frozenset(),
    RunStatus.CANCELLED: frozenset(),
}

# Attempts add one non-terminal state, rescheduled, and skipped, neither of
# which appears on a run.
ALLOWED_ATTEMPT_TRANSITIONS: dict[AttemptStatus, frozenset[AttemptStatus]] = {
    AttemptStatus.QUEUED: frozenset(
        {AttemptStatus.RUNNING, AttemptStatus.CANCELLED, AttemptStatus.SKIPPED}
    ),
    AttemptStatus.RUNNING: frozenset(
        {
            AttemptStatus.SUCCESS,
            AttemptStatus.FAILED,
            AttemptStatus.CANCELLED,
            AttemptStatus.RESCHEDULED,
            AttemptStatus.SKIPPED,
        }
    ),
    # A wake puts the attempt back in the ready queue. Terminal moves are kept
    # for cancel and run-level finalization races.
    AttemptStatus.RESCHEDULED: frozenset(
        {
            AttemptStatus.QUEUED,
            AttemptStatus.SUCCESS,
            AttemptStatus.FAILED,
            AttemptStatus.CANCELLED,
            AttemptStatus.SKIPPED,
        }
    ),
    AttemptStatus.SUCCESS: frozenset(),
    AttemptStatus.FAILED: frozenset(),
    AttemptStatus.CANCELLED: frozenset(),
    AttemptStatus.SKIPPED: frozenset(),
}

ACTIVE_STATUSES: frozenset[RunStatus] = frozenset(
    {RunStatus.QUEUED, RunStatus.RUNNING}
)
TERMINAL_STATUSES: frozenset[RunStatus] = frozenset(
    {RunStatus.SUCCESS, RunStatus.FAILED, RunStatus.CANCELLED}
)


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def status_value(status: RunStatus | AttemptStatus | str) -> str:
    value = getattr(status, "value", None)
    if isinstance(value, str):
        return value
    return str(status)


def as_status(status: RunStatus | str) -> RunStatus:
    if isinstance(status, RunStatus):
        return status
    return RunStatus(status)


def as_attempt_status(status: AttemptStatus | RunStatus | str) -> AttemptStatus:
    """Convert a stored or in-memory attempt status, including skipped."""
    if isinstance(status, AttemptStatus):
        return status
    if isinstance(status, RunStatus):
        return AttemptStatus(status.value)
    return AttemptStatus(status)


_TERMINAL_ATTEMPT_STATUSES = TERMINAL_ATTEMPT_STATUSES


def attempt_transition_values(
    target: RunStatus | AttemptStatus, now: datetime | None = None
) -> dict[str, object]:
    """Timing columns that every attempt transition writes.

    A start timestamp is written once and never overwritten by a reschedule
    wake; a terminal target stamps the finish. ``error_summary`` is written by
    the caller that knows the failure message; ``transition_run`` supplies the
    bounded engine cause and ``set_attempt_status`` accepts an optional one.
    """
    wanted = as_attempt_status(target)
    values: dict[str, object] = {"status": wanted}
    moment = utcnow() if now is None else now
    if wanted is AttemptStatus.RUNNING:
        values["started_at"] = func.coalesce(Attempt.started_at, moment)
    elif wanted in _TERMINAL_ATTEMPT_STATUSES:
        values["finished_at"] = moment
        values["reschedule_at"] = None
    return values


def transition_run(
    session: Session,
    run: Run,
    target: RunStatus,
    *,
    error_summary: str | None = None,
) -> Run:
    """Move ``run`` and writable attempts that are still on its current status.

    Attempts that execution already moved keep their status. From running, a
    terminal target also takes writable attempts that are still queued or
    rescheduled. The run update is conditional on the status we just read, so a
    worker claim and a cancel cannot both win.

    A failed or cancelled target writes one bounded ``error_summary`` to the
    attempts it moves. ``error_summary`` is the engine cause (for example
    ``stale_heartbeat``); when omitted, the target value is the floor. An
    attempt that already carries a more specific operator message keeps it.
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
    # Attempts already moved off ``current`` during operator execution keep
    # that status. Queued and rescheduled nodes that have not started still
    # follow a terminal run, including cancel.
    attempt_statuses = [AttemptStatus(current.value)]
    if current is RunStatus.RUNNING and target in TERMINAL_STATUSES:
        attempt_statuses.extend(
            (AttemptStatus.QUEUED, AttemptStatus.RESCHEDULED)
        )
    attempt_values = attempt_transition_values(target, now)
    if target is RunStatus.CANCELLED:
        # A cancelled wait never wakes: drop its parked metadata with the wake
        # time so the API cannot keep showing a stale wait summary.
        attempt_values["sensor_state"] = None
    if target in {RunStatus.FAILED, RunStatus.CANCELLED}:
        # A log tail was already persisted by the caller that knew the
        # failure. Do not replace that more specific message.
        attempt_values["error_summary"] = func.coalesce(
            Attempt.error_summary,
            bounded_error_summary(error_summary or target.value),
        )
    session.execute(
        update(Attempt)
        .where(
            Attempt.run_id == run.id,
            Attempt.read_only.is_(False),
            Attempt.status.in_(tuple(attempt_statuses)),
        )
        .values(**attempt_values)
    )
    writable = session.scalar(
        select(func.count())
        .select_from(Attempt)
        .where(Attempt.run_id == run.id, Attempt.read_only.is_(False))
    )
    if not writable:
        raise InvalidTransition(current, target)
    session.flush()
    # Bulk UPDATE does not refresh objects already in the identity map.
    session.expire_all()
    fresh = session.get(Run, run.id)
    if fresh is None:
        raise RunNotFound(run.id)
    return fresh


def notify_failed_run(run_id: int, *, fallback_error: str | None = None) -> None:
    """Best-effort failure-alert hook called after the failed commit.

    It opens its own transaction/session inside the alert service. Any failure
    is swallowed here so a broken SMTP server, webhook, or audit write can
    never escape into the worker loop or alter the already-committed run.
    """
    try:
        from app.services.failure_alerts import dispatch_run_failure_alerts

        dispatch_run_failure_alerts(run_id, fallback_error=fallback_error)
    except Exception:
        logger.exception("failure alert dispatch failed for run %s", run_id)


def set_attempt_status(
    session: Session,
    attempt: Attempt,
    target: RunStatus | AttemptStatus,
    *,
    error_summary: str | None = None,
) -> Attempt:
    """Move one writable attempt. The run status is unchanged.

    Run calls pass ``RunStatus``; reschedule wakes and operator outcomes may
    pass ``AttemptStatus``. Operator execution uses this so a node can reach
    success, failed, or rescheduled while the run is still running.

    ``error_summary`` is written only when the caller supplies it and the
    target is failed or cancelled; an existing value is never replaced. Most
    callers persist the more specific operator log tail themselves.
    """
    if attempt.read_only:
        raise AttemptReadOnlyError("attempt is read-only")
    current = as_attempt_status(attempt.status)
    wanted = as_attempt_status(target)
    if wanted not in ALLOWED_ATTEMPT_TRANSITIONS[current]:
        raise InvalidTransition(current, wanted)
    values = attempt_transition_values(wanted)
    if error_summary and wanted in {
        AttemptStatus.FAILED,
        AttemptStatus.CANCELLED,
    }:
        values["error_summary"] = func.coalesce(
            Attempt.error_summary,
            bounded_error_summary(error_summary),
        )
    result = session.execute(
        update(Attempt)
        .where(
            Attempt.id == attempt.id,
            Attempt.read_only.is_(False),
            Attempt.status == current,
        )
        .values(**values)
    )
    if result.rowcount != 1:
        raise InvalidTransition(current, target, lost_update=True)
    session.flush()
    session.expire(attempt)
    fresh = session.get(Attempt, attempt.id)
    if fresh is None:
        raise InvalidTransition(current, target, lost_update=True)
    return fresh


def active_formal_runs(session: Session, dag_id: int) -> list[Run]:
    """Queued or running formal runs, oldest first.

    Debug, try-run, and dry-run rows do not count toward concurrency.
    """
    return list(
        session.scalars(
            select(Run)
            .where(
                Run.dag_id == dag_id,
                Run.listed_as("formal"),
                Run.status.in_(tuple(ACTIVE_STATUSES)),
            )
            .order_by(Run.id.asc())
        ).all()
    )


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
    expected = status_value(run.status)
    return all(status_value(attempt.status) == expected for attempt in attempts)
