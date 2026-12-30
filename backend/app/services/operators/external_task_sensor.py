"""External task sensor: wait for another task's run or node to reach a state.

The sensor reads TaskOps' own ``runs`` and ``attempts`` tables. In node mode it
is evaluated by the lightweight control lane: no child process, lease,
heartbeat, or executable slot is involved. A pending check parks the attempt as
``rescheduled`` until the next poke. The sequential executor keeps a blocking
loop for compatibility, and a debug/try-run pokes once and reports the
would-be wake.

Three matching modes are supported:

* ``aligned_schedule`` (default) matches the target task's latest formal run
  whose schedule time (or creation time for a manual run) is within
  ``offset_seconds`` +/- ``tolerance_seconds`` of the current run's schedule;
* ``latest_within_window`` matches the target task's newest formal run created
  in the last ``window_seconds``;
* ``exact_run_id`` matches one explicit run id, which may come from a template
  such as ``{{ xcom.upstream.run_id }}``.

``external_node_id`` narrows the check to that node's current attempt; blank
means the whole run status. A target in any ``failed_states`` value fails the
attempt immediately (``retryable=False``) instead of waiting for the timeout.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run
from app.services.external_task_refs import run_target_access
from app.services.graph import node_map
from app.services.heartbeat import current_worker_id, has_other_live_worker
from app.services.lifecycle import status_value
from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    failed_message,
    refused,
    running_message,
    skipped_message,
    started_message,
    truncate_log_text,
)
from app.services.operators.types import OperatorOutcome
from app.services.reschedule import aware, remaining_timeout
from app.services.xcom import XcomError, xcom_line

OPERATOR = "external_task_sensor"
MATCH_MODES = ("aligned_schedule", "latest_within_window", "exact_run_id")
DEFAULT_MATCH_MODE = "aligned_schedule"
RUN_STATES = ("queued", "running", "success", "failed", "cancelled")
ATTEMPT_STATES = RUN_STATES + ("rescheduled",)
DEFAULT_ALLOWED_STATES = ("success",)
DEFAULT_FAILED_STATES = ("failed", "cancelled")
SENSOR_POLL_SECONDS = 5
DEFAULT_POKE_INTERVAL_SECONDS = 30
MIN_POKE_INTERVAL_SECONDS = 5
MAX_POKE_INTERVAL_SECONDS = 86_400
DEFAULT_OFFSET_SECONDS = 0
DEFAULT_TOLERANCE_SECONDS = 300
MAX_TOLERANCE_SECONDS = 86_400
DEFAULT_WINDOW_SECONDS = 86_400
MIN_WINDOW_SECONDS = 60
MAX_WINDOW_SECONDS = 31_536_000
MAX_OFFSET_SECONDS = 31_536_000
_SINGLE_WORKER_DEADLOCK_MESSAGE = (
    "external_task_sensor cannot wait in legacy sequential mode "
    "(NODE_LEVEL_CONCURRENCY=0) with only one live worker; enable node mode "
    "(NODE_LEVEL_CONCURRENCY=1) or run at least two workers"
)


class ExternalSensorRejected(Exception):
    """The config cannot run a bounded external-task wait."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class Spec:
    external_dag_id: int
    external_node_id: str | None
    match_mode: str
    offset_seconds: float
    tolerance_seconds: float
    window_seconds: float
    external_run_id: int | None
    allowed_states: tuple[str, ...]
    failed_states: tuple[str, ...]
    poke_interval_seconds: float
    soft_fail: bool


@dataclass(frozen=True)
class Decision:
    """One evaluation. ``kind`` is success, wait, or failed."""

    kind: str
    detail: str
    target_run_id: int | None = None
    external_status: str | None = None


