"""Trigger Task operator: queue another task's active published run.

``trigger_task`` runs on the lightweight node-mode control lane. The first
evaluation queues a formal child run through the normal trigger lock (so the
target task's concurrency cap and ``trigger`` audit apply), stores the child
run id in the attempt's ``sensor_state``, and either succeeds immediately or
parks the attempt as ``rescheduled`` until the child reaches a terminal state.

The control-lane entry point lives in
``app.services.operators.trigger_task`` for parsing, preview, and the legacy
sequential executor, while ``app.services.node_executor.control`` drives the
inline node-mode path. Every trigger is guarded by:

* a self-trigger refusal;
* a depth check (``parent_run.trigger_depth + 1 <= MAX_TRIGGER_DEPTH``);
* runtime authorization for the root run's actor (``task.trigger``);
* an active published target version check;
* a bounded ``sensor_state`` that records the child id so a later poke never
  queues a duplicate child run.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from sqlalchemy.orm import Session

from app.database import get_session_factory, immediate_transaction
from app.errors import (
    ConcurrencyConflict,
    DagNotFound,
    DagVersionArchived,
    DagVersionMissing,
    DagVersionNotPublished,
    EmptyGraph,
    InputsRejected,
    InputSchemaInvalid,
    TaskDisabled,
)
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run
from app.services.audit_log import TRIGGER_REJECTED, append_audit
from app.services.lifecycle import status_value
from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    failed_message,
    refused,
    running_message,
    started_message,
    truncate_log_text,
)
from app.services.operators.types import OperatorOutcome
from app.services.reschedule import aware, remaining_timeout
from app.services.run_inputs import accept_inputs
from app.services.xcom import XcomError, xcom_line

OPERATOR = "trigger_task"
MAX_TRIGGER_DEPTH = 5
DEFAULT_POKE_INTERVAL_SECONDS = 15
MIN_POKE_INTERVAL_SECONDS = 5
MAX_POKE_INTERVAL_SECONDS = 3600
ON_CONFLICT_VALUES = ("fail", "wait")
DEFAULT_ON_CONFLICT = "fail"
WAIT_TIMEOUT_STATUSES = ("failed", "cancelled")


class TriggerTaskRejected(Exception):
    """The config cannot represent a trigger_task call."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class Spec:
    target_dag_id: int
    inputs: dict[str, object]
    wait_for_completion: bool
    poke_interval_seconds: float
    on_conflict: str
    propagate_failure: bool


def parse_spec(config: dict, *, allow_templates: bool = False) -> Spec:
    target = _task_id(config.get("target_dag_id"))
    inputs = _inputs(config.get("inputs"), allow_templates=allow_templates)
    wait = config.get("wait_for_completion", True)
    if not isinstance(wait, bool):
        raise TriggerTaskRejected("wait_for_completion must be true or false")
    propagate = config.get("propagate_failure", True)
    if not isinstance(propagate, bool):
        raise TriggerTaskRejected("propagate_failure must be true or false")
    on_conflict = config.get("on_conflict", DEFAULT_ON_CONFLICT)
    if on_conflict not in ON_CONFLICT_VALUES:
        raise TriggerTaskRejected("on_conflict must be fail or wait")
    interval = _interval(config.get("poke_interval_seconds"))
    return Spec(
        target_dag_id=target,
        inputs=inputs,
        wait_for_completion=wait,
        poke_interval_seconds=interval,
        on_conflict=on_conflict,
        propagate_failure=propagate,
    )


def xcom_payload(child_run_id: int, target_dag_id: int, child_status: str) -> dict[str, str]:
    return {
        "child_run_id": str(child_run_id),
        "target_dag_id": str(target_dag_id),
        "child_status": child_status,
    }


def check(config: dict, _env: CheckEnv) -> str | None:
    """Static config check used by dry-run and operator catalog validation."""
    try:
        spec = parse_spec(config, allow_templates=True)
    except TriggerTaskRejected as exc:
        return f"{OPERATOR}: {truncate_log_text(exc.reason)}"
    from app.services.trigger import resolve_active_version

    with get_session_factory()() as session:
        target = session.get(Dag, spec.target_dag_id)
        if target is None:
            return f"{OPERATOR}: target task not found"
        if not target.is_enabled:
            return f"{OPERATOR}: Target task is disabled"
        if resolve_active_version(session, target) is None:
            return (
                f"{OPERATOR}: target task {spec.target_dag_id} has no active "
                "published version"
            )
    return None


