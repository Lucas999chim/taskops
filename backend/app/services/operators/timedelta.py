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
    with logged_stdout(log_path) as handle:
        budget = Budget.start(timeout_seconds)
        try:
            process = subprocess.Popen(
                ["sleep", label],
                stdout=handle,
                stderr=subprocess.STDOUT,
                env=kept_env(),
                start_new_session=operator_new_session(),
            )
        except OSError:
            append_log(log_path, failed_message("timedelta", "failed to start"), level="ERROR")
            return OperatorOutcome("failed", "failed to start")
        canc…