def parse_spec(config: dict, *, allow_run_template: bool = False) -> Spec:
    dag_id = _task_id(config.get("external_dag_id"))
    mode = config.get("match_mode", DEFAULT_MATCH_MODE)
    if mode not in MATCH_MODES:
        raise ExternalSensorRejected(
            "match_mode must be aligned_schedule, latest_within_window, or exact_run_id"
        )
    node_id = _node_id(config.get("external_node_id"))
    offset = _number(
        config.get("offset_seconds"),
        "offset_seconds",
        default=DEFAULT_OFFSET_SECONDS,
        minimum=-MAX_OFFSET_SECONDS,
        maximum=MAX_OFFSET_SECONDS,
    )
    tolerance = _number(
        config.get("tolerance_seconds"),
        "tolerance_seconds",
        default=DEFAULT_TOLERANCE_SECONDS,
        minimum=0,
        maximum=MAX_TOLERANCE_SECONDS,
    )
    window = _number(
        config.get("window_seconds"),
        "window_seconds",
        default=DEFAULT_WINDOW_SECONDS,
        minimum=MIN_WINDOW_SECONDS,
        maximum=MAX_WINDOW_SECONDS,
    )
    run_id: int | None = None
    if mode == "exact_run_id":
        run_id = _run_id(config.get("external_run_id"), allow_template=allow_run_template)
    allowed = _states(
        config.get("allowed_states"), "allowed_states", DEFAULT_ALLOWED_STATES
    )
    failed = _states(
        config.get("failed_states"), "failed_states", DEFAULT_FAILED_STATES
    )
    interval = _interval(config.get("poke_interval_seconds"))
    soft_fail = config.get("soft_fail", False)
    if not isinstance(soft_fail, bool):
        raise ExternalSensorRejected("soft_fail must be true or false")
    return Spec(
        external_dag_id=dag_id,
        external_node_id=node_id,
        match_mode=mode,
        offset_seconds=offset,
        tolerance_seconds=tolerance,
        window_seconds=window,
        external_run_id=run_id,
        allowed_states=allowed,
        failed_states=failed,
        poke_interval_seconds=interval,
        soft_fail=soft_fail,
    )


def evaluate(
    session: Session,
    spec: Spec,
    *,
    current_run_id: int,
    current_dag_id: int,
    scheduled_for: datetime | None,
    created_at: datetime | None,
    now: datetime | None = None,
    triggered_by: str | None = None,
    scheduled: bool = False,
) -> Decision:
    """Read the target state once and decide whether to wait, pass, or fail."""
    moment = aware(now) or datetime.now(timezone.utc)
    if not run_target_access(
        session,
        triggered_by=triggered_by,
        scheduled=scheduled,
        target_dag_id=spec.external_dag_id,
    ):
        # No target id, name, run id, or state is exposed. A revoked or
        # unresolvable identity fails instead of reading the hidden task.
        return Decision("failed", "target task is not readable by this run's actor")
    if (
        spec.external_dag_id == current_dag_id
        and spec.match_mode == "aligned_schedule"
        and spec.external_node_id is None
        and spec.offset_seconds <= 0
    ):
        return Decision(
            "failed",
            "a task cannot wait for its own run without an offset or an external node",
        )
    if (
        spec.match_mode == "exact_run_id"
        and spec.external_run_id == current_run_id
        and spec.external_node_id is None
    ):
        return Decision("failed", "a task cannot wait for its own current run")
    run = _target_run(
        session,
        spec,
        current_run_id=current_run_id,
        current_dag_id=current_dag_id,
        scheduled_for=scheduled_for,
        created_at=created_at,
        now=moment,
    )
    if run is None:
        if spec.match_mode == "exact_run_id":
            return Decision("failed", "target run not found")
        return Decision("wait", wait_detail(spec))
    if spec.external_node_id is None:
        state = status_value(run.status)
        return _decide(spec, run.id, state, wait_detail(spec))
    version = session.get(DagVersion, run.dag_version_id)
    if version is None:
        return Decision("failed", "target run has no snapshot")
    if spec.external_node_id not in node_map(version.definition):
        return Decision(
            "failed",
            f"node {spec.external_node_id} is not in the target run",
        )
    attempt = session.scalars(
        select(Attempt)
        .where(
            Attempt.run_id == run.id,
            Attempt.node_id == spec.external_node_id,
            Attempt.read_only.is_(False),
        )
        .order_by(
            Attempt.attempt_number.desc(),
            Attempt.retry_index.desc(),
            Attempt.id.desc(),
        )
        .limit(1)
    ).first()
    state = "queued" if attempt is None else status_value(attempt.status)
    return _decide(
        spec,
        run.id,
        state,
        f"{wait_detail(spec)}; node {spec.external_node_id} is {state}",
    )


def _decide(spec: Spec, run_id: int, state: str, wait_detail: str) -> Decision:
    if state in spec.failed_states:
        return Decision("failed", f"target is {state}", run_id, state)
    if state in spec.allowed_states:
        return Decision("success", f"target is {state}", run_id, state)
    return Decision("wait", wait_detail, run_id, state)


