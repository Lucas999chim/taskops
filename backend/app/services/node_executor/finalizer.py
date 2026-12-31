"""Finalizer, stale-lease recovery, and API-side run cancellation."""

from __future__ import annotations

import logging
from datetime import timedelta

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_session_factory, immediate_transaction
from app.errors import InvalidTransition, RunNotFound
from app.models.attempt import Attempt, AttemptStatus
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.audit_log import EXECUTE, RUN_COMPLETED, append_audit
from app.services.graph import reachable_node_ids
from app.services.lifecycle import (
    as_attempt_status,
    as_status,
    notify_failed_run,
    utcnow,
)
from app.services.logs import bounded_error_summary
from app.services.node_runs import ready_attempt_ids

from ._lookup import facade

logger = logging.getLogger("task_orchestrator.worker")

_TERMINAL = frozenset({RunStatus.SUCCESS, RunStatus.FAILED, RunStatus.CANCELLED})


def _terminal_attempt_summary(target: RunStatus):
    """Coalesced summary for attempts a terminal run settles by bulk update.

    The existing column value wins so an operator's specific message is never
    replaced by a generic engine cause. A success target needs no summary.
    """
    if target is RunStatus.FAILED:
        cause = "failed: run finished"
    elif target is RunStatus.CANCELLED:
        cause = "cancelled: run finished"
    else:
        return None
    return func.coalesce(Attempt.error_summary, bounded_error_summary(cause))


def recover_stale_nodes(actor: str = "worker") -> list[int]:
    """Fail running node attempts whose lease expired; then finalize runs.

    There is no automatic requeue. A running attempt on an already terminal run
    is promoted to that terminal status instead of failed.
    """
    now = facade("_aware_now")()
    touched: set[int] = set()
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        rows = session.scalars(
            select(Attempt)
            .where(
                Attempt.status == AttemptStatus.RUNNING,
                Attempt.read_only.is_(False),
                Attempt.node_id.is_not(None),
                # Only node-mode claims carry a lease. A legacy sequential
                # running attempt has no lease and must not be swept.
                Attempt.lease_owner.is_not(None),
            )
            .with_for_update(skip_locked=True)
        ).all()
        for attempt in rows:
            expiry = facade("_aware")(attempt.lease_expires_at)
            if expiry is not None and expiry > now:
                continue
            run = session.get(Run, attempt.run_id)
            if run is None:
                continue
            if as_status(run.status) is RunStatus.RUNNING:
                released = session.execute(
                    update(Attempt)
                    .where(
                        Attempt.id == attempt.id,
                        Attempt.read_only.is_(False),
                        Attempt.status == AttemptStatus.RUNNING,
                    )
                    .values(
                        status=AttemptStatus.FAILED,
                        failure_cause="stale_lease",
                        finished_at=now,
                        error_summary=bounded_error_summary("stale_lease"),
                        lease_owner=None,
                        lease_expires_at=None,
                        heartbeat_at=None,
                    )
                )
                if released.rowcount == 1:
                    facade("_release_global_slot")(session)
                touched.add(run.id)
            elif as_status(run.status) is RunStatus.CANCELLED:
                released = session.execute(
                    update(Attempt)
                    .where(
                        Attempt.id == attempt.id,
                        Attempt.read_only.is_(False),
                        Attempt.status == AttemptStatus.RUNNING,
                    )
                    .values(
                        status=AttemptStatus.CANCELLED,
                        failure_cause="cancelled",
                        finished_at=now,
                        error_summary=bounded_error_summary("cancelled"),
                        lease_owner=None,
                        lease_expires_at=None,
                        heartbeat_at=None,
                    )
                )
                if released.rowcount == 1:
                    facade("_release_global_slot")(session)
            else:
                released = session.execute(
                    update(Attempt)
                    .where(
                        Attempt.id == attempt.id,
                        Attempt.read_only.is_(False),
                        Attempt.status == AttemptStatus.RUNNING,
                    )
                    .values(
                        status=AttemptStatus.FAILED,
                        failure_cause="stale_lease",
                        finished_at=now,
                        error_summary=bounded_error_summary("stale_lease"),
                        lease_owner=None,
                        lease_expires_at=None,
                        heartbeat_at=None,
                    )
                )
                if released.rowcount == 1:
                    facade("_release_global_slot")(session)
        tx.commit()
    for run_id in sorted(touched):
        facade("finalize_run_if_done")(run_id)
    if touched:
        logger.info("stale node leases failed for runs %s", sorted(touched))
    return sorted(touched)


