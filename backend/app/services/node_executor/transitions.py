"""Terminal transitions, retries, and XCom publication for one attempt."""

from __future__ import annotations

import logging
from datetime import timedelta
from pathlib import Path
from typing import TYPE_CHECKING

from sqlalchemy import func, select, update

from app.config import get_settings
from app.database import get_session_factory, immediate_transaction
from app.models.attempt import LOG_PATH_TEMPLATE, Attempt, AttemptStatus
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.graph import node_map
from app.services.retry_policy import compute_retry_delay_seconds, node_retry_limit
from app.services.lifecycle import as_attempt_status, as_status, utcnow
from app.services.logs import (
    append_log,
    attempt_error_summary,
    attempt_log_file,
    bounded_error_summary,
)
from app.services.xcom import XcomError, parse_xcom_log, parse_xcom_typed
from app.services.xcom_store import store_attempt_xcom

from ._lookup import facade

if TYPE_CHECKING:
    from .execution import _ExecutionContext

logger = logging.getLogger("task_orchestrator.worker")


def _terminal_attempt(
    attempt_id: int,
    identity: str,
    target: RunStatus | AttemptStatus,
    cause: str | None,
    *,
    selected_edge: object = None,
    selected_nodes: object = None,
    guard_cancel: bool = False,
    allow_cancelled_run: bool = False,
) -> bool:
    """Lease-guarded terminal transition.

    ``guard_cancel=True`` makes a failure or skip lose the race to a cancel
    that landed while the node was finishing. ``allow_cancelled_run=True`` is
    the success path: a node that already finished execution may settle
    ``success`` while the run is cancelled, but a failed run still cannot
    receive a success.
    """
    target_value = target.value
    now = utcnow()
    values: dict[str, object] = {
        "status": AttemptStatus(target_value),
        "failure_cause": cause,
        "lease_owner": None,
        "lease_expires_at": None,
        "heartbeat_at": None,
        "reschedule_at": None,
        "finished_at": now,
        "started_at": func.coalesce(Attempt.started_at, now),
    }
    if target_value in {"failed", "cancelled"}:
        values["error_summary"] = bounded_error_summary(cause or target_value)
    elif target_value in {"success", "skipped"}:
        values["error_summary"] = None
    if target_value in {"cancelled", "skipped"}:
        values["sensor_state"] = None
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
        if target_value in {"failed", "cancelled"}:
            # The operator writes its own failure line before calling this, so
            # the log tail is the best summary; the engine cause is the floor.
            attempt_row = session.execute(
                select(Attempt.run_id).where(Attempt.id == attempt_id)
            ).first()
            if attempt_row is not None:
                run = session.get(Run, attempt_row.run_id)
                if run is not None:
                    values["error_summary"] = attempt_error_summary(
                        run.dag_id,
                        run.id,
                        attempt_id,
                        fallback=cause or target_value,
                    )
        result = session.execute(statement.values(**values))
        if result.rowcount == 1:
            # The winning terminal transition owns exactly one decrement. A
            # lost CAS must not decrement: the winner (or the stale sweep)
            # already did.
            facade("_release_global_slot")(session)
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
    return node_retry_limit(node)


def _fail_with_retry(attempt_id: int, identity: str, cause: str) -> str | None:
    """Terminalize a failed attempt and queue its retry in one transaction.

    Returns ``"retry"`` when a new queued attempt row was created, or ``None``
    when the caller should take the normal failure path (retries exhausted, a
    cancel won, or the lease is no longer ours). The old failed row stays as
    history; the new row has the same ``attempt_number`` and ``retry_index+1``.
    """
    old_log_path: Path | None = None
    retry_log_path: Path | None = None
    limit = 0
    new_index = 0
    delay = 0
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
            or as_attempt_status(attempt.status) is not AttemptStatus.RUNNING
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
        limit = facade("_retry_limit")(node)
        current_index = int(attempt.retry_index or 0)
        if current_index >= limit:
            # Exhausted: leave the row running so the normal guarded failure
            # path settles it and fail-fast sees one failed current attempt.
            return None
        new_index = current_index + 1
        delay = compute_retry_delay_seconds(node, new_index)
        now = facade("_aware_now")()
        result = session.execute(
            update(Attempt)
            .where(
                Attempt.id == attempt.id,
                Attempt.read_only.is_(False),
                Attempt.status == RunStatus.RUNNING,
                Attempt.lease_owner == identity,
            )
            .values(
                status=AttemptStatus.FAILED,
                failure_cause=cause,
                started_at=func.coalesce(Attempt.started_at, attempt.first_started_at, now),
                finished_at=now,
                error_summary=attempt_error_summary(
                    run.dag_id, run.id, attempt.id, fallback=cause
                ),
                lease_owner=None,
                lease_expires_at=None,
                heartbeat_at=None,
                reschedule_at=None,
            )
        )
        if result.rowcount != 1:
            return None
        facade("_release_global_slot")(session)
        delayed = delay > 0
        retry = Attempt(
            run_id=run.id,
            node_id=attempt.node_id,
            attempt_number=attempt.attempt_number,
            retry_index=new_index,
            status=AttemptStatus.RESCHEDULED if delayed else AttemptStatus.QUEUED,
            read_only=False,
            created_at=utcnow(),
            reschedule_at=now + timedelta(seconds=delay) if delayed else None,
            sensor_state=(
                {
                    "kind": "retry_backoff",
                    "summary": (
                        f"Waiting {delay}s before retry {new_index + 1}/{limit + 1}"
                    ),
                }
                if delayed
                else None
            ),
        )
        session.add(retry)
        session.flush()
        retry.log_path = LOG_PATH_TEMPLATE.format(
            dag_id=run.dag_id,
            run_id=run.id,
            attempt_id=retry.id,
        )
        retry_log_path = attempt_log_file(run.dag_id, run.id, retry.id)
        session.execute(
            update(Run).where(Run.id == run.id).values(last_progress_at=now)
        )
        tx.commit()
    if old_log_path is None:
        return "retry"
    if delay > 0:
        append_log(
            old_log_path,
            f"retry {new_index}/{limit} scheduled after {delay}s retry delay",
            level="WARN",
        )
        if retry_log_path is not None:
            append_log(
                retry_log_path,
                f"Waiting {delay}s before retry {new_index + 1}/{limit + 1}",
                level="INFO",
            )
    else:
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
        retried = facade("_fail_with_retry")(attempt_id, identity, cause)
        if retried is not None:
            return retried
    if facade("_terminal_attempt")(
        attempt_id,
        identity,
        RunStatus.FAILED,
        cause,
        guard_cancel=True,
    ):
        return "failed"
    if facade("_cancel_pending")(attempt_id, identity):
        facade("_terminal_attempt")(attempt_id, identity, RunStatus.CANCELLED, "cancelled")
        return "cancelled"
    return "lost_lease"


def _apply_skip(attempt_id: int, identity: str, cause: str | None = None) -> str:
    """Finish a skipped node, letting a concurrent cancel win the race."""
    if facade("_terminal_attempt")(
        attempt_id,
        identity,
        AttemptStatus.SKIPPED,
        cause,
        guard_cancel=True,
    ):
        return "skipped"
    if facade("_cancel_pending")(attempt_id, identity):
        facade("_terminal_attempt")(attempt_id, identity, RunStatus.CANCELLED, "cancelled")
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