def _target_run(
    session: Session,
    spec: Spec,
    *,
    current_run_id: int,
    current_dag_id: int,
    scheduled_for: datetime | None,
    created_at: datetime | None,
    now: datetime,
) -> Run | None:
    # A node-scoped wait on the same task may target this very run: that is the
    # intra-run dependency case, not a whole-run self-deadlock.
    allow_current = (
        spec.external_dag_id == current_dag_id and spec.external_node_id is not None
    )
    formal = [
        Run.dag_id == spec.external_dag_id,
        Run.debug.is_(False),
        Run.dry_run.is_(False),
    ]
    if not allow_current:
        formal.append(Run.id != current_run_id)
    if spec.match_mode == "exact_run_id":
        run = session.get(Run, spec.external_run_id)
        if run is None:
            return None
        if run.dag_id != spec.external_dag_id or run.debug or run.dry_run:
            return None
        return run
    if spec.match_mode == "latest_within_window":
        since = _naive(now - timedelta(seconds=spec.window_seconds))
        return session.scalars(
            select(Run)
            .where(*formal, Run.created_at >= since)
            .order_by(Run.created_at.desc(), Run.id.desc())
            .limit(1)
        ).first()
    base = aware(scheduled_for) or aware(created_at)
    if base is None:
        return None
    target = base + timedelta(seconds=spec.offset_seconds)
    low = _naive(target - timedelta(seconds=spec.tolerance_seconds))
    high = _naive(target + timedelta(seconds=spec.tolerance_seconds))
    stamp = func.coalesce(Run.scheduled_for, Run.created_at)
    return session.scalars(
        select(Run)
        .where(*formal, stamp.between(low, high))
        .order_by(stamp.desc(), Run.id.desc())
        .limit(1)
    ).first()


def wait_detail(spec: Spec) -> str:
    node = f" node {spec.external_node_id}" if spec.external_node_id else ""
    target = ", ".join(spec.allowed_states)
    if spec.match_mode == "exact_run_id":
        return f"waiting for task {spec.external_dag_id} run {spec.external_run_id}{node} to be {target}"
    if spec.match_mode == "latest_within_window":
        return (
            f"waiting for task {spec.external_dag_id}{node} to be {target} "
            f"in the last {spec.window_seconds:g}s"
        )
    return (
        f"waiting for task {spec.external_dag_id}{node} to be {target} "
        f"near schedule + {spec.offset_seconds:g}s"
    )


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        spec = parse_spec(ctx.config, allow_run_template=False)
    except ExternalSensorRejected as exc:
        return refused(ctx.log_path, OPERATOR, exc.reason)
    first_log = ctx.sensor_state.get("__round__") in (None, 0, "0")
    if first_log:
        append_log(ctx.log_path, started_message(OPERATOR), level="INFO")
        append_log(
            ctx.log_path,
            running_message(OPERATOR, wait_detail(spec)),
            level="INFO",
        )
    if ctx.node_mode or ctx.preview:
        return _poke_once(ctx, spec, first_log=False)
    return _blocking_poll(ctx, spec)


def _poke_once(ctx: AttemptCtx, spec: Spec, *, first_log: bool) -> OperatorOutcome:
    if first_log:
        append_log(ctx.log_path, started_message(OPERATOR), level="INFO")
        append_log(
            ctx.log_path,
            running_message(OPERATOR, wait_detail(spec)),
            level="INFO",
        )
    try:
        with get_session_factory()() as session:
            decision = evaluate(
                session,
                spec,
                current_run_id=ctx.run_id,
                current_dag_id=ctx.dag_id,
                scheduled_for=ctx.run_scheduled_for,
                created_at=ctx.run_created_at,
                triggered_by=ctx.run_triggered_by,
                scheduled=ctx.run_scheduled,
            )
    except Exception as exc:
        return _runtime_failure(ctx, exc)
    if decision.kind == "success":
        return _success(ctx, spec, decision)
    if decision.kind == "failed":
        append_log(ctx.log_path, failed_message(OPERATOR, decision.detail), level="ERROR")
        return OperatorOutcome("failed", decision.detail, retryable=False)
    interval = spec.poke_interval_seconds or DEFAULT_POKE_INTERVAL_SECONDS
    wake_at = datetime.now(timezone.utc) + timedelta(seconds=interval)
    return OperatorOutcome(
        "reschedule",
        decision.detail,
        wake_at=wake_at,
        sensor_state={},
        summary=decision.detail,
        soft_fail=spec.soft_fail,
        retryable=False,
    )


