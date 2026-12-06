"""Wait for a configured number of seconds.

The wait is a ``sleep`` process in its own session. Cancel and timeout kill
that process group, the same way bash, python, and ssh are interrupted.
This module does not read host or data-source credentials.
"""

from __future__ import annotations

import subprocess
from pathlib import Path

from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log, logged_stdout
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.identity import OperatorIdentityError, operator_popen_kwargs
from app.services.operators.log_text import failed_message, running_message, started_message
from app.services.operators.process_group import (
    Budget,
    kept_env,
    operator_new_session,
    outcome_from_exit,
    wait_process_group,
)
from app.services.operators.types import OperatorOutcome


def run_timedelta(
    *,
    seconds: object,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float | None,
) -> OperatorOutcome:
    append_log(log_path, started_message("timedelta"), level="INFO")
    duration = _seconds(seconds)
    if duration is None:
        append_log(
            log_path,
            failed_message("timedelta", "seconds must be a number >= 0"),
            level="ERROR",
        )
        return OperatorOutcome("failed", "seconds is required")
    label = _format_seconds(duration)
    detail = f"wait {label}s"
    append_log(log_path, running_message("timedelta", detail), level="INFO")
    budget = Budget.start(timeout_seconds)
    try:
        identity = operator_popen_kwargs()
    except OperatorIdentityError as exc:
        append_log(log_path, failed_message("timedelta", str(exc)), level="ERROR")
        return OperatorOutcome("failed", str(exc), retryable=False)
    with logged_stdout(log_path) as handle:
        try:
            process = subprocess.Popen(
                ["sleep", label],
                stdout=handle,
                stderr=subprocess.STDOUT,
                env=kept_env(),
                start_new_session=operator_new_session(),
                **identity,
            )
        except OSError:
            append_log(log_path, failed_message("timedelta", "failed to start"), level="ERROR")
            return OperatorOutcome("failed", "failed to start")
        cancel.bind_process_group(process.pid)
        end = wait_process_group(process, cancel, budget)
    return outcome_from_exit(log_path, end, operator="timedelta", detail=detail)


def _seconds(raw: object) -> float | None:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    value = float(raw)
    if value < 0 or value != value or value == float("inf"):
        return None
    return value


def _format_seconds(value: float) -> str:
    text = f"{value:.6f}".rstrip("0").rstrip(".")
    return text or "0"


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    return run_timedelta(
        seconds=ctx.config.get("seconds"),
        log_path=ctx.log_path,
        cancel=ctx.cancel,
        timeout_seconds=ctx.timeout_seconds,
    )


def check(config: dict, _env: CheckEnv) -> str | None:
    if _seconds(config.get("seconds")) is None:
        return "timedelta: seconds must be a number >= 0"
    return None
