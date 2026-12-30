"""Python sensor: run one user snippet per wake until it returns truthy.

The snippet runs in the same isolated interpreter as the ``python`` operator,
with the same connection broker, log masking, cancel group, resource limits,
environment, and working-directory rules. It executes once per wake; a truthy
result succeeds, a falsy result or ``None`` parks the attempt as
``rescheduled``, and an exception follows the normal retry policy.

Two forms are accepted, so a short check stays a short check:

* a top-level ``poke(context)`` function is called once, or
* otherwise the value of the final expression is the result (REPL style).

The snippet never appears in the attempt log: the harness is fixed and the
source travels through stdin. Only the start line and the engine's throttled
reschedule line are written between pokes. A successful poke publishes a small
JSON-safe result summary to XCom; a non-scalar value is reported by type only.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    failed_message,
    refused,
    skipped_message,
    started_message,
    truncate_log_text,
)
from app.services.operators.python import (
    check_python_syntax,
    run_python,
    syntax_failure_text,
)
from app.services.operators.python_script import (
    injected_env,
    merged_env,
    with_context_env,
)
from app.services.operators.sensor_common import (
    DEFAULT_POKE_INTERVAL_SECONDS,
    MAX_POKE_INTERVAL_SECONDS,
    MIN_POKE_INTERVAL_SECONDS,
    SensorConfigRejected,
    bounded_interval,
    first_round,
    poke_timeout,
    read_result,
    result_path,
    soft_fail_flag,
)
from app.services.operators.types import OperatorOutcome
from app.services.reschedule import remaining_timeout
from app.services.workdirs import OUTSIDE_WORKDIR, OutsideWorkdir, attempt_dir
from app.services.xcom import XcomError, xcom_line

OPERATOR = "python_sensor"

_HARNESS = """\
import ast
import json
import math
import os
import taskops

_SOURCE = __SOURCE_LITERAL__
_CONTEXT = taskops.get_context()
_NAMESPACE = {"__name__": "__taskops_python_sensor__", "context": _CONTEXT}
_TREE = ast.parse(_SOURCE, "<python_sensor>", "exec")
_BINDS_POKE = False
for _NODE in _TREE.body:
    if isinstance(_NODE, (ast.FunctionDef, ast.AsyncFunctionDef)) and _NODE.name == "poke":
        _BINDS_POKE = True
    elif isinstance(_NODE, ast.Assign) and any(
        isinstance(_TARGET, ast.Name) and _TARGET.id == "poke"
        for _TARGET in _NODE.targets
    ):
        _BINDS_POKE = True
    elif (
        isinstance(_NODE, ast.AnnAssign)
        and isinstance(_NODE.target, ast.Name)
        and _NODE.target.id == "poke"
    ):
        _BINDS_POKE = True
_LAST = None
if not _BINDS_POKE and _TREE.body and isinstance(_TREE.body[-1], ast.Expr):
    _LAST = ast.Expression(_TREE.body.pop().value)
exec(compile(_TREE, "<python_sensor>", "exec"), _NAMESPACE)
_ENTRY = _NAMESPACE.get("poke")
if callable(_ENTRY):
    _VALUE = _ENTRY(_CONTEXT)
elif _LAST is not None:
    _VALUE = eval(compile(_LAST, "<python_sensor>", "eval"), _NAMESPACE)
else:
    _VALUE = None
_RESULT = None
if isinstance(_VALUE, str):
    _RESULT = _VALUE[:512]
elif isinstance(_VALUE, bool):
    _RESULT = _VALUE
elif isinstance(_VALUE, int) and -(2 ** 63) <= _VALUE < 2 ** 63:
    _RESULT = _VALUE
elif isinstance(_VALUE, float) and math.isfinite(_VALUE):
    _RESULT = _VALUE
_RESULT_PATH = os.environ.get("TASKOPS_SENSOR_RESULT", "")
with open(_RESULT_PATH, "w", encoding="utf-8") as _HANDLE:
    json.dump(
        {"ready": bool(_VALUE), "result_type": type(_VALUE).__name__, "result": _RESULT},
        _HANDLE,
        ensure_ascii=False,
    )
"""


@dataclass(frozen=True)
class Spec:
    code: str
    poke_interval_seconds: float
    soft_fail: bool


class PythonSensorRejected(Exception):
    """The snippet or its controls cannot run a safe, bounded wait."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def parse_spec(config: dict) -> Spec:
    code = config.get("code")
    if not isinstance(code, str) or code.strip() == "":
        raise PythonSensorRejected("code is required")
    # The harness parses the snippet inside the child, whose SyntaxError would
    # print the offending line. Refuse it here so the log carries only the
    # fixed message and line number.
    syntax = check_python_syntax(code)
    if syntax is not None:
        raise PythonSensorRejected(syntax_failure_text(code, syntax))
    try:
        interval = bounded_interval(config.get("poke_interval_seconds"))
        soft_fail = soft_fail_flag(config.get("soft_fail"))
    except SensorConfigRejected as exc:
        raise PythonSensorRejected(exc.reason) from None
    return Spec(
        code=code,
        poke_interval_seconds=interval,
        soft_fail=soft_fail,
    )


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        spec = parse_spec(ctx.config)
    except PythonSensorRejected as exc:
        return refused(ctx.log_path, OPERATOR, exc.reason)
    if ctx.node_mode or ctx.preview:
        return _poke_once(ctx, spec, first=first_round(ctx.sensor_state))
    return _blocking_poll(ctx, spec)