def validate_target(
    session: Session,
    spec: Spec,
    parent_run: Run | None,
    *,
    require_trigger_access: bool = True,
) -> tuple[str | None, Dag | None, DagVersion | None]:
    """Validate everything except rendered-input schema compatibility."""
    if parent_run is not None and spec.target_dag_id == parent_run.dag_id:
        return "a task cannot trigger itself", None, None
    depth = (int(parent_run.trigger_depth or 0) if parent_run is not None else 0) + 1
    if depth > MAX_TRIGGER_DEPTH:
        return (
            f"trigger_depth_exceeded: maximum trigger depth {MAX_TRIGGER_DEPTH} reached",
            None,
            None,
        )
    from app.services.trigger import resolve_active_version

    target = session.get(Dag, spec.target_dag_id)
    if target is None:
        return f"target task {spec.target_dag_id} not found", None, None
    if parent_run is not None and require_trigger_access:
        from app.services.external_task_refs import run_trigger_access

        if not run_trigger_access(session, parent_run, spec.target_dag_id):
            return "target task is not triggerable by this run's actor", target, None
    if not target.is_enabled:
        return "Target task is disabled", target, None
    active = resolve_active_version(session, target)
    if active is None:
        return (
            f"target task {spec.target_dag_id} has no active published version",
            target,
            None,
        )
    return None, target, active


def inputs_problem(active: DagVersion, spec: Spec) -> str | None:
    """Validate rendered inputs against the target active version schema."""
    try:
        accept_inputs(active.definition, spec.inputs, try_node_id=None)
    except InputsRejected as exc:
        first = exc.errors[0]
        field = first.field or "inputs"
        return f"target inputs rejected: {field}: {first.message}"
    except InputSchemaInvalid as exc:
        return f"target inputs rejected: {exc}"
    return None


def trigger_child(
    session: Session,
    parent_run: Run,
    spec: Spec,
    *,
    audit_conflict: bool = True,
) -> tuple[int | None, str | None]:
    """Queue the child run inside the caller's transaction.

    Raises ``ConcurrencyConflict`` when the target is at its concurrency cap
    so the caller can either fail or park and retry. Every other refusal is
    returned as a clean reason string.
    """
    from app.services.trigger import trigger_locked_run

    problem, target, active = validate_target(session, spec, parent_run)
    if problem is not None or target is None or active is None:
        if problem == "Target task is disabled":
            append_audit(
                session,
                actor=f"task:{parent_run.dag_id}:run:{parent_run.id}",
                action=TRIGGER_REJECTED,
                resource_type="dag",
                resource_id=str(target.id if target is not None else spec.target_dag_id),
                detail={
                    "reason": "task_disabled",
                    "parent_run_id": parent_run.id,
                },
            )
        return None, problem or "target task cannot be triggered"
    triggered_by = f"task:{parent_run.dag_id}:run:{parent_run.id}"
    try:
        payload = trigger_locked_run(
            session,
            target.id,
            triggered_by,
            dag_version_id=active.id,
            inputs=spec.inputs,
            parent_run_id=parent_run.id,
            trigger_depth=int(parent_run.trigger_depth or 0) + 1,
            audit_conflict=audit_conflict,
        )
    except ConcurrencyConflict:
        raise
    except TaskDisabled:
        # The target was disabled between validation and the trigger lock.
        # ``trigger_locked_run`` already appended ``trigger_rejected``.
        return None, "Target task is disabled"
    except InputsRejected as exc:
        first = exc.errors[0]
        field = first.field or "inputs"
        return None, f"target inputs rejected: {field}: {first.message}"
    except InputSchemaInvalid as exc:
        return None, f"target inputs rejected: {exc}"
    except (DagNotFound, DagVersionMissing, DagVersionArchived, DagVersionNotPublished, EmptyGraph) as exc:
        return None, f"target task cannot be triggered: {exc}"
    return int(payload["id"]), None


def dry_run_preview(
    config: dict,
    *,
    run_id: int | None,
    log_path: Path,
) -> str | None:
    """Validate one dry-run trigger and log the preview line."""
    try:
        spec = parse_spec(config, allow_templates=True)
    except TriggerTaskRejected as exc:
        return exc.reason
    with get_session_factory()() as session:
        parent = session.get(Run, run_id) if run_id is not None else None
        problem, target, active = validate_target(
            session, spec, parent, require_trigger_access=True
        )
        if problem is not None or target is None or active is None:
            return problem or "target task cannot be triggered"
        if not _has_template(config.get("inputs")):
            # With no unresolved template, dry-run can check the target's
            # input schema exactly; debug and try-run validate after rendering.
            problem = inputs_problem(active, spec)
            if problem is not None:
                return problem
        append_log(
            log_path,
            f"debug/dry-run preview: would trigger task {target.name} ({target.id})",
            level="INFO",
        )
    return None


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    """Run in the legacy sequential executor (debug, try-run, and legacy formal)."""
    try:
        spec = parse_spec(ctx.config)
    except TriggerTaskRejected as exc:
        return refused(ctx.log_path, OPERATOR, exc.reason)
    if ctx.preview:
        return _preview(ctx, spec)
    return _blocking_run(ctx, spec)


