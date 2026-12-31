"""Executable-node claiming and the global runtime counter."""

from __future__ import annotations

from datetime import timedelta

from sqlalchemy import func, select, text, update
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_session_factory, immediate_transaction
from app.models.attempt import Attempt, AttemptStatus
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.models.runtime_counter import RUNTIME_COUNTER_ID, RuntimeCounter
from app.services.graph import (
    is_inline_operator,
    node_map,
    reachable_node_ids,
    skip_reason,
)
from app.services.heartbeat import current_worker_id
from app.services.lifecycle import as_attempt_status, as_status
from app.services.logs import append_log, attempt_log_file
from app.services.node_runs import ready_attempt_ids

from ._lookup import facade
from .common import _ACTIVE_ATTEMPTS, _ACTIVE_LOCK


def claim_next_ready_executable_node(worker_id: str | None = None) -> int | None:
    """Claim one ready executable attempt, or return ``None``.

    Lock order is run row (``FOR UPDATE SKIP LOCKED``) → attempt row
    (``SKIP LOCKED``) → the atomic counter update. The per-run count is taken
    under the run lock, so two workers cannot exceed ``node_max_parallel`` for
    the same run. The global increment only succeeds below
    ``NODE_MAX_PARALLEL_GLOBAL``; a rolled-back claim also rolls the increment
    back, so a failed claim never leaks capacity.
    """
    identity = current_worker_id() if worker_id is None else worker_id
    candidate = facade("_next_ready_executable")()
    if candidate is None:
        return None
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        row = session.execute(
            select(Attempt.run_id).where(Attempt.id == candidate)
        ).first()
        if row is None:
            tx.commit()
            return None
        run = session.scalar(
            select(Run)
            .where(Run.id == row[0])
            .with_for_update(skip_locked=True)
        )
        if run is None or as_status(run.status) is not RunStatus.RUNNING or not run.node_mode:
            tx.commit()
            return None
        running = facade("_running_executable_count")(session, run.id)
        if running >= facade("_run_cap")(run):
            tx.commit()
            return None
        # Re-check readiness after both locks so a branch decision or a failed
        # parent between the candidate query and the lock cannot start work.
        ready = set(ready_attempt_ids(session, run_id=run.id))
        if candidate not in ready:
            tx.commit()
            return None
        attempt = session.scalar(
            select(Attempt)
            .where(Attempt.id == candidate)
            .with_for_update(skip_locked=True)
        )
        if (
            attempt is None
            or attempt.read_only
            or attempt.node_id is None
            or as_attempt_status(attempt.status) is not AttemptStatus.QUEUED
        ):
            tx.commit()
            return None
        if not facade("_is_executable_node")(session, run, attempt.node_id):
            tx.commit()
            return None
        version = session.get(DagVersion, run.dag_version_id)
        if version is None:
            tx.commit()
            return None
        decisions = facade("_decisions")(session, run.id, version.definition)
        reachable = reachable_node_ids(version.definition, decisions)
        if reachable is not None and attempt.node_id not in reachable:
            # A branch decision can land while this claim waits on the run
            # lock. Skip the excluded child instead of starting it.
            result = session.execute(
                update(Attempt)
                .where(
                    Attempt.id == attempt.id,
                    Attempt.read_only.is_(False),
                    Attempt.status == RunStatus.QUEUED,
                )
                .values(
                    status=AttemptStatus.SKIPPED,
                    finished_at=func.now(),
                    error_summary=None,
                )
            )
            if result.rowcount == 1:
                append_log(
                    attempt_log_file(run.dag_id, run.id, attempt.id),
                    f"skipped: {skip_reason(version.definition, decisions, attempt.node_id)}",
                    level="INFO",
                )
            tx.commit()
            return None
        if not facade("_take_global_slot")(session):
            tx.commit()
            return None
        now = facade("_aware_now")()
        ttl = get_settings().node_lease_ttl_seconds
        result = session.execute(
            update(Attempt)
            .where(
                Attempt.id == attempt.id,
                Attempt.read_only.is_(False),
                Attempt.status == RunStatus.QUEUED,
            )
            .values(
                status=AttemptStatus.RUNNING,
                # A wake never restarts the deadline or the wall-clock start.
                first_started_at=func.coalesce(Attempt.first_started_at, now),
                started_at=func.coalesce(Attempt.started_at, now),
                lease_owner=identity,
                lease_expires_at=now + timedelta(seconds=ttl),
                heartbeat_at=now,
                failure_cause=None,
                error_summary=None,
                cancel_requested_at=None,
            )
        )
        if result.rowcount != 1:
            tx.rollback()
            return None
        session.execute(
            update(Run).where(Run.id == run.id).values(last_progress_at=now)
        )
        tx.commit()
        return candidate


def _next_ready_executable() -> int | None:
    with get_session_factory()() as session:
        for attempt_id, _operator, inline in facade("_ready_with_operator")(session):
            if not inline:
                return attempt_id
    return None


def _is_executable_node(session: Session, run: Run, node_id: str) -> bool:
    version = session.get(DagVersion, run.dag_version_id)
    if version is None:
        return False
    node = node_map(version.definition).get(node_id) or {}
    return not is_inline_operator(node.get("operator"), node.get("config"))


def _run_cap(run: Run) -> int:
    """The run's snapshot cap, clamped to the process-wide global cap."""
    settings = get_settings()
    snapshot = int(run.node_max_parallel or settings.node_max_parallel_per_run)
    return max(1, min(snapshot, settings.node_max_parallel_global))


