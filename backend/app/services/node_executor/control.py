"""Inline evaluation of ready control nodes (``start``, ``branch``, ``empty``)."""

from __future__ import annotations

import logging

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.services.graph import (
    BRANCH_OPERATOR,
    EMPTY_OPERATOR,
    START_OPERATOR,
    direct_parents,
    node_map,
    operator_map,
    outgoing_labels,
    reachable_node_ids,
)
from app.database import get_session_factory, immediate_transaction
from app.models.attempt import Attempt
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.lifecycle import as_status
from app.services.logs import append_log, attempt_log_file
from app.services.operators.branch import run_branch
from app.services.operators.log_text import failed_message, started_message
from app.services.operators.types import OperatorOutcome
from app.services.trigger_rules import cancelled_by_rule, trigger_rule_of
from app.services.xcom_store import load_run_xcom

from ._lookup import facade
from .common import _CONTROL

logger = logging.getLogger("task_orchestrator.worker")


def evaluate_ready_control_nodes(limit: int = 100) -> int:
    """Evaluate every ready ``start``/``branch``/``empty`` attempt inline.

    No child process, slot, lease, heartbeat, timeout, or global counter is
    involved. Returns how many attempts this call terminalized successfully.
    """
    done = 0
    for _ in range(limit):
        candidate = facade("_next_ready_of_class")(_CONTROL)
        if candidate is None:
            break
        if facade("_evaluate_control")(candidate):
            done += 1
    return done


def _next_ready_of_class(wanted: frozenset[str]) -> int | None:
    with get_session_factory()() as session:
        for attempt_id, operator in facade("_ready_with_operator")(session):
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
        elif operator == EMPTY_OPERATOR:
            append_log(log_path, started_message(EMPTY_OPERATOR), level="INFO")
            append_log(log_path, "running empty", level="INFO")
            append_log(log_path, "empty completed", level="INFO")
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
            facade("_prune_unreachable")(session, run, definition)
        tx.commit()
    # Progress is touched after the attempt transaction commits so the control
    # lane never holds an attempt lock while waiting for the run row (claim and
    # finalizer lock run → attempt).
    if run_id is not None:
        facade("_touch_run_progress")(run_id)
        if target is RunStatus.FAILED:
            # A failed branch has no child process, but running executable
            # siblings must still be stopped: the finalizer writes their
            # cancel_requested_at and fails the run immediately.
            facade("_finalize_quietly")(run_id)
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
    decisions = facade("_decisions")(session, run.id, definition)
    reachable = reachable_node_ids(definition, decisions)
    if reachable is None:
        return
    nodes = node_map(definition)
    changed = True
    while changed:
        changed = False
        current = facade("_current_attempts")(session, run.id)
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



def _prune_after_python_branch(run_id: int, definition: object) -> None:
    """Cancel queued work excluded by a just-finished Python Branch."""
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        if run is None:
            return
        facade("_prune_unreachable")(session, run, definition)
        session.commit()