def _preview(ctx: AttemptCtx, spec: Spec) -> OperatorOutcome:
    with get_session_factory()() as session:
        parent = session.get(Run, ctx.run_id)
        if parent is None:
            return refused(ctx.log_path, OPERATOR, "parent run not found")
        problem, target, active = validate_target(session, spec, parent)
        if problem is not None or target is None or active is None:
            return refused(ctx.log_path, OPERATOR, problem or "target task cannot be triggered")
        problem = inputs_problem(active, spec)
        if problem is not None:
            return refused(ctx.log_path, OPERATOR, problem)
        name = target.name
        target_id = target.id
    append_log(ctx.log_path, started_message(OPERATOR), level="INFO")
    append_log(
        ctx.log_path,
        running_message(OPERATOR, f"would trigger task {target_id}"),
        level="INFO",
    )
    append_log(
        ctx.log_path,
        f"debug/dry-run preview: would trigger task {name} ({target_id})",
        level="INFO",
    )
    append_log(ctx.log_path, exited_message(OPERATOR, 0, "preview"), level="INFO")
    return OperatorOutcome("success", "preview")


def _blocking_run(ctx: AttemptCtx, spec: Spec) -> OperatorOutcome:
    """Legacy sequential fallback: trigger once and poll without a slot."""
    started = aware(ctx.first_started_at) or datetime.now(timezone.utc)
    append_log(ctx.log_path, started_message(OPERATOR), level="INFO")
    append_log(
        ctx.log_path,
        running_message(OPERATOR, f"triggering task {spec.target_dag_id}"),
        level="INFO",
    )
    child_id: int | None = None
    conflict_audited = False
    while True:
        if ctx.cancel.cancelled:
            append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")
        now = datetime.now(timezone.utc)
        remaining = remaining_timeout(started, ctx.timeout_seconds, now=now)
        if remaining is not None and remaining <= 0:
            append_log(
                ctx.log_path,
                failed_message(OPERATOR, "timeout; deadline reached"),
                level="ERROR",
            )
            return OperatorOutcome("failed", "timeout", retryable=False)
        if child_id is None:
            with immediate_transaction() as tx:
                parent = tx.session.get(Run, ctx.run_id)
                if parent is None:
                    tx.commit()
                    append_log(
                        ctx.log_path,
                        failed_message(OPERATOR, "parent run not found"),
                        level="ERROR",
                    )
                    return OperatorOutcome("failed", "parent run not found", retryable=False)
                try:
                    child_id, problem = trigger_child(
                        tx.session,
                        parent,
                        spec,
                        audit_conflict=not conflict_audited,
                    )
                except ConcurrencyConflict:
                    tx.commit()
                    if spec.on_conflict == "wait":
                        conflict_audited = True
                        wait_for = min(
                            spec.poke_interval_seconds,
                            remaining if remaining is not None else spec.poke_interval_seconds,
                        )
                        if ctx.cancel.wait(max(0.0, wait_for)):
                            append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
                            return OperatorOutcome("cancelled", "cancelled")
                        continue
                    detail = (
                        f"target task {spec.target_dag_id} concurrency limit reached"
                    )
                    append_log(ctx.log_path, failed_message(OPERATOR, detail), level="ERROR")
                    return OperatorOutcome("failed", detail, retryable=False)
                tx.commit()
            if problem is not None or child_id is None:
                reason = problem or "target task cannot be triggered"
                append_log(ctx.log_path, failed_message(OPERATOR, reason), level="ERROR")
                return OperatorOutcome("failed", reason, retryable=False)
            append_log(
                ctx.log_path,
                f"{OPERATOR}: triggered task {spec.target_dag_id} run {child_id}",
                level="INFO",
            )
        with get_session_factory()() as session:
            child = session.get(Run, child_id)
            if child is None:
                append_log(
                    ctx.log_path,
                    failed_message(OPERATOR, f"child run {child_id} not found"),
                    level="ERROR",
                )
                return OperatorOutcome("failed", "child run not found", retryable=False)
            child_status = status_value(child.status)
        payload = xcom_payload(child_id, spec.target_dag_id, child_status)
        if not spec.wait_for_completion or child_status in {"success", "failed", "cancelled"}:
            if (
                spec.wait_for_completion
                and child_status in WAIT_TIMEOUT_STATUSES
                and spec.propagate_failure
            ):
                detail = (
                    f"target task {spec.target_dag_id} run {child_id} ended {child_status}"
                )
                append_log(ctx.log_path, failed_message(OPERATOR, detail), level="ERROR")
                return OperatorOutcome("failed", detail, retryable=False)
            _log_success(ctx.log_path, payload)
            append_log(
                ctx.log_path,
                exited_message(
                    OPERATOR,
                    0,
                    f"triggered task {spec.target_dag_id} run {child_id} ({child_status})",
                ),
                level="INFO",
            )
            return OperatorOutcome("success", "completed")
        wait_for = min(
            spec.poke_interval_seconds,
            remaining if remaining is not None else spec.poke_interval_seconds,
        )
        if ctx.cancel.wait(max(0.0, wait_for)):
            append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")