def _blocking_poll(ctx: AttemptCtx, spec: Spec) -> OperatorOutcome:
    started = ctx.first_started_at or datetime.now(timezone.utc)
    last_summary: str | None = None
    while True:
        if ctx.cancel.cancelled:
            append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")
        remaining = remaining_timeout(
            started,
            ctx.timeout_seconds,
            now=datetime.now(timezone.utc),
        )
        if remaining is not None and remaining <= 0:
            return _timeout(ctx, spec)
        try:
            with get_session_factory()() as session:
                decision = evaluate(
                    session,
                    spec,
                    current_run_id=ctx.run_id,
                    current_dag_id=ctx.dag_id,
                    scheduled_for=ctx.run_scheduled_for,
                    created_at=ctx.run_created_at,
                    triggered_by=ctx.run_triggered_by,
                    scheduled=ctx.run_scheduled,
                )
        except Exception as exc:
            return _runtime_failure(ctx, exc)
        if decision.kind == "success":
            return _success(ctx, spec, decision)
        if decision.kind == "failed":
            append_log(ctx.log_path, failed_message(OPERATOR, decision.detail), level="ERROR")
            return OperatorOutcome("failed", decision.detail, retryable=False)
        if last_summary is not None and decision.detail != last_summary:
            append_log(
                ctx.log_path,
                f"{OPERATOR}: {truncate_log_text(decision.detail)}",
                level="INFO",
            )
        last_summary = decision.detail
        if not has_other_live_worker(current_worker_id()):
            append_log(
                ctx.log_path,
                failed_message(OPERATOR, _SINGLE_WORKER_DEADLOCK_MESSAGE),
                level="ERROR",
            )
            return OperatorOutcome(
                "failed",
                _SINGLE_WORKER_DEADLOCK_MESSAGE,
                retryable=False,
            )
        wait_for = min(
            spec.poke_interval_seconds or SENSOR_POLL_SECONDS,
            remaining if remaining is not None else spec.poke_interval_seconds,
        )
        if ctx.cancel.wait(max(0.0, wait_for)):
            append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")


def _timeout(ctx: AttemptCtx, spec: Spec) -> OperatorOutcome:
    if spec.soft_fail:
        append_log(ctx.log_path, skipped_message("timeout; soft_fail"), level="INFO")
        return OperatorOutcome("skipped", "timeout", retryable=False)
    append_log(ctx.log_path, exited_message(OPERATOR, 1, "timeout"), level="ERROR")
    return OperatorOutcome("failed", "timeout", retryable=False)


def _success(ctx: AttemptCtx, spec: Spec, decision: Decision) -> OperatorOutcome:
    payload = xcom_payload(spec, decision)
    if payload is not None:
        try:
            append_log(ctx.log_path, xcom_line(payload), level="INFO")
        except XcomError as exc:
            append_log(
                ctx.log_path,
                f"{OPERATOR} xcom skipped: {truncate_log_text(exc.reason)}",
                level="WARN",
            )
    append_log(
        ctx.log_path,
        exited_message(OPERATOR, 0, decision.detail),
        level="INFO",
    )
    return OperatorOutcome("success", "completed")


def xcom_payload(spec: Spec, decision: Decision) -> dict[str, str] | None:
    if decision.target_run_id is None:
        return None
    return {
        "external_run_id": str(decision.target_run_id),
        "external_status": decision.external_status or "",
        "external_node_id": spec.external_node_id or "",
    }


def check(config: dict, _env: CheckEnv) -> str | None:
    try:
        spec = parse_spec(config, allow_run_template=True)
    except ExternalSensorRejected as exc:
        return f"{OPERATOR}: {truncate_log_text(exc.reason)}"
    with get_session_factory()() as session:
        dag = session.get(Dag, spec.external_dag_id)
        if dag is None:
            return f"{OPERATOR}: target task not found"
        raw_run_id = config.get("external_run_id")
        if (
            spec.match_mode == "exact_run_id"
            and spec.external_run_id
            and not (isinstance(raw_run_id, str) and "{{" in raw_run_id)
        ):
            run = session.get(Run, spec.external_run_id)
            if (
                run is None
                or run.dag_id != spec.external_dag_id
                or run.debug
                or run.dry_run
            ):
                return f"{OPERATOR}: target run not found"
    return None