def _poke_once(
    ctx: AttemptCtx,
    spec: Spec,
    *,
    first: bool,
) -> OperatorOutcome:
    if first:
        append_log(ctx.log_path, started_message(OPERATOR), level="INFO")
    timeout = poke_timeout(ctx)
    if timeout is not None and timeout <= 0:
        return _timeout(ctx, spec)
    result: dict | None = None
    try:
        with attempt_dir(
            ctx.dag_id,
            ctx.attempt_id,
            ctx.node_id,
            keep=ctx.config.get("keep_working_directory") is True,
        ) as cwd:
            target = result_path(cwd)
            target.unlink(missing_ok=True)
            try:
                ran = run_python(
                    source=_harness(spec.code),
                    log_path=ctx.log_path,
                    cancel=ctx.cancel,
                    timeout_seconds=timeout,
                    cwd=cwd,
                    extra_env=with_context_env(
                        {
                            **_environment(ctx),
                            "TASKOPS_SENSOR_RESULT": str(target),
                        },
                        run_id=ctx.run_id,
                        dag_id=ctx.dag_id,
                        attempt_id=ctx.attempt_id,
                        node_id=ctx.node_id,
                        mode=OPERATOR,
                        workdir=cwd,
                        run_dir=str(ctx.run_dir),
                        attempt=ctx.attempt,
                        retry_index=ctx.retry_index,
                        macros=ctx.macros,
                    ),
                    operator=OPERATOR,
                    run_dir=ctx.run_dir,
                    announce=False,
                    allowed_connection_team_ids=ctx.allowed_connection_team_ids,
                    local_variables=ctx.local_variables,
                )
                if ran.status == "success":
                    result = read_result(target)
            finally:
                target.unlink(missing_ok=True)
    except OutsideWorkdir:
        append_log(ctx.log_path, OUTSIDE_WORKDIR, level="ERROR")
        return OperatorOutcome("failed", OUTSIDE_WORKDIR)
    if ran.status == "cancelled":
        append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
        return ran
    if ran.status == "skipped":
        return ran
    if ran.status == "failed":
        if ran.message == "timeout":
            return _timeout(ctx, spec)
        if ran.message == "resource limit exceeded":
            append_log(
                ctx.log_path,
                failed_message(OPERATOR, "resource limit exceeded"),
                level="ERROR",
            )
            return ran
        append_log(
            ctx.log_path,
            failed_message(OPERATOR, "snippet raised an exception"),
            level="ERROR",
        )
        return ran
    marker = result
    if marker is None:
        append_log(
            ctx.log_path,
            failed_message(OPERATOR, "snippet did not report a result"),
            level="ERROR",
        )
        return OperatorOutcome(
            "failed", "snippet did not report a result", retryable=False
        )
    if marker.get("ready") is not True:
        summary = "condition not met yet"
        wake_at = datetime.now(timezone.utc) + timedelta(
            seconds=spec.poke_interval_seconds
        )
        return OperatorOutcome(
            "reschedule",
            summary,
            wake_at=wake_at,
            sensor_state={},
            summary=summary,
            soft_fail=spec.soft_fail,
            retryable=False,
        )
    return _success(ctx, marker)


def _blocking_poll(ctx: AttemptCtx, spec: Spec) -> OperatorOutcome:
    append_log(ctx.log_path, started_message(OPERATOR), level="INFO")
    started = ctx.first_started_at or datetime.now(timezone.utc)
    last: OperatorOutcome | None = None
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
        last = _poke_once(ctx, spec, first=False)
        if last.status != "reschedule":
            return last
        wait_for = spec.poke_interval_seconds
        if remaining is not None:
            wait_for = min(wait_for, remaining)
        if ctx.cancel.wait(max(0.0, wait_for)):
            append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")


def _success(ctx: AttemptCtx, marker: dict) -> OperatorOutcome:
    payload: dict[str, object] = {
        "ready": True,
        "result_type": marker.get("result_type") or "NoneType",
    }
    result = marker.get("result")
    if result is not None:
        payload["result"] = result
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
        exited_message(OPERATOR, 0, "condition met"),
        level="INFO",
    )
    return OperatorOutcome("success", "completed")


def _timeout(ctx: AttemptCtx, spec: Spec) -> OperatorOutcome:
    if spec.soft_fail:
        append_log(ctx.log_path, skipped_message("timeout; soft_fail"), level="INFO")
        return OperatorOutcome("skipped", "timeout", retryable=False)
    append_log(
        ctx.log_path,
        failed_message(OPERATOR, "timeout; deadline reached"),
        level="ERROR",
    )
    return OperatorOutcome("failed", "timeout", retryable=False)


def _environment(ctx: AttemptCtx) -> dict[str, str]:
    injected = injected_env(
        parents=ctx.parents,
        typed=ctx.typed,
        downstream=ctx.downstream,
    )
    return merged_env(ctx.config, injected) or {}


def _harness(code: str) -> str:
    return _HARNESS.replace("__SOURCE_LITERAL__", repr(code))


def check(config: dict, _env: CheckEnv) -> str | None:
    try:
        parse_spec(config)
    except PythonSensorRejected as exc:
        return f"{OPERATOR}: {truncate_log_text(exc.reason)}"
    return None


__all__ = [
    "DEFAULT_POKE_INTERVAL_SECONDS",
    "MAX_POKE_INTERVAL_SECONDS",
    "MIN_POKE_INTERVAL_SECONDS",
    "OPERATOR",
    "PythonSensorRejected",
    "Spec",
    "check",
    "execute",
    "parse_spec",
]
