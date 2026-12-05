"""Run a bash command. stdout and stderr share the attempt log.

Cancel kills the process group started for this command. The command does
not receive DataSource passwords, host secrets, or the credential key.
"""

from __future__ import annotations

import subprocess
from pathlib import Path

from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log, logged_stdout
from app.services.operators.binding import AttemptCtx, CheckEnv, text_field
from app.services.operators.log_text import failed_message, running_message, started_message
from app.services.operators.process_group import (
    Budget,
    kept_env,
    operator_new_session,
    outcome_from_exit,
    rlimit_preexec,
    string_env,
    wait_process_group,
)
from app.services.operators.types import OperatorOutcome
from app.services.workdirs import OUTSIDE_WORKDIR, OutsideWorkdir, attempt_dir


def run_bash(
    *,
    command: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float | None,
    cwd: str,
    extra_env: dict[str, str] | None = None,
    shown: str | None = None,
) -> OperatorOutcome:
    append_log(log_path, started_message("bash"), level="INFO")
    if not isinstance(command, str) or command.strip() == "":
        append_log(log_path, failed_message("bash", "command is required"), level="ERROR")
        return OperatorOutcome("failed", "command is required")
    visible = command if shown is None else shown
    append_log(log_path, running_message("bash", visible), level="INFO")
    with logged_stdout(log_path) as handle:
        budget = Budget.start(timeout_seconds)
        process = subprocess.Popen(
            ["bash", "-lc", command],
            stdout=handle,
            stderr=subprocess.STDOUT,
            cwd=cwd,
            env=kept_env(extra_env),
            start_new_session=operator_new_session(),
            preexec_fn=rlimit_preexec(budget),
        )
        cancel.bind_process_group(process.pid)
        end = wait_proce…