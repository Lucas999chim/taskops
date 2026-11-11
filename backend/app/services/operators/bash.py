"""Run a bash command. stdout and stderr share the attempt log.

Cancel kills the process group started for this command. The command does
not receive DataSource passwords, host secrets, or the credential key.
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log, logged_stdout
from app.services.operators.log_text import failed_message, running_message, started_message
from app.services.operators.process_group import (
    Budget,
    kept_env,
    outcome_from_exit,
    rlimit_preexec,
    wait_process_group,
)
from app.services.operators.types import OperatorOutcome


def run_bash(
    *,
    command: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float,
    cwd: str | None = None,
    extra_env: dict[str, str] | None = None,
    shown: str | None = None,
) -> OperatorOutcome:
    append_log(log_path, started_message("bash"), level="INFO")
    if not isinstance(command, str) or command.strip() == "":
        append_log(log_path, failed_message("bash", "command is required"), level="ERROR")
        return OperatorOutcome("failed", "command is required")
    workdir = cwd or os.getcwd()
    if not os.path.isdir(workdir):
        append_log(log_path, failed_message("bash", f"cwd does not exist: {workdir}"), level="ERROR")
        return OperatorOutcome("failed", "cwd does not exist")
    visible = command if shown is None else shown
    append_log(log_path, running_message("bash", visible), level="INFO")
    with logged_stdout(log_path) as handle:
        budget = Budget.start(timeout_seconds)
        process = subprocess.Popen(
            ["bash", "-lc", command],
            stdout=handle,
            stderr=subprocess.STDOUT,
            cwd=workdir,
            env=kept_env(extra_env),
            start_new_session=True,
            preexec_fn=rlimit_preexec(budget),
        )
        cancel.bind_process_group(process.pid)
        end = wait_process_group(process, cancel, budget)
    return outcome_from_exit(log_path, end, operator="bash", detail=visible)