def _log_success(log_path: Path, payload: dict[str, str]) -> None:
    try:
        append_log(log_path, xcom_line(payload), level="INFO")
    except XcomError as exc:
        append_log(
            log_path,
            f"{OPERATOR} xcom skipped: {truncate_log_text(exc.reason)}",
            level="WARN",
        )


def _has_template(raw: object) -> bool:
    if isinstance(raw, str):
        return "{{" in raw
    if isinstance(raw, dict):
        return any(_has_template(value) for value in raw.values())
    if isinstance(raw, list):
        return any(_has_template(value) for value in raw)
    return False


def _task_id(raw: object) -> int:
    if isinstance(raw, bool) or raw is None:
        raise TriggerTaskRejected("target_dag_id is required")
    if isinstance(raw, str):
        text = raw.strip()
        if text == "":
            raise TriggerTaskRejected("target_dag_id is required")
        if not text.isdigit():
            raise TriggerTaskRejected("target_dag_id must be a task id")
        value = int(text)
    elif isinstance(raw, int):
        value = raw
    elif isinstance(raw, float) and math.isfinite(raw) and raw.is_integer():
        value = int(raw)
    else:
        raise TriggerTaskRejected("target_dag_id must be a task id")
    if value <= 0:
        raise TriggerTaskRejected("target_dag_id must be a task id")
    return value


def _inputs(raw: object, *, allow_templates: bool) -> dict[str, object]:
    if raw is None:
        return {}
    if isinstance(raw, dict):
        return dict(raw)
    if isinstance(raw, str):
        text = raw.strip()
        if text == "":
            return {}
        if allow_templates and "{{" in text:
            # The JSON wrapper may itself contain templates; runtime validates
            # the rendered text strictly.
            return {}
        try:
            parsed = json.loads(text)
        except (TypeError, ValueError) as exc:
            raise TriggerTaskRejected("inputs must be valid JSON object text") from exc
        if not isinstance(parsed, dict):
            raise TriggerTaskRejected("inputs must be a JSON object")
        return parsed
    raise TriggerTaskRejected("inputs must be an object or a JSON object string")


def _interval(raw: object) -> float:
    if raw is None:
        return DEFAULT_POKE_INTERVAL_SECONDS
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise TriggerTaskRejected(
            f"poke_interval_seconds must be a number between {MIN_POKE_INTERVAL_SECONDS} and {MAX_POKE_INTERVAL_SECONDS}"
        )
    value = float(raw)
    if (
        not math.isfinite(value)
        or value < MIN_POKE_INTERVAL_SECONDS
        or value > MAX_POKE_INTERVAL_SECONDS
    ):
        raise TriggerTaskRejected(
            f"poke_interval_seconds must be a number between {MIN_POKE_INTERVAL_SECONDS} and {MAX_POKE_INTERVAL_SECONDS}"
        )
    return value


__all__ = [
    "DEFAULT_ON_CONFLICT",
    "DEFAULT_POKE_INTERVAL_SECONDS",
    "MAX_POKE_INTERVAL_SECONDS",
    "MAX_TRIGGER_DEPTH",
    "MIN_POKE_INTERVAL_SECONDS",
    "ON_CONFLICT_VALUES",
    "OPERATOR",
    "Spec",
    "TriggerTaskRejected",
    "check",
    "dry_run_preview",
    "execute",
    "inputs_problem",
    "parse_spec",
    "trigger_child",
    "validate_target",
    "xcom_payload",
]