# ---------------------------------------------------------------------------
# Finalizer and completion sweep
# ---------------------------------------------------------------------------


def finalize_run_if_done(run_id: int) -> str | None:
    """Advance a node-mode run once its current attempt graph is terminal.

    A failed node does not stop an independent parallel branch: the run keeps
    running until every branch is terminal, and nodes whose trigger rule can no
    longer be satisfied are skipped or cancelled by their parent statuses. When
    the run is finally decided failed, queued work becomes ``cancelled`` and any
    leftover running sibling gets ``cancel_requested_at`` as a safety net.
    """
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        run = session.scalar(
            select(Run).where(Run.id == run_id).with_for_update()
        )
        if (
            run is None
            or as_status(run.status) is not RunStatus.RUNNING
            or not run.node_mode
        ):
            tx.commit()
            return None
        version = session.get(DagVersion, run.dag_version_id)
        if version is None:
            target = RunStatus.FAILED
            detail: dict[str, object] = {"cause": "missing_version"}
            running_left = 0
        else:
            # Settle branch-excluded and rule-unsatisfiable queued nodes before
            # deciding the run, so an all_success join cannot hold the run for
            # the 300 s stall guard.
            facade("_prune_unreachable")(session, run, version.definition)
            current = facade("_current_attempts")(session, run.id)
            decisions = facade("_decisions_from")(current, version.definition)
            reachable = reachable_node_ids(version.definition, decisions)
            considered = (
                [attempt for node_id, attempt in current.items() if node_id in reachable]
                if reachable is not None
                else []
            )
            target, detail = facade("_decide")(session, run, considered, reachable)
            if target is None:
                tx.commit()
                return None
            running_left = facade("_running_executable_count")(session, run.id)
            # A failed run must not be declared while an executable attempt is
            # still alive, even one the branch filter excluded: that attempt is
            # the only owner of its process, so the run waits for it.
            if target is RunStatus.FAILED and running_left:
                tx.commit()
                return None
        now = utcnow()
        session.execute(
            update(Attempt)
            .where(
                Attempt.run_id == run.id,
                Attempt.read_only.is_(False),
                Attempt.node_id.is_not(None),
                Attempt.status == AttemptStatus.QUEUED,
            )
            .values(
                status=AttemptStatus.CANCELLED,
                finished_at=now,
                error_summary=_terminal_attempt_summary(RunStatus.CANCELLED),
            )
        )
        # A safety net only: _decide keeps a RUNNING run alive while any
        # rescheduled attempt is still waiting, so this normally matches none.
        settled_values: dict[str, object] = {
            "status": AttemptStatus(target.value),
            "reschedule_at": None,
            "sensor_state": None,
            "finished_at": now,
        }
        settled_summary = _terminal_attempt_summary(target)
        if settled_summary is not None:
            settled_values["error_summary"] = settled_summary
        session.execute(
            update(Attempt)
            .where(
                Attempt.run_id == run.id,
                Attempt.read_only.is_(False),
                Attempt.node_id.is_not(None),
                Attempt.status == AttemptStatus.RESCHEDULED,
            )
            .values(**settled_values)
        )
        if target is RunStatus.FAILED:
            # Fail-fast: stop siblings that are still executing. The slot owns
            # the kill; the database only records the request.
            session.execute(
                update(Attempt)
                .where(
                    Attempt.run_id == run.id,
                    Attempt.read_only.is_(False),
                    Attempt.node_id.is_not(None),
                    Attempt.status == AttemptStatus.RUNNING,
                )
                .values(cancel_requested_at=utcnow())
            )
        result = session.execute(
            update(Run)
            .where(Run.id == run.id, Run.status == RunStatus.RUNNING)
            .values(
                status=target,
                finished_at=now,
                last_progress_at=facade("_aware_now")(),
            )
        )
        if result.rowcount != 1:
            tx.rollback()
            return None
        placeholder_values: dict[str, object] = {
            "status": AttemptStatus(target.value),
            "finished_at": now,
        }
        placeholder_summary = _terminal_attempt_summary(target)
        if placeholder_summary is not None:
            placeholder_values["error_summary"] = placeholder_summary
        session.execute(
            update(Attempt)
            .where(
                Attempt.run_id == run.id,
                Attempt.read_only.is_(False),
                Attempt.node_id.is_(None),
                Attempt.status.in_((AttemptStatus.QUEUED, AttemptStatus.RUNNING)),
            )
            .values(**placeholder_values)
        )
        append_audit(
            session,
            actor="worker",
            action=EXECUTE,
            resource_type="run",
            resource_id=str(run.id),
            detail={
                **detail,
                "status": target.value,
                "attempt_ids": [a.id for a in facade("_current_attempts")(session, run.id).values()],
            },
        )
        append_audit(
            session,
            actor="worker",
            action=RUN_COMPLETED,
            resource_type="run",
            resource_id=str(run.id),
            detail={
                "dag_id": run.dag_id,
                "from_status": RunStatus.RUNNING.value,
                "status": target.value,
            },
        )
        tx.commit()
    if target is RunStatus.FAILED:
        notify_failed_run(run_id, fallback_error=str(detail.get("cause") or "failed"))
    return target.value