def _naive(value: datetime) -> datetime:
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def _runtime_failure(ctx: AttemptCtx, exc: Exception) -> OperatorOutcome:
    reason = str(exc).splitlines()[0].strip() if str(exc).strip() else "query failed"
    append_log(
        ctx.log_path,
        failed_message(OPERATOR, truncate_log_text(reason)),
        level="ERROR",
    )
    return OperatorOutcome("failed", reason)


def _task_id(raw: object) -> int:
    if isinstance(raw, bool) or raw is None:
        raise ExternalSensorRejected("external_dag_id is required")
    if isinstance(raw, int):
        value = raw
    elif isinstance(raw, float) and math.isfinite(raw) and raw.is_integer():
        value = int(raw)
    elif isinstance(raw, str) and raw.strip().isdigit():
        value = int(raw.strip())
    else:
        raise ExternalSensorRejected("external_dag_id must be a task id")
    if value <= 0:
        raise ExternalSensorRejected("external_dag_id must be a task id")
    return value


def _node_id(raw: object) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ExternalSensorRejected("external_node_id must be text")
    text = raw.strip()
    if text == "":
        return None
    if len(text) > 255 or "\x00" in text:
        raise ExternalSensorRejected("external_node_id is invalid")
    return text


def _run_id(raw: object, *, allow_template: bool) -> int:
    if isinstance(raw, bool) or raw is None:
        raise ExternalSensorRejected("external_run_id is required in exact_run_id mode")
    if isinstance(raw, str) and allow_template and "{{" in raw:
        return 0
    if isinstance(raw, int):
        value = raw
    elif isinstance(raw, float) and math.isfinite(raw) and raw.is_integer():
        value = int(raw)
    elif isinstance(raw, str) and raw.strip().isdigit():
        value = int(raw.strip())
    else:
        raise ExternalSensorRejected(
            "external_run_id must be a run id in exact_run_id mode"
        )
    if value <= 0:
        raise ExternalSensorRejected(
            "external_run_id must be a run id in exact_run_id mode"
        )
    return value


def _number(
    raw: object,
    field: str,
    *,
    default: float,
    minimum: float,
    maximum: float,
) -> float:
    if raw is None:
        return default
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ExternalSensorRejected(
            f"{field} must be a number between {minimum:g} and {maximum:g}"
        )
    value = float(raw)
    if not math.isfinite(value) or value < minimum or value > maximum:
        raise ExternalSensorRejected(
            f"{field} must be a number between {minimum:g} and {maximum:g}"
        )
    return value


def _states(raw: object, field: str, default: tuple[str, ...]) -> tuple[str, ...]:
    if raw is None:
        return default
    if not isinstance(raw, (list, tuple)):
        raise ExternalSensorRejected(f"{field} must be a list of states")
    values: list[str] = []
    for item in raw:
        if not isinstance(item, str) or item not in ATTEMPT_STATES:
            raise ExternalSensorRejected(
                f"{field} must contain only queued, running, rescheduled, success, failed, or cancelled"
            )
        if item not in values:
            values.append(item)
    if not values:
        raise ExternalSensorRejected(f"{field} must contain at least one state")
    return tuple(values)


def _interval(raw: object) -> float:
    if raw is None:
        return DEFAULT_POKE_INTERVAL_SECONDS
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ExternalSensorRejected(
            "poke_interval_seconds must be a number between 5 and 86400"
        )
    value = float(raw)
    if (
        not math.isfinite(value)
        or value < MIN_POKE_INTERVAL_SECONDS
        or value > MAX_POKE_INTERVAL_SECONDS
    ):
        raise ExternalSensorRejected(
            "poke_interval_seconds must be a number between 5 and 86400"
        )
    return value


__all__ = [
    "ATTEMPT_STATES",
    "DEFAULT_ALLOWED_STATES",
    "DEFAULT_FAILED_STATES",
    "DEFAULT_POKE_INTERVAL_SECONDS",
    "MATCH_MODES",
    "OPERATOR",
    "RUN_STATES",
    "Decision",
    "ExternalSensorRejected",
    "Spec",
    "check",
    "evaluate",
    "execute",
    "parse_spec",
    "wait_detail",
    "xcom_payload",
]