def _ensure_counter_row(session: Session) -> None:
    session.execute(
        text(
            "INSERT INTO runtime_counters (id, running_nodes) VALUES "
            "(:id, 0) ON CONFLICT (id) DO NOTHING"
        ),
        {"id": RUNTIME_COUNTER_ID},
    )


def _take_global_slot(session: Session) -> bool:
    """Atomically reserve one global executable slot, or return False."""
    facade("_ensure_counter_row")(session)
    row = session.execute(
        update(RuntimeCounter)
        .where(
            RuntimeCounter.id == RUNTIME_COUNTER_ID,
            RuntimeCounter.running_nodes < get_settings().node_max_parallel_global,
        )
        .values(
            running_nodes=RuntimeCounter.running_nodes + 1,
            updated_at=facade("_aware_now")(),
        )
        .returning(RuntimeCounter.running_nodes)
    ).first()
    return row is not None


def _release_global_slot(session: Session) -> None:
    """Release one global slot; never let the counter go negative."""
    session.execute(
        update(RuntimeCounter)
        .where(RuntimeCounter.id == RUNTIME_COUNTER_ID)
        .values(
            running_nodes=func.greatest(RuntimeCounter.running_nodes - 1, 0),
            updated_at=facade("_aware_now")(),
        )
    )


def reconcile_runtime_counter() -> int:
    """Reconcile the global counter with the real running executable count.

    The attempts table is the source of truth. Locking the counter row before
    counting keeps a concurrent claim's increment from being lost.
    """
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        facade("_ensure_counter_row")(session)
        session.execute(
            select(RuntimeCounter)
            .where(RuntimeCounter.id == RUNTIME_COUNTER_ID)
            .with_for_update()
        ).first()
        actual = int(
            session.scalar(
                select(func.count())
                .select_from(Attempt)
                .join(Run, Run.id == Attempt.run_id)
                .where(
                    Run.node_mode.is_(True),
                    Attempt.node_id.is_not(None),
                    Attempt.read_only.is_(False),
                    Attempt.status == RunStatus.RUNNING,
                    Attempt.lease_owner.is_not(None),
                )
            )
            or 0
        )
        session.execute(
            update(RuntimeCounter)
            .where(RuntimeCounter.id == RUNTIME_COUNTER_ID)
            .values(running_nodes=actual, updated_at=facade("_aware_now")())
        )
        tx.commit()
    return actual


def _running_executable_count(session: Session, run_id: int) -> int:
    return int(
        session.scalar(
            select(func.count())
            .select_from(Attempt)
            .where(
                Attempt.run_id == run_id,
                Attempt.node_id.is_not(None),
                Attempt.read_only.is_(False),
                Attempt.status == RunStatus.RUNNING,
            )
        )
        or 0
    )


def runnable_node_work_pending() -> bool:
    """Whether a queued node run or ready executable attempt still waits.

    The blocking ``node_tick`` drain uses this before declaring the lane empty,
    so transient ``SKIP LOCKED`` misses on two consecutive fills cannot abandon
    runnable attempts. Unlike :func:`node_mode_work_pending`, it ignores runs
    whose nodes are merely parked on a reschedule timer, so a long Wait does
    not keep the blocking drain spinning.
    """
    with get_session_factory()() as session:
        queued_run = session.scalar(
            select(Run.id)
            .where(
                Run.node_mode.is_(True),
                Run.status == RunStatus.QUEUED,
            )
            .limit(1)
        )
    if queued_run is not None:
        return True
    return facade("_next_ready_executable")() is not None


def node_mode_work_pending() -> bool:
    """Whether the database still holds node-mode work to drain.

    The feature flag only decides whether a *new* formal run snapshots
    ``node_mode=1``. Existing node-mode runs and their running attempts must
    keep being serviced after the flag is turned back to 0 (ADR §9.1).
    """
    with get_session_factory()() as session:
        pending_run = session.scalar(
            select(func.count())
            .select_from(Run)
            .where(
                Run.node_mode.is_(True),
                Run.status.in_((RunStatus.QUEUED, RunStatus.RUNNING)),
            )
        )
        if pending_run:
            return True
        running_claim = session.scalar(
            select(func.count())
            .select_from(Attempt)
            .join(Run, Run.id == Attempt.run_id)
            .where(
                Run.node_mode.is_(True),
                Attempt.status == RunStatus.RUNNING,
                Attempt.read_only.is_(False),
                Attempt.lease_owner.is_not(None),
            )
        )
        return bool(running_claim)


def _next_owned_running(
    exclude: set[int],
    worker_id: str | None = None,
) -> int | None:
    """An executable attempt this identity owns but is not monitoring.

    This is the flag-flip/restart recovery path: the lease owner is this exact
    worker identity, so re-adopting it is safe. A lease owned by another worker
    or an old pid is never adopted; the stale sweep owns that case.
    """
    identity = current_worker_id() if worker_id is None else worker_id
    now = facade("_aware_now")()
    with get_session_factory()() as session:
        ids = list(
            session.scalars(
                select(Attempt.id)
                .join(Run, Run.id == Attempt.run_id)
                .where(
                    Run.node_mode.is_(True),
                    Run.status == RunStatus.RUNNING,
                    Attempt.status == RunStatus.RUNNING,
                    Attempt.read_only.is_(False),
                    Attempt.node_id.is_not(None),
                    Attempt.lease_owner == identity,
                    Attempt.lease_expires_at.is_not(None),
                    Attempt.lease_expires_at > now,
                )
                .order_by(Attempt.id.asc())
            ).all()
        )
    with _ACTIVE_LOCK:
        active = set(_ACTIVE_ATTEMPTS)
    for attempt_id in ids:
        if attempt_id not in exclude and attempt_id not in active:
            return int(attempt_id)
    return None