def _decide(
    session: Session,
    run: Run,
    considered: list[Attempt],
    reachable: set[str] | None,
) -> tuple[RunStatus | None, dict[str, object]]:
    if reachable is None:
        return RunStatus.FAILED, {"cause": "malformed_definition"}
    if not considered:
        return None, {}
    statuses = {as_attempt_status(attempt.status) for attempt in considered}
    failed = next(
        (
            attempt
            for attempt in considered
            if as_attempt_status(attempt.status) is AttemptStatus.FAILED
        ),
        None,
    )
    stalled = facade("_stalled")(session, run)
    if failed is not None:
        # Airflow semantics: a failure never cancels an independent parallel
        # branch. ``_prune_unreachable`` has already cancelled every queued
        # node whose trigger rule can no longer be satisfied, so the run keeps
        # going while any other branch is still live (an ``all_done`` tail
        # included) and fails once nothing executable is left. The first
        # failure supplies the terminal cause.
        if AttemptStatus.RESCHEDULED in statuses:
            return None, {}
        if AttemptStatus.RUNNING in statuses:
            return None, {}
        if AttemptStatus.QUEUED in statuses:
            if ready_attempt_ids(session, run_id=run.id):
                return None, {}
            if stalled:
                return RunStatus.FAILED, {"cause": "no_ready_nodes"}
            return None, {}
        return RunStatus.FAILED, {
            "cause": failed.failure_cause or "operator_failed",
            "node_id": failed.node_id,
        }
    if all(
        as_attempt_status(attempt.status)
        in (AttemptStatus.SUCCESS, AttemptStatus.SKIPPED)
        for attempt in considered
    ):
        return RunStatus.SUCCESS, {}
    if AttemptStatus.RESCHEDULED in statuses:
        return None, {}
    if AttemptStatus.RUNNING in statuses:
        return None, {}
    if AttemptStatus.QUEUED in statuses:
        if ready_attempt_ids(session, run_id=run.id):
            return None, {}
        if stalled:
            return RunStatus.FAILED, {"cause": "no_ready_nodes"}
        return None, {}
    # Skipped nodes and legacy cancelled branch paths are normal terminal
    # states, not failures: the reachable graph has no work left.
    return RunStatus.SUCCESS, {}


def _stalled(session: Session, run: Run) -> bool:
    ready = ready_attempt_ids(session, run_id=run.id)
    if ready:
        return False
    # Stall guard exemption: a run that is deliberately waiting for a future
    # reschedule is not stuck, however long the wait is.
    waiting = session.scalar(
        select(func.count())
        .select_from(Attempt)
        .where(
            Attempt.run_id == run.id,
            Attempt.read_only.is_(False),
            Attempt.status == AttemptStatus.RESCHEDULED,
        )
    )
    if waiting:
        return False
    stall = get_settings().node_run_stall_seconds
    last = facade("_naive")(run.last_progress_at)
    return last is not None and utcnow() - last >= timedelta(seconds=stall)


