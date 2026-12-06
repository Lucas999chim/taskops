"""Node-level execution: activation, claims, control lane, finalizer.

The feature flag ``NODE_LEVEL_CONCURRENCY`` (default 0) decides which runs use
this module. A formal/scheduled run snapshots ``node_mode=1`` when it is queued;
debug, try-run, and dry-run stay on the sequential executor.

Phase 4 turns on real parallelism inside a run:

* up to ``NODE_MAX_PARALLEL_PER_RUN`` executable nodes of one run may run at
  once, bounded by ``WORKER_NODE_SLOTS`` per worker and
  ``NODE_MAX_PARALLEL_GLOBAL`` across all runs through the atomic
  ``runtime_counters`` row;
* control nodes (``start``, ``branch``) are evaluated inline in a short
  transaction and never take a lease, a slot, a child process, or a timeout;
* executable nodes are claimed with row locks and ``SKIP LOCKED`` (no global
  advisory lock on the claim path), written with a lease, and executed in a
  child process group that owns the operator tree;
* the API writes ``runs.status='cancelled'`` and ``cancel_requested_at``; the
  slot polls every ``NODE_CANCEL_POLL_MS`` and kills the group itself;
* fail-fast is the default: the first failed executable node (including a
  timeout or stale lease) moves the run to ``failed``, cancels queued work, and
  sets ``cancel_requested_at`` on every still-running sibling, whose slot kills
  its group within one cancel poll;
* a stale lease fails the node (no automatic requeue); the finalizer then
  advances the run;
* node retries and API/UI counters remain Phase 5 and are absent here.
"""

from __future__ import annotations

import json
import logging
import os
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Mapping
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone
from pathlib import Path

from sqlalchemy import func, select, text, update
from sqlalchemy.orm import Session

from app.config import BACKEND_ROOT, get_settings
from app.database import get_session_factory, immediate_transaction
from app.errors import InvalidTransition, RunNotFound
from app.models.attempt import LOG_PATH_TEMPLATE, Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.models.runtime_counter import RUNTIME_COUNTER_ID, RuntimeCounter
from app.services.audit_log import EXECUTE, append_audit
from app.services.connection_gate import Busy, RunGate, target_for
from app.services.graph import (
    BRANCH_OPERATOR,
    CONTROL_OPERATORS,
    PYTHON_BRANCH_OPERATOR,
    START_OPERATOR,
    direct_downstream,
    direct_parents,
    node_map,
    operator_map,
    outgoing_labels,
    reachable_node_ids,
)
from app.services.heartbeat import current_worker_id
from app.services.lifecycle import as_status, utcnow
from app.services.logs import append_log, attempt_log_file
from app.services.node_runs import materialize_run_nodes, ready_attempt_ids
from app.services.operators.branch import run_branch
from app.services.operators.log_text import (
    cancelled_message,
    connection_waiting_line,
    failed_message,
    started_message,
)
from app.services.operators.types import OperatorOutcome
from app.services.operators.process_group import Budget, rlimit_preexec
from app.services.connection_gate import GATE_POLL_SECONDS
from app.services.run_files import remove_run_directory
from app.services.trigger_rules import cancelled_by_rule, trigger_rule_of
from app.services.timeouts import effective_timeout
from app.services.xcom import XcomError, parse_xcom_log, parse_xcom_typed
from app.services.xcom_store import load_run_xcom, store_attempt_xcom

logger = logging.getLogger("task_orchestrator.worker")

_CONTROL = CONTROL_OPERATORS
_TERMINAL = frozenset({RunStatus.SUCCESS, RunStatus.FAILED, RunStatus.CANCELLED})

# Attempts this process is currently monitoring. A resumed/owned attempt is
# skipped while its slot is still active, so a flag flip cannot double-run it.
_ACTIVE_ATTEMPTS: set[int] = set()
_ACTIVE_LOCK = threading.Lock()


def _aware_now() -> datetime:
    return datetime.now(timezone.utc)