def finalize_completed_node_runs(batch_size: int = 200) -> list[int]:
    """Completion sweep: finalize every idle node run, in id order.

    A fixed first page hid runs after the first few dozen stuck ones. Walk the
    whole running set with a cursor so a later run always gets its turn; the
    cursor moves past terminal rows, so the loop ends even when a run is not
    finalized yet.
    """
    changed: list[int] = []
    last_id = 0
    batch_size = max(1, batch_size)
    while True:
        with get_session_factory()() as session:
            candidates = list(
                session.scalars(
                    select(Run.id)
                    .where(
                        Run.status == RunStatus.RUNNING,
                        Run.node_mode.is_(True),
                        Run.id > last_id,
                    )
                    .order_by(Run.id.asc())
                    .limit(batch_size)
                ).all()
            )
        if not candidates:
            break
        last_id = candidates[-1]
        for run_id in candidates:
            with get_session_factory()() as session:
                running = facade("_running_executable_count")(session, run_id)
            if running:
                continue
            status = facade("finalize_run_if_done")(run_id)
            if status is not None:
                changed.append(run_id)
    facade("_cleanup_terminal_node_runs")()
    return changed


def _cleanup_terminal_node_runs(limit: int = 50) -> None:
    with get_session_factory()() as session:
        rows = session.execute(
            select(Run.id, Run.status)
            .where(Run.status.in_(tuple(_TERMINAL)), Run.node_mode.is_(True))
            .order_by(Run.id.asc())
            .limit(limit)
        ).all()
    for run_id, status in rows:
        with get_session_factory()() as session:
            running = facade("_running_executable_count")(session, run_id)
            if running:
                continue
            cleanup_values: dict[str, object] = {
                "status": AttemptStatus(status.value),
                "finished_at": utcnow(),
            }
            cleanup_summary = _terminal_attempt_summary(status)
            if cleanup_summary is not None:
                cleanup_values["error_summary"] = cleanup_summary
            session.execute(
                update(Attempt)
                .where(
                    Attempt.run_id == run_id,
                    Attempt.read_only.is_(False),
                    Attempt.node_id.is_(None),
                    Attempt.status.in_((AttemptStatus.QUEUED, AttemptStatus.RUNNING)),
                )
                .values(**cleanup_values)
            )
            session.commit()


# ---------------------------------------------------------------------------
# Cancel (API side)
# ---------------------------------------------------------------------------


def cancel_node_mode_run(session: Session, run: Run) -> Run:
    """Cancel a running node-mode run without marking its children terminal.

    The run becomes terminal immediately. Queued graph attempts and the
    infrastructure placeholder become ``cancelled``. A running executable
    attempt stays ``running`` with ``cancel_requested_at`` set; its slot is the
    only process owner and performs the kill before writing ``cancelled``.
    """
    now = utcnow()
    result = session.execute(
        update(Run)
        .where(Run.id == run.id, Run.status == RunStatus.RUNNING)
        .values(status=RunStatus.CANCELLED, finished_at=now)
    )
    if result.rowcount != 1:
        raise InvalidTransition(as_status(run.status), RunStatus.CANCELLED, lost_update=True)
    session.execute(
        update(Attempt)
        .where(
            Attempt.run_id == run.id,
            Attempt.read_only.is_(False),
            Attempt.node_id.is_(None),
            Attempt.status.in_((AttemptStatus.QUEUED, AttemptStatus.RUNNING, AttemptStatus.RESCHEDULED)),
        )
        .values(
            status=AttemptStatus.CANCELLED,
            finished_at=now,
            reschedule_at=None,
            sensor_state=None,
            # Keep a specific summary the attempt already recorded; only a
            # NULL summary becomes the generic cancel cause.
            error_summary=func.coalesce(
                Attempt.error_summary, bounded_error_summary("cancelled")
            ),
        )
    )
    session.execute(
        update(Attempt)
        .where(
            Attempt.run_id == run.id,
            Attempt.read_only.is_(False),
            Attempt.node_id.is_not(None),
            Attempt.status.in_((AttemptStatus.QUEUED, AttemptStatus.RESCHEDULED)),
        )
        .values(
            status=AttemptStatus.CANCELLED,
            finished_at=now,
            reschedule_at=None,
            sensor_state=None,
            error_summary=func.coalesce(
                Attempt.error_summary, bounded_error_summary("cancelled")
            ),
        )
    )
    session.execute(
        update(Attempt)
        .where(
            Attempt.run_id == run.id,
            Attempt.read_only.is_(False),
            Attempt.node_id.is_not(None),
            Attempt.status == AttemptStatus.RUNNING,
        )
        .values(cancel_requested_at=facade("_aware_now")())
    )
    session.flush()
    session.expire_all()
    fresh = session.get(Run, run.id)
    if fresh is None:
        raise RunNotFound(run.id)
    return fresh