def _naive(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


# ---------------------------------------------------------------------------
# Activation and repair
# ---------------------------------------------------------------------------


def _activation_run_cap() -> int:
    """Per-run cap snapshot taken when a node-mode run is activated."""
    settings = get_settings()
    return max(
        1,
        min(settings.node_max_parallel_per_run, settings.node_max_parallel_global),
    )


def activate_queued_node_run(worker_id: str | None = None) -> int | None:
    """Move one queued node-mode run to running and materialize its graph.

    The run CAS is a direct update, not ``transition_run``: a Clear-reopened
    run already has queued node attempts, and ``transition_run`` would mark all
    of them running at once. The placeholder (if present) is the only attempt
    that follows the run into running.
    """
    identity = current_worker_id() if worker_id is None else worker_id
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        run = session.scalar(
            select(Run)
            .where(Run.status == RunStatus.QUEUED, Run.node_mode.is_(True))
            .order_by(Run.id.asc())
            .limit(1)
            .with_for_update(skip_locked=True)
        )
        if run is not None:
            version = session.get(DagVersion, run.dag_version_id)
            if version is None:
                _fail_direct(session, run, "missing_version")
                tx.commit()
                return run.id
            now = _aware_now()
            result = session.execute(
                update(Run)
                .where(Run.id == run.id, Run.status == RunStatus.QUEUED)
                .values(
                    status=RunStatus.RUNNING,
                    started_at=utcnow(),
                    worker_id=identity,
                    heartbeat_at=utcnow(),
                    last_progress_at=now,
                    node_max_parallel=_activation_run_cap(),
                    requeue_count=0,
                )
            )
            if result.rowcount != 1:
                tx.rollback()
                return None
            session.execute(
                update(Attempt)
                .where(
                    Attempt.run_id == run.id,
                    Attempt.read_only.is_(False),
                    Attempt.node_id.is_(None),
                    Attempt.status == RunStatus.QUEUED,
                )
                .values(status=RunStatus.RUNNING)
            )
            session.expire_all()
            fresh = session.get(Run, run.id)
            try:
                materialize_run_nodes(session, fresh, version.definition)
            except Exception:
                logger.exception("could not materialize node run %s", run.id)
                _fail_direct(session, fresh, "malformed_definition")
                tx.commit()
                return run.id
            tx.commit()
            return run.id

        # Repair a running run that lost its materialization step (worker died
        # between the CAS and the attempt inserts). Idempotent.
        run = session.scalar(
            select(Run)
            .where(Run.status == RunStatus.RUNNING, Run.node_mode.is_(True))
            .order_by(Run.id.asc())
            .with_for_update(skip_locked=True)
        )
        if run is None:
            tx.commit()
            return None
        has_nodes = session.scalar(
            select(func.count())
            .select_from(Attempt)
            .where(
                Attempt.run_id == run.id,
                Attempt.node_id.is_not(None),
                Attempt.read_only.is_(False),
            )
        )
        if not has_nodes:
            version = session.get(DagVersion, run.dag_version_id)
            if version is not None:
                materialize_run_nodes(session, run, version.definition)
                session.execute(
                    update(Run)
                    .where(Run.id == run.id)
                    .values(
                        last_progress_at=_aware_now(),
                        node_max_parallel=_activation_run_cap(),
                    )
                )
        tx.commit()
        return run.id if not has_nodes else None


def _fail_direct(session: Session, run: Run, cause: str) -> None:
    now = utcnow()
    session.execute(
        update(Run)
        .where(Run.id == run.id, Run.status == RunStatus.RUNNING)
        .values(status=RunStatus.FAILED, finished_at=now)
    )
    session.execute(
        update(Attempt)
        .where(Attempt.run_id == run.id, Attempt.read_only.is_(False))
        .values(status=RunStatus.FAILED)
    )
    append_audit(
        session,
        actor="worker",
        action=EXECUTE,
        resource_type="run",
        resource_id=str(run.id),
        detail={"cause": cause, "status": RunStatus.FAILED.value},
    )


# ---------------------------------------------------------------------------
# Control lane
# ---------------------------------------------------------------------------


def evaluate_ready_control_nodes(limit: int = 100) -> int:
    """Evaluate every ready ``start``/``branch`` attempt inline.

    No child process, slot, lease, heartbeat, timeout, or global counter is
    involved. Returns how many attempts this call terminalized successfully.
    """
    done = 0
    for _ in range(limit):
        candidate = _next_ready_of_class(_CONTROL)
        if candidate is None:
            break
        if _evaluate_control(candidate):
            done += 1
    return done


def _next_ready_of_class(wanted: frozenset[str]) -> int | None:
    with get_session_factory()() as session:
        for attempt_id, operator in _ready_with_operator(session):
            if operator in wanted:
                return attempt_id
    return None


def _evaluate_control(attempt_id: int) -> bool:
    run_id: int | None = None
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        attempt = session.scalar(
            select(Attempt)
            .where(Attempt.id == attempt_id)
            .with_for_update(skip_locked=True)
        )
        if (
            attempt is None
            or attempt.read_only
            or attempt.node_id is None
            or as_status(attempt.status) is not RunStatus.QUEUED
        ):
            tx.commit()
            return False
        run = session.get(Run, attempt.run_id)
        if run is None or as_status(run.status) is not RunStatus.RUNNING or not run.node_mode:
            tx.commit()
            return False
        run_id = run.id
        version = session.get(DagVersion, run.dag_version_id)
        if version is None:
            tx.commit()
            return False
        definition = version.definition
        node = node_map(definition).get(attempt.node_id)
        if node is None:
            tx.commit()
            return False
        operator = operator_map(definition).get(attempt.node_id, "")
        log_path = attempt_log_file(run.dag_id, run.id, attempt.id)
        if operator == START_OPERATOR:
            append_log(log_path, started_message(START_OPERATOR), level="INFO")
            append_log(log_path, "running start", level="INFO")
            append_log(log_path, "start completed", level="INFO")
            selected_edge = None
            target = RunStatus.SUCCESS
        elif operator == BRANCH_OPERATOR:
            config = node.get("config") if isinstance(node.get("config"), dict) else {}
            xcom, typed = load_run_xcom(session, run.id)
            append_log(log_path, started_message(BRANCH_OPERATOR), level="INFO")
            try:
                outcome = run_branch(
                    config=dict(config),
                    parents=direct_parents(definition, attempt.node_id),
                    values=typed,
                    outgoing=list(outgoing_labels(definition, attempt.node_id)),
                    log_path=log_path,
                )
            except Exception:
                logger.exception("control branch failed for attempt %s", attempt.id)
                append_log(log_path, failed_message(BRANCH_OPERATOR, "internal"), level="ERROR")
                outcome = OperatorOutcome("failed", "internal")
            selected_edge = outcome.selected_edge if outcome.status == "success" else None
            target = RunStatus.SUCCESS if outcome.status == "success" else RunStatus.FAILED
        else:
            tx.commit()
            return False

        result = session.execute(
            update(Attempt)
            .where(
                Attempt.id == attempt.id,
                Attempt.read_only.is_(False),
                Attempt.status == RunStatus.QUEUED,
            )
            .values(
                status=target,
                selected_edge=selected_edge,
                failure_cause=None if target is RunStatus.SUCCESS else "operator_failed",
            )
        )
        if result.rowcount != 1:
            tx.rollback()
            return False
        session.expire_all()
        if target is RunStatus.SUCCESS and selected_edge in {"true", "false"}:
            _prune_unreachable(session, run, definition)
        tx.commit()
    # Progress is touched after the attempt transaction commits so the control
    # lane never holds an attempt lock while waiting for the run row (claim and
    # finalizer lock run → attempt).
    if run_id is not None:
        _touch_run_progress(run_id)
        if target is RunStatus.FAILED:
            # A failed branch has no child process, but running executable
            # siblings must still be stopped: the finalizer writes their
            # cancel_requested_at and fails the run immediately.
            _finalize_quietly(run_id)
    return True


def _prune_unreachable(session: Session, run: Run, definition: object) -> None:
    """Settle queued attempts that branch decisions or trigger rules exclude.

    A node is cancelled when a branch decision makes it unreachable, or when
    its ``trigger_rule`` can no longer be satisfied (for example an
    ``all_success`` join with a cancelled branch parent). Cancellation is
    repeated until stable so a cancelled parent can doom its own downstream
    nodes in the same pass instead of waiting for the 300 s stall guard.
    ``all_done`` nodes are never pruned: they still run after a failure.
    """
    decisions = _decisions(session, run.id, definition)
    reachable = reachable_node_ids(definition, decisions)
    if reachable is None:
        return
    nodes = node_map(definition)
    changed = True
    while changed:
        changed = False
        current = _current_attempts(session, run.id)
        for node_id, attempt in current.items():
            if as_status(attempt.status) is not RunStatus.QUEUED:
                continue
            if node_id not in reachable:
                reason = "branch"
            else:
                parents = direct_parents(definition, node_id)
                statuses = [
                    as_status(current[parent].status).value
                    for parent in parents
                    if parent in current
                ]
                rule = trigger_rule_of(nodes.get(node_id, {}))
                reason = (
                    f"trigger rule {rule} is not satisfied"
                    if cancelled_by_rule(rule, statuses)
                    else None
                )
            if reason is None:
                continue
            result = session.execute(
                update(Attempt)
                .where(
                    Attempt.id == attempt.id,
                    Attempt.read_only.is_(False),
                    Attempt.status == RunStatus.QUEUED,
                )
                .values(status=RunStatus.CANCELLED)
            )
            if result.rowcount == 1:
                append_log(
                    attempt_log_file(run.dag_id, run.id, attempt.id),
                    f"cancelled: {reason}",
                    level="INFO",
                )
                changed = True
        if changed:
            session.expire_all()


# ---------------------------------------------------------------------------
# Executable claim
# ---------------------------------------------------------------------------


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
    candidate = _next_ready_executable()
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
        running = _running_executable_count(session, run.id)
        if running >= _run_cap(run):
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
            or as_status(attempt.status) is not RunStatus.QUEUED
        ):
            tx.commit()
            return None
        if not _is_executable_node(session, run, attempt.node_id):
            tx.commit()
            return None
        version = session.get(DagVersion, run.dag_version_id)
        if version is None:
            tx.commit()
            return None
        reachable = reachable_node_ids(
            version.definition, _decisions(session, run.id, version.definition)
        )
        if reachable is not None and attempt.node_id not in reachable:
            # A Python Branch decision can land while this claim waits on the
            # run lock. Cancel the excluded child instead of starting it.
            session.execute(
                update(Attempt)
                .where(
                    Attempt.id == attempt.id,
                    Attempt.read_only.is_(False),
                    Attempt.status == RunStatus.QUEUED,
                )
                .values(status=RunStatus.CANCELLED)
            )
            tx.commit()
            return None
        if not _take_global_slot(session):
            tx.commit()
            return None
        now = _aware_now()
        ttl = get_settings().node_lease_ttl_seconds
        result = session.execute(
            update(Attempt)
            .where(
                Attempt.id == attempt.id,
                Attempt.read_only.is_(False),
                Attempt.status == RunStatus.QUEUED,
            )
            .values(
                status=RunStatus.RUNNING,
                lease_owner=identity,
                lease_expires_at=now + timedelta(seconds=ttl),
                heartbeat_at=now,
                failure_cause=None,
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
        for attempt_id, operator in _ready_with_operator(session):
            if operator not in _CONTROL:
                return attempt_id
    return None


def _is_executable_node(session: Session, run: Run, node_id: str) -> bool:
    version = session.get(DagVersion, run.dag_version_id)
    if version is None:
        return False
    return operator_map(version.definition).get(node_id, "") not in _CONTROL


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
    _ensure_counter_row(session)
    row = session.execute(
        update(RuntimeCounter)
        .where(
            RuntimeCounter.id == RUNTIME_COUNTER_ID,
            RuntimeCounter.running_nodes < get_settings().node_max_parallel_global,
        )
        .values(
            running_nodes=RuntimeCounter.running_nodes + 1,
            updated_at=_aware_now(),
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
            updated_at=_aware_now(),
        )
    )


def reconcile_runtime_counter() -> int:
    """Reconcile the global counter with the real running executable count.

    The attempts table is the source of truth. Locking the counter row before
    counting keeps a concurrent claim's increment from being lost.
    """
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        _ensure_counter_row(session)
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
            .values(running_nodes=actual, updated_at=_aware_now())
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
    now = _aware_now()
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


# ---------------------------------------------------------------------------
# Execute one claimed node
# ---------------------------------------------------------------------------


def execute_claimed_node(attempt_id: int, worker_id: str | None = None) -> str:
    """Run one claimed executable node in a child process group and finalize.

    The attempt id stays marked active for the duration so a concurrent worker
    tick in this process cannot adopt and run the same node twice.
    """
    with _ACTIVE_LOCK:
        _ACTIVE_ATTEMPTS.add(attempt_id)
    try:
        return _execute_claimed_node(attempt_id, worker_id)
    finally:
        with _ACTIVE_LOCK:
            _ACTIVE_ATTEMPTS.discard(attempt_id)


def _execute_claimed_node(attempt_id: int, worker_id: str | None = None) -> str:
    identity = current_worker_id() if worker_id is None else worker_id
    context = _load_execution_context(attempt_id, identity)
    if context is None:
        return "skipped"
    if isinstance(context, str):
        run_id = context_run_id(attempt_id)
        target, cause = _context_failure(attempt_id, context)
        _terminal_attempt(attempt_id, identity, target, cause)
        _touch_run_progress(run_id)
        _finalize_quietly(run_id)
        return target.value

    gate: RunGate | None = None
    # Node mode is per-attempt: several executable nodes of one run may hold a
    # seat at the same time. Passing attempt_id keeps sweep/close scoped to this
    # node and never deletes a sibling's held seat.
    target = target_for(context.node, dry_run=False)
    timeout = effective_timeout(
        context.node.get("config") if isinstance(context.node.get("config"), dict) else {}
    )
    # The deadline starts at claim, so time spent waiting for a connection seat
    # counts against an opted-in timeout (ADR §2.6).
    deadline = None if timeout is None else time.monotonic() + timeout
    if target is not None:
        gate = RunGate(context.run_id, identity, attempt_id=attempt_id)
        noted = False
        while True:
            seat = gate.try_take(attempt_id, target)
            if not isinstance(seat, Busy):
                break
            if not noted:
                noted = True
                append_log(
                    context.log_path,
                    connection_waiting_line(target.name, seat.in_use, seat.limit),
                    level="INFO",
                )
            if deadline is not None and time.monotonic() >= deadline:
                append_log(
                    context.log_path,
                    failed_message("node", "timeout; process group killed"),
                    level="ERROR",
                )
                _terminal_attempt(attempt_id, identity, RunStatus.FAILED, "timeout")
                gate.give_back(attempt_id)
                _touch_run_progress(context.run_id)
                _finalize_quietly(context.run_id)
                return "failed"
            watch = _watch_attempt(context.run_id, attempt_id, identity)
            if watch is None:
                gate.give_back(attempt_id)
                return "lost_lease"
            if watch == "cancel":
                append_log(context.log_path, cancelled_message("node"), level="WARN")
                _terminal_attempt(attempt_id, identity, RunStatus.CANCELLED, "cancelled")
                gate.give_back(attempt_id)
                _touch_run_progress(context.run_id)
                _finalize_quietly(context.run_id)
                return "cancelled"
            _refresh_lease(attempt_id, identity)
            poll = min(
                GATE_POLL_SECONDS,
                max(get_settings().node_cancel_poll_ms / 1000.0, 0.05),
            )
            time.sleep(poll)

    try:
        result = _execute_in_child(
            attempt_id,
            identity,
            context,
            timeout=timeout,
            deadline=deadline,
        )
    finally:
        if gate is not None:
            gate.give_back(attempt_id)
    _touch_run_progress(context.run_id)
    _finalize_quietly(context.run_id)
    return result


def context_run_id(attempt_id: int) -> int:
    with get_session_factory()() as session:
        row = session.execute(select(Attempt.run_id).where(Attempt.id == attempt_id)).first()
    return int(row[0]) if row else 0


def _context_failure(attempt_id: int, cause: str) -> tuple[RunStatus, str]:
    with get_session_factory()() as session:
        run_id = session.scalar(select(Attempt.run_id).where(Attempt.id == attempt_id))
        status = (
            session.scalar(select(Run.status).where(Run.id == run_id))
            if run_id is not None
            else None
        )
    if status is not None and as_status(status) in (
        RunStatus.CANCELLED,
        RunStatus.FAILED,
    ):
        # The run was cancelled, or a sibling failed fast while this attempt was
        # claimed but before its operator started. A claimed sibling is part of
        # the fail-fast set: it ends cancelled, not failed, and releases its
        # global slot through the same terminal transition.
        return RunStatus.CANCELLED, "cancelled"
    return RunStatus.FAILED, cause


class _ExecutionContext:
    __slots__ = (
        "run_id",
        "dag_id",
        "node_id",
        "node",
        "definition",
        "dag_pass",
        "log_path",
    )

    def __init__(
        self,
        *,
        run_id: int,
        dag_id: int,
        node_id: str,
        node: dict,
        definition: object,
        dag_pass: bool,
        log_path: Path,
    ) -> None:
        self.run_id = run_id
        self.dag_id = dag_id
        self.node_id = node_id
        self.node = node
        self.definition = definition
        self.dag_pass = dag_pass
        self.log_path = log_path


def _load_execution_context(attempt_id: int, identity: str) -> _ExecutionContext | str | None:
    with get_session_factory()() as session:
        attempt = session.get(Attempt, attempt_id)
        if (
            attempt is None
            or attempt.read_only
            or attempt.node_id is None
            or as_status(attempt.status) is not RunStatus.RUNNING
            or attempt.lease_owner != identity
        ):
            return None
        run = session.get(Run, attempt.run_id)
        if run is None or as_status(run.status) is not RunStatus.RUNNING or not run.node_mode:
            return "run_not_running"
        version = session.get(DagVersion, run.dag_version_id)
        dag = session.get(Dag, run.dag_id)
        if version is None or dag is None:
            return "missing_version"
        node = node_map(version.definition).get(attempt.node_id)
        if node is None:
            return "node_not_in_graph"
        return _ExecutionContext(
            run_id=run.id,
            dag_id=run.dag_id,
            node_id=attempt.node_id,
            node=node,
            definition=version.definition,
            dag_pass=bool(dag.pass_output_to_downstream),
            log_path=attempt_log_file(run.dag_id, run.id, attempt.id),
        )


def _execute_in_child(
    attempt_id: int,
    identity: str,
    context: _ExecutionContext,
    *,
    timeout: float | None,
    deadline: float | None,
) -> str:
    append_log(
        context.log_path,
        "no deadline" if timeout is None else f"deadline {timeout:g}s",
        level="INFO",
    )
    read_fd, write_fd = os.pipe()
    process: subprocess.Popen[bytes] | None = None
    try:
        process = _spawn_node_runner(attempt_id, write_fd)
    except OSError:
        os.close(write_fd)
        os.close(read_fd)
        append_log(context.log_path, "failed to start node runner", level="ERROR")
        return _apply_failure(attempt_id, identity, "operator_failed")
    finally:
        if process is not None:
            os.close(write_fd)

    override: tuple[RunStatus, str] | None = None
    settings = get_settings()
    started = time.monotonic()
    poll_seconds = max(settings.node_cancel_poll_ms / 1000.0, 0.05)
    heartbeat_interval = max(settings.node_heartbeat_interval_seconds, 1)
    next_heartbeat = started + heartbeat_interval
    lost_lease = False
    try:
        while True:
            code = process.poll()
            if code is not None:
                break
            now = time.monotonic()
            if deadline is not None and now >= deadline:
                terminate_process_group(
                    process.pid,
                    settings.timeout_kill_grace_seconds,
                    process=process,
                )
                override = (RunStatus.FAILED, "timeout")
                append_log(
                    context.log_path,
                    failed_message("node", "timeout; process group killed"),
                    level="ERROR",
                )
                break
            watch = _watch_attempt(context.run_id, attempt_id, identity)
            if watch is None:
                terminate_process_group(
                    process.pid,
                    settings.cancel_kill_grace_seconds,
                    process=process,
                )
                lost_lease = True
                break
            if watch == "cancel":
                terminate_process_group(
                    process.pid,
                    settings.cancel_kill_grace_seconds,
                    process=process,
                )
                override = (RunStatus.CANCELLED, "cancelled")
                append_log(
                    context.log_path,
                    cancelled_message("node"),
                    level="WARN",
                )
                break
            if time.monotonic() >= next_heartbeat:
                _refresh_lease(attempt_id, identity)
                next_heartbeat = time.monotonic() + heartbeat_interval
            time.sleep(poll_seconds)
    except Exception:
        logger.exception("node monitor failed for attempt %s", attempt_id)
        if process.poll() is None:
            terminate_process_group(process.pid, 0, process=process)
        return _apply_failure(attempt_id, identity, "internal")
    finally:
        payload = _read_result(read_fd)

    if lost_lease:
        return "lost_lease"
    if override is not None:
        target, cause = override
        if target is RunStatus.CANCELLED:
            _terminal_attempt(attempt_id, identity, RunStatus.CANCELLED, cause)
            return "cancelled"
        return _apply_failure(attempt_id, identity, cause)

    if payload is None:
        append_log(context.log_path, "node runner returned no result", level="ERROR")
        return _apply_failure(attempt_id, identity, "operator_failed")
    status = payload.get("status")
    if status == "success":
        # A finished node may still settle success when a user cancel arrived
        # while its result was being published. A fail-fast (the run is already
        # failed) is different: the sibling must end cancelled, never success.
        # A lost lease is still fatal.
        final = _watch_attempt(context.run_id, attempt_id, identity)
        if final is None:
            return "lost_lease"
        if _run_status(context.run_id) is RunStatus.FAILED:
            _terminal_attempt(attempt_id, identity, RunStatus.CANCELLED, "cancelled")
            return "cancelled"
        if not _publish_success(attempt_id, identity, context):
            return _apply_failure(attempt_id, identity, "operator_failed")
        # The run may be cancelled at this point; its queued attempts were
        # already cancelled in the cancel transaction, so no downstream node
        # can be claimed. The finished node keeps its success and XCom.
        if _terminal_attempt(
            attempt_id,
            identity,
            RunStatus.SUCCESS,
            None,
            selected_edge=payload.get("selected_edge"),
            selected_nodes=payload.get("selected_downstream"),
            allow_cancelled_run=True,
        ):
            append_log(context.log_path, "node succeeded", level="INFO")
            if payload.get("selected_downstream") is not None:
                # A Python Branch decision prunes queued attempts in the same
                # slot, before the next claim pass can start an unselected child.
                _prune_after_python_branch(context.run_id, context.definition)
            return "success"
        # The success CAS can lose to a fail-fast that landed after the
        # ``_run_status`` check above. The lease is still ours, so settle the
        # sibling as cancelled and release its global slot now instead of
        # leaving it ``running`` until the lease TTL.
        if _run_status(context.run_id) is RunStatus.FAILED:
            if _terminal_attempt(
                attempt_id, identity, RunStatus.CANCELLED, "cancelled"
            ):
                append_log(context.log_path, cancelled_message("node"), level="WARN")
                return "cancelled"
        return "lost_lease"
    if status == "cancelled":
        _terminal_attempt(attempt_id, identity, RunStatus.CANCELLED, "cancelled")
        return "cancelled"
    cause = payload.get("failure_cause")
    final = _watch_attempt(context.run_id, attempt_id, identity)
    if final is None:
        return "lost_lease"
    if final == "cancel":
        _terminal_attempt(attempt_id, identity, RunStatus.CANCELLED, "cancelled")
        return "cancelled"
    return _apply_failure(
        attempt_id,
        identity,
        cause if isinstance(cause, str) and cause else "operator_failed",
        retryable=payload.get("retryable") is True,
    )


def _spawn_node_runner(attempt_id: int, result_fd: int) -> subprocess.Popen[bytes]:
    env = dict(os.environ)
    env["NODE_RUNNER_PROCESS_GROUP"] = "1"
    env["NODE_RESULT_FD"] = str(result_fd)
    root = str(BACKEND_ROOT)
    previous = env.get("PYTHONPATH")
    env["PYTHONPATH"] = root if not previous else root + os.pathsep + previous
    return subprocess.Popen(
        [sys.executable, "-m", "app.services.node_runner", str(attempt_id)],
        cwd=root,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        pass_fds=(result_fd,),
        preexec_fn=rlimit_preexec(Budget.start(None)),
    )


def _read_result(fd: int) -> dict | None:
    chunks: list[bytes] = []
    try:
        os.set_blocking(fd, False)
        while True:
            try:
                chunk = os.read(fd, 65536)
            except BlockingIOError:
                break
            except OSError:
                break
            if not chunk:
                break
            chunks.append(chunk)
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
    raw = b"".join(chunks).strip()
    if not raw:
        return None
    try:
        payload = json.loads(raw.decode("utf-8", errors="replace"))
    except (ValueError, TypeError):
        return None
    return payload if isinstance(payload, dict) else None


def _watch_attempt(run_id: int, attempt_id: int, identity: str) -> str | None:
    """Return ``"healthy"``, ``"cancel"``, or ``None`` for a lost lease.

    ``"healthy"`` means this identity still owns an unexpired lease and the run
    is running. ``"cancel"`` means the run is no longer running or the attempt
    has ``cancel_requested_at``. ``None`` means the attempt row is missing, the
    lease belongs to someone else, or the lease expired; the caller must stop
    the child without writing a terminal status.
    """
    now = _aware_now()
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
    expiry = expires if expires is not None and expires.tzinfo else _aware(expires)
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
    now = _aware_now()
    ttl = get_settings().node_lease_ttl_seconds
    with get_session_factory()() as session:
        try:
            session.execute(
                update(Attempt)
                .where(
                    Attempt.id == attempt_id,
                    Attempt.status == RunStatus.RUNNING,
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


def _terminal_attempt(
    attempt_id: int,
    identity: str,
    target: RunStatus,
    cause: str | None,
    *,
    selected_edge: object = None,
    selected_nodes: object = None,
    guard_cancel: bool = False,
    allow_cancelled_run: bool = False,
) -> bool:
    """Lease-guarded terminal transition.

    ``guard_cancel=True`` makes a failure lose the race to a cancel that landed
    while the node was finishing. ``allow_cancelled_run=True`` is the success
    path: a node that already finished execution may settle ``success`` while
    the run is cancelled, but a failed run still cannot receive a success.
    """
    values: dict[str, object] = {
        "status": target,
        "failure_cause": cause,
        "lease_owner": None,
        "lease_expires_at": None,
        "heartbeat_at": None,
    }
    if isinstance(selected_edge, str) and selected_edge in {"true", "false"}:
        values["selected_edge"] = selected_edge
    if isinstance(selected_nodes, list) and all(
        isinstance(item, str) for item in selected_nodes
    ):
        values["selected_nodes"] = list(selected_nodes)
    statement = update(Attempt).where(
        Attempt.id == attempt_id,
        Attempt.read_only.is_(False),
        Attempt.status == RunStatus.RUNNING,
        Attempt.lease_owner == identity,
    )
    if guard_cancel:
        statement = statement.where(
            Attempt.cancel_requested_at.is_(None),
            Attempt.run_id.in_(
                select(Run.id).where(Run.status == RunStatus.RUNNING)
            ),
        )
    elif allow_cancelled_run:
        statement = statement.where(
            Attempt.run_id.in_(
                select(Run.id).where(
                    Run.status.in_((RunStatus.RUNNING, RunStatus.CANCELLED))
                )
            )
        )
    with get_session_factory()() as session:
        result = session.execute(statement.values(**values))
        if result.rowcount == 1:
            # The winning terminal transition owns exactly one decrement. A
            # lost CAS must not decrement: the winner (or the stale sweep)
            # already did.
            _release_global_slot(session)
        session.commit()
        return result.rowcount == 1


def _cancel_pending(attempt_id: int, identity: str) -> bool:
    """Whether this attempt should end ``cancelled`` rather than success/failed."""
    with get_session_factory()() as session:
        row = session.execute(
            select(
                Attempt.cancel_requested_at,
                Attempt.lease_owner,
                Run.status,
            )
            .join(Run, Run.id == Attempt.run_id)
            .where(Attempt.id == attempt_id)
        ).first()
    if row is None:
        return False
    cancel_at, owner, run_status = row
    if owner != identity:
        return False
    return cancel_at is not None or as_status(run_status) is not RunStatus.RUNNING


def _retry_limit(node: dict | None) -> int:
    """Node retry budget: config ``max_retries``, then the env default, capped at 5."""
    raw = None
    if isinstance(node, dict):
        config = node.get("config")
        if isinstance(config, dict):
            raw = config.get("max_retries")
    if isinstance(raw, bool):
        value = int(raw)
    elif isinstance(raw, int):
        value = raw
    elif isinstance(raw, str) and raw.strip().lstrip("-").isdigit():
        value = int(raw.strip())
    else:
        value = int(get_settings().node_default_max_retries)
    return max(0, min(value, 5))


def _fail_with_retry(attempt_id: int, identity: str, cause: str) -> str | None:
    """Terminalize a failed attempt and queue its retry in one transaction.

    Returns ``"retry"`` when a new queued attempt row was created, or ``None``
    when the caller should take the normal failure path (retries exhausted, a
    cancel won, or the lease is no longer ours). The old failed row stays as
    history; the new row has the same ``attempt_number`` and ``retry_index+1``.
    """
    old_log_path: Path | None = None
    limit = 0
    new_index = 0
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        attempt = session.scalar(
            select(Attempt)
            .where(Attempt.id == attempt_id)
            .with_for_update(skip_locked=True)
        )
        if (
            attempt is None
            or attempt.read_only
            or attempt.node_id is None
            or as_status(attempt.status) is not RunStatus.RUNNING
            or attempt.lease_owner != identity
            or attempt.cancel_requested_at is not None
        ):
            return None
        run = session.get(Run, attempt.run_id)
        if run is None or as_status(run.status) is not RunStatus.RUNNING or not run.node_mode:
            return None
        version = session.get(DagVersion, run.dag_version_id)
        node = node_map(version.definition).get(attempt.node_id) if version is not None else None
        if node is None:
            return None
        old_log_path = attempt_log_file(run.dag_id, run.id, attempt.id)
        limit = _retry_limit(node)
        current_index = int(attempt.retry_index or 0)
        if current_index >= limit:
            # Exhausted: leave the row running so the normal guarded failure
            # path settles it and fail-fast sees one failed current attempt.
            return None
        new_index = current_index + 1
        now = _aware_now()
        result = session.execute(
            update(Attempt)
            .where(
                Attempt.id == attempt.id,
                Attempt.read_only.is_(False),
                Attempt.status == RunStatus.RUNNING,
                Attempt.lease_owner == identity,
            )
            .values(
                status=RunStatus.FAILED,
                failure_cause=cause,
                lease_owner=None,
                lease_expires_at=None,
                heartbeat_at=None,
            )
        )
        if result.rowcount != 1:
            return None
        _release_global_slot(session)
        retry = Attempt(
            run_id=run.id,
            node_id=attempt.node_id,
            attempt_number=attempt.attempt_number,
            retry_index=new_index,
            status=RunStatus.QUEUED,
            read_only=False,
            created_at=utcnow(),
        )
        session.add(retry)
        session.flush()
        retry.log_path = LOG_PATH_TEMPLATE.format(
            dag_id=run.dag_id,
            run_id=run.id,
            attempt_id=retry.id,
        )
        session.execute(
            update(Run).where(Run.id == run.id).values(last_progress_at=now)
        )
        tx.commit()
    if old_log_path is None:
        return "retry"
    append_log(
        old_log_path,
        f"retry {new_index}/{limit} queued",
        level="WARN",
    )
    return "retry"


def _apply_failure(
    attempt_id: int,
    identity: str,
    cause: str,
    *,
    retryable: bool = False,
) -> str:
    """Finish a failed node, letting a concurrent cancel win.

    A transient operator failure with retries left creates a new queued
    attempt row instead of failing the run. Returns ``"retry"``, ``"failed"``,
    ``"cancelled"``, or ``"lost_lease"``.
    """
    if retryable:
        retried = _fail_with_retry(attempt_id, identity, cause)
        if retried is not None:
            return retried
    if _terminal_attempt(
        attempt_id,
        identity,
        RunStatus.FAILED,
        cause,
        guard_cancel=True,
    ):
        return "failed"
    if _cancel_pending(attempt_id, identity):
        _terminal_attempt(attempt_id, identity, RunStatus.CANCELLED, "cancelled")
        return "cancelled"
    return "lost_lease"


def _publish_success(
    attempt_id: int, identity: str, context: _ExecutionContext
) -> bool:
    requested = context.dag_pass or bool(context.node.get("pass_output_to_downstream", False))
    if not requested:
        return True
    text = ""
    if context.log_path.is_file():
        text = context.log_path.read_text(encoding="utf-8", errors="replace")
    try:
        pushed = parse_xcom_log(text)
        typed_pushed = parse_xcom_typed(text)
    except XcomError as exc:
        append_log(context.log_path, exc.reason, level="ERROR")
        return False
    try:
        store_attempt_xcom(
            run_id=context.run_id,
            node_id=context.node_id,
            attempt_id=attempt_id,
            values=pushed,
            typed=typed_pushed,
        )
    except Exception:
        logger.exception("could not store xcom for attempt %s", attempt_id)
        append_log(context.log_path, "xcom store failed", level="ERROR")
        return False
    append_log(
        context.log_path,
        "xcom pushed " + (",".join(sorted(pushed)) if pushed else "none"),
        level="INFO",
    )
    return True


# ---------------------------------------------------------------------------
# Process-group termination
# ---------------------------------------------------------------------------


def terminate_process_group(
    pgid: int,
    grace_seconds: float,
    *,
    process: subprocess.Popen[bytes] | None = None,
) -> None:
    """SIGTERM the whole group, wait out the grace, then SIGKILL it.

    ``pgid`` is the node runner pid because it called ``start_new_session``.
    Operator children stay in that group in node mode, so the signal reaches
    bash/python/ssh descendants too.
    """
    try:
        os.killpg(pgid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass
    deadline = time.monotonic() + max(grace_seconds, 0)
    while time.monotonic() < deadline and _group_alive(pgid):
        time.sleep(0.05)
    try:
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    if process is not None:
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            logger.warning("node runner pid %s did not exit after SIGKILL", pgid)


def _group_alive(pgid: int) -> bool:
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


# ---------------------------------------------------------------------------
# Stale-lease sweep
# ---------------------------------------------------------------------------


def recover_stale_nodes(actor: str = "worker") -> list[int]:
    """Fail running node attempts whose lease expired; then finalize runs.

    There is no automatic requeue. A running attempt on an already terminal run
    is promoted to that terminal status instead of failed.
    """
    now = _aware_now()
    touched: set[int] = set()
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        rows = session.scalars(
            select(Attempt)
            .where(
                Attempt.status == RunStatus.RUNNING,
                Attempt.read_only.is_(False),
                Attempt.node_id.is_not(None),
                # Only node-mode claims carry a lease. A legacy sequential
                # running attempt has no lease and must not be swept.
                Attempt.lease_owner.is_not(None),
            )
            .with_for_update(skip_locked=True)
        ).all()
        for attempt in rows:
            expiry = _aware(attempt.lease_expires_at)
            if expiry is not None and expiry > now:
                continue
            run = session.get(Run, attempt.run_id)
            if run is None:
                continue
            if as_status(run.status) is RunStatus.RUNNING:
                released = session.execute(
                    update(Attempt)
                    .where(Attempt.id == attempt.id, Attempt.status == RunStatus.RUNNING)
                    .values(
                        status=RunStatus.FAILED,
                        failure_cause="stale_lease",
                        lease_owner=None,
                        lease_expires_at=None,
                        heartbeat_at=None,
                    )
                )
                if released.rowcount == 1:
                    _release_global_slot(session)
                touched.add(run.id)
            elif as_status(run.status) is RunStatus.CANCELLED:
                released = session.execute(
                    update(Attempt)
                    .where(Attempt.id == attempt.id, Attempt.status == RunStatus.RUNNING)
                    .values(
                        status=RunStatus.CANCELLED,
                        failure_cause="cancelled",
                        lease_owner=None,
                        lease_expires_at=None,
                        heartbeat_at=None,
                    )
                )
                if released.rowcount == 1:
                    _release_global_slot(session)
            else:
                released = session.execute(
                    update(Attempt)
                    .where(Attempt.id == attempt.id, Attempt.status == RunStatus.RUNNING)
                    .values(
                        status=RunStatus.FAILED,
                        failure_cause="stale_lease",
                        lease_owner=None,
                        lease_expires_at=None,
                        heartbeat_at=None,
                    )
                )
                if released.rowcount == 1:
                    _release_global_slot(session)
        tx.commit()
    for run_id in sorted(touched):
        finalize_run_if_done(run_id)
    if touched:
        logger.info("stale node leases failed for runs %s", sorted(touched))
    return sorted(touched)


# ---------------------------------------------------------------------------
# Finalizer and completion sweep
# ---------------------------------------------------------------------------


def finalize_run_if_done(run_id: int) -> str | None:
    """Advance a node-mode run once its current attempt graph is terminal.

    A failed run is finalised as soon as one current attempt has failed, even
    while siblings still run. That same transaction is the fail-fast signal:
    queued work becomes ``cancelled`` and every running sibling gets
    ``cancel_requested_at``, which its slot notices within one cancel poll and
    turns into a process-group kill.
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
            _prune_unreachable(session, run, version.definition)
            current = _current_attempts(session, run.id)
            decisions = _decisions_from(current, version.definition)
            reachable = reachable_node_ids(version.definition, decisions)
            considered = (
                [attempt for node_id, attempt in current.items() if node_id in reachable]
                if reachable is not None
                else []
            )
            target, detail = _decide(
                session, run, considered, reachable, version.definition
            )
            if target is None:
                tx.commit()
                return None
            running_left = _running_executable_count(session, run.id)
        now = utcnow()
        session.execute(
            update(Attempt)
            .where(
                Attempt.run_id == run.id,
                Attempt.read_only.is_(False),
                Attempt.node_id.is_not(None),
                Attempt.status == RunStatus.QUEUED,
            )
            .values(status=RunStatus.CANCELLED)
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
                    Attempt.status == RunStatus.RUNNING,
                )
                .values(cancel_requested_at=utcnow())
            )
        result = session.execute(
            update(Run)
            .where(Run.id == run.id, Run.status == RunStatus.RUNNING)
            .values(
                status=target,
                finished_at=now,
                last_progress_at=_aware_now(),
            )
        )
        if result.rowcount != 1:
            tx.rollback()
            return None
        session.execute(
            update(Attempt)
            .where(
                Attempt.run_id == run.id,
                Attempt.read_only.is_(False),
                Attempt.node_id.is_(None),
                Attempt.status.in_((RunStatus.QUEUED, RunStatus.RUNNING)),
            )
            .values(status=target)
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
                "attempt_ids": [a.id for a in _current_attempts(session, run.id).values()],
            },
        )
        dag_id = run.dag_id
        tx.commit()
    if running_left == 0:
        remove_run_directory(dag_id, run_id)
    return target.value


def _decide(
    session: Session,
    run: Run,
    considered: list[Attempt],
    reachable: set[str] | None,
    definition: object,
) -> tuple[RunStatus | None, dict[str, object]]:
    if reachable is None:
        return RunStatus.FAILED, {"cause": "malformed_definition"}
    if not considered:
        return None, {}
    statuses = {as_status(attempt.status) for attempt in considered}
    failed = next(
        (attempt for attempt in considered if as_status(attempt.status) is RunStatus.FAILED),
        None,
    )
    stalled = _stalled(session, run)
    if failed is not None:
        # Fail-fast survives unless an ``all_done`` tail still has to run.
        # In that case only the tail and its ancestors stay alive; every other
        # queued node is cancelled and every other running sibling gets the
        # normal cancel request. The run still ends failed.
        keep = _all_done_keep(considered, definition)
        if keep:
            _cancel_unless_kept(session, run, considered, keep)
            return None, {}
        return RunStatus.FAILED, {
            "cause": failed.failure_cause or "operator_failed",
            "node_id": failed.node_id,
        }
    if all(as_status(attempt.status) is RunStatus.SUCCESS for attempt in considered):
        return RunStatus.SUCCESS, {}
    if RunStatus.RUNNING in statuses:
        return None, {}
    if RunStatus.QUEUED in statuses:
        if ready_attempt_ids(session, run_id=run.id):
            return None, {}
        if stalled:
            return RunStatus.FAILED, {"cause": "no_ready_nodes"}
        return None, {}
    # Cancelled nodes from a branch or trigger rule are a normal terminal
    # state, not a failure: the reachable graph has no work left.
    return RunStatus.SUCCESS, {}


def _all_done_keep(considered: list[Attempt], definition: object) -> set[str]:
    """Queued or running ``all_done`` nodes plus their ancestors and tail.

    After a failure, these are the only nodes that may still do useful work.
    A cleanup node must stay protected from the moment it is queued and for
    its whole run: a sibling's terminal transition triggers another finalize,
    and re-deriving the set from queued nodes only would cancel the cleanup
    mid-flight. An absent set means the run can fail immediately and kill every
    sibling, preserving the engine's fail-fast path.
    """
    nodes = node_map(definition)
    keep: set[str] = {
        attempt.node_id
        for attempt in considered
        if attempt.node_id
        and as_status(attempt.status) in (RunStatus.QUEUED, RunStatus.RUNNING)
        and trigger_rule_of(nodes.get(attempt.node_id, {})) == "all_done"
    }
    seeds = set(keep)
    # Ancestors must finish before the tail can run.
    stack = list(seeds)
    while stack:
        node_id = stack.pop()
        for parent in direct_parents(definition, node_id):
            if parent not in keep:
                keep.add(parent)
                stack.append(parent)
    # Descendants are the tail's own continuation.
    stack = list(seeds)
    while stack:
        node_id = stack.pop()
        for child in direct_downstream(definition, node_id):
            if child not in keep:
                keep.add(child)
                stack.append(child)
    return keep


def _cancel_unless_kept(
    session: Session,
    run: Run,
    considered: list[Attempt],
    keep: set[str],
) -> None:
    """Trim a failed run down to its ``all_done`` tail and that tail's ancestors."""
    for attempt in considered:
        node_id = attempt.node_id or ""
        if not node_id or node_id in keep:
            continue
        status = as_status(attempt.status)
        if status is RunStatus.QUEUED:
            result = session.execute(
                update(Attempt)
                .where(
                    Attempt.id == attempt.id,
                    Attempt.read_only.is_(False),
                    Attempt.status == RunStatus.QUEUED,
                )
                .values(status=RunStatus.CANCELLED)
            )
            if result.rowcount == 1:
                append_log(
                    attempt_log_file(run.dag_id, run.id, attempt.id),
                    "cancelled: fail-fast after an upstream failure",
                    level="INFO",
                )
        elif status is RunStatus.RUNNING:
            session.execute(
                update(Attempt)
                .where(
                    Attempt.id == attempt.id,
                    Attempt.read_only.is_(False),
                    Attempt.status == RunStatus.RUNNING,
                    Attempt.cancel_requested_at.is_(None),
                )
                .values(cancel_requested_at=utcnow())
            )


def _stalled(session: Session, run: Run) -> bool:
    ready = ready_attempt_ids(session, run_id=run.id)
    if ready:
        return False
    stall = get_settings().node_run_stall_seconds
    last = _naive(run.last_progress_at)
    return last is not None and utcnow() - last >= timedelta(seconds=stall)


def finalize_completed_node_runs(limit: int = 50) -> list[int]:
    """Completion sweep: finalize idle node runs and clean terminal placeholders."""
    with get_session_factory()() as session:
        candidates = list(
            session.scalars(
                select(Run.id)
                .where(Run.status == RunStatus.RUNNING, Run.node_mode.is_(True))
                .order_by(Run.id.asc())
                .limit(limit)
            ).all()
        )
    changed: list[int] = []
    for run_id in candidates:
        with get_session_factory()() as session:
            running = _running_executable_count(session, run_id)
        if running:
            continue
        status = finalize_run_if_done(run_id)
        if status is not None:
            changed.append(run_id)
    _cleanup_terminal_node_runs(limit=limit)
    return changed


def _cleanup_terminal_node_runs(limit: int = 50) -> None:
    with get_session_factory()() as session:
        rows = session.execute(
            select(Run.id, Run.status, Run.dag_id)
            .where(Run.status.in_(tuple(_TERMINAL)), Run.node_mode.is_(True))
            .order_by(Run.id.asc())
            .limit(limit)
        ).all()
    for run_id, status, dag_id in rows:
        with get_session_factory()() as session:
            running = _running_executable_count(session, run_id)
            if running:
                continue
            session.execute(
                update(Attempt)
                .where(
                    Attempt.run_id == run_id,
                    Attempt.read_only.is_(False),
                    Attempt.node_id.is_(None),
                    Attempt.status.in_((RunStatus.QUEUED, RunStatus.RUNNING)),
                )
                .values(status=status)
            )
            session.commit()
        remove_run_directory(dag_id, run_id)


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
            Attempt.status.in_((RunStatus.QUEUED, RunStatus.RUNNING)),
        )
        .values(status=RunStatus.CANCELLED)
    )
    session.execute(
        update(Attempt)
        .where(
            Attempt.run_id == run.id,
            Attempt.read_only.is_(False),
            Attempt.node_id.is_not(None),
            Attempt.status == RunStatus.QUEUED,
        )
        .values(status=RunStatus.CANCELLED)
    )
    session.execute(
        update(Attempt)
        .where(
            Attempt.run_id == run.id,
            Attempt.read_only.is_(False),
            Attempt.node_id.is_not(None),
            Attempt.status == RunStatus.RUNNING,
        )
        .values(cancel_requested_at=_aware_now())
    )
    session.flush()
    session.expire_all()
    fresh = session.get(Run, run.id)
    if fresh is None:
        raise RunNotFound(run.id)
    return fresh


# ---------------------------------------------------------------------------
# Worker tick
# ---------------------------------------------------------------------------


def node_tick(worker_id: str | None = None) -> int | None:
    """One node-mode maintenance pass with ``WORKER_NODE_SLOTS`` slots.

    Activates queued node runs, evaluates ready control nodes inline, then
    keeps up to ``WORKER_NODE_SLOTS`` executable node groups running in
    parallel. A slot claims the next ready node (any run) when it frees, so
    independent nodes of one DAG overlap and a wide DAG cannot exceed the
    per-run or global cap. The call returns after no ready or owned node is
    left, which keeps ``poll_once`` and ``--once`` deterministic; the long
    operator itself still blocks this worker's later polls, exactly as a
    saturated slot pool does in the ADR.

    ``worker_id`` is for tests that simulate more than one worker; production
    uses this process's identity.
    """
    identity = current_worker_id() if worker_id is None else worker_id
    slots = max(1, int(get_settings().worker_node_slots))
    try:
        # A crashed worker can leave the advisory counter high; reconcile before
        # claiming so capacity is never permanently lost.
        reconcile_runtime_counter()
    except Exception:
        logger.exception("runtime counter reconciliation failed")
    started: int | None = None
    for _ in range(slots):
        activated = activate_queued_node_run(identity)
        if activated is None:
            break
        if started is None:
            started = activated
    last: int | None = started
    attempted: set[int] = set()
    pending: set[Future[str]] = set()
    with ThreadPoolExecutor(
        max_workers=slots,
        thread_name_prefix="node-slot",
    ) as executor:
        while True:
            evaluate_ready_control_nodes()
            while len(pending) < slots:
                attempt_id = _next_owned_running(attempted, identity)
                if attempt_id is None:
                    attempt_id = claim_next_ready_executable_node(identity)
                if attempt_id is None:
                    break
                attempted.add(attempt_id)
                last = attempt_id
                pending.add(executor.submit(execute_claimed_node, attempt_id, identity))
            if not pending:
                break
            done, pending = wait(pending, return_when=FIRST_COMPLETED)
            for future in done:
                try:
                    future.result()
                except Exception:
                    logger.exception("node slot failed")
            evaluate_ready_control_nodes()
    finalize_completed_node_runs()
    try:
        reconcile_runtime_counter()
    except Exception:
        logger.exception("runtime counter reconciliation failed")
    return last


# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------


def _touch_run_progress(run_id: int) -> None:
    if not run_id:
        return
    with get_session_factory()() as session:
        session.execute(
            update(Run).where(Run.id == run_id).values(last_progress_at=_aware_now())
        )
        session.commit()


def _finalize_quietly(run_id: int) -> None:
    if not run_id:
        return
    try:
        finalize_run_if_done(run_id)
    except Exception:
        logger.exception("finalize failed for node run %s", run_id)


def _ready_with_operator(session: Session) -> list[tuple[int, str]]:
    """Ready attempt ids paired with their operator, oldest first."""
    ids = ready_attempt_ids(session)
    if not ids:
        return []
    attempts = session.scalars(select(Attempt).where(Attempt.id.in_(ids))).all()
    by_id = {attempt.id: attempt for attempt in attempts}
    run_ids = {attempt.run_id for attempt in attempts}
    runs = {
        run.id: run
        for run in session.scalars(select(Run).where(Run.id.in_(run_ids))).all()
    }
    version_ids = {run.dag_version_id for run in runs.values()}
    versions = {
        version.id: version
        for version in session.scalars(
            select(DagVersion).where(DagVersion.id.in_(version_ids))
        ).all()
    }
    result: list[tuple[int, str]] = []
    for attempt_id in ids:
        attempt = by_id.get(attempt_id)
        if attempt is None or attempt.node_id is None:
            continue
        run = runs.get(attempt.run_id)
        if run is None:
            continue
        version = versions.get(run.dag_version_id)
        if version is None:
            continue
        operator = operator_map(version.definition).get(attempt.node_id, "")
        if operator in _CONTROL:
            result.append((attempt_id, operator))
        else:
            result.append((attempt_id, ""))
    return result


def _current_attempts(session: Session, run_id: int) -> dict[str, Attempt]:
    rows = session.scalars(
        select(Attempt).where(
            Attempt.run_id == run_id,
            Attempt.read_only.is_(False),
            Attempt.node_id.is_not(None),
        )
    ).all()
    best: dict[str, Attempt] = {}
    for attempt in rows:
        key = (attempt.attempt_number or 0, attempt.retry_index or 0)
        current = best.get(attempt.node_id or "")
        if current is None:
            best[attempt.node_id or ""] = attempt
            continue
        if key > (current.attempt_number or 0, current.retry_index or 0):
            best[attempt.node_id or ""] = attempt
    return best


def _decisions_from(
    current: Mapping[str, Attempt], definition: object
) -> dict[str, str | list[str]]:
    operators = operator_map(definition)
    decisions: dict[str, str | list[str]] = {}
    for node_id, attempt in current.items():
        operator = operators.get(node_id)
        if operator == BRANCH_OPERATOR:
            if attempt.selected_edge in {"true", "false"}:
                decisions[node_id] = attempt.selected_edge
            continue
        if operator == PYTHON_BRANCH_OPERATOR and isinstance(
            attempt.selected_nodes, list
        ):
            decisions[node_id] = [
                item for item in attempt.selected_nodes if isinstance(item, str)
            ]
    return decisions


def _decisions(
    session: Session, run_id: int, definition: object
) -> dict[str, str | list[str]]:
    return _decisions_from(_current_attempts(session, run_id), definition)


def _prune_after_python_branch(run_id: int, definition: object) -> None:
    """Cancel queued work excluded by a just-finished Python Branch."""
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        if run is None:
            return
        _prune_unreachable(session, run, definition)
        session.commit()
