"""Run a bash command. stdout and stderr share the attempt log.

Cancel kills the process group started for this command. The command does
not receive DataSource passwords, host secrets, or the credential key.
"""

from __future__ import annotations

import subprocess
from pathlib import Path

from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log, logged_streams
from app.services.operators.binding import AttemptCtx, CheckEnv, text_field
from app.services.operators.identity import OperatorIdentityError, operator_popen_kwargs
from app.services.operators.log_text import (
    failed_message,
    running_message,
    started_message,
)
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
    budget = Budget.start(timeout_seconds)
    try:
        identity = operator_popen_kwargs()
    except OperatorIdentityError as exc:
        append_log(log_path, failed_message("bash", str(exc)), level="ERROR")
        return OperatorOutcome("failed", str(exc), retryable=False)
    with logged_streams(log_path, demote_protocol_lines=True) as (stdout_handle, stderr_handle):
        process = subprocess.Popen(
            ["bash", "-lc", command],
            stdout=stdout_handle,
            stderr=stderr_handle,
            cwd=cwd,
            env=kept_env(extra_env),
            start_new_session=operator_new_session(),
            preexec_fn=rlimit_preexec(budget),
            **identity,
        )
        cancel.bind_process_group(process.pid)
        end = wait_process_group(process, cancel, budget)
    return outcome_from_exit(log_path, end, operator="bash", detail=visible)


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    keep = ctx.config.get("keep_working_directory") is True
    try:
        with attempt_dir(ctx.dag_id, ctx.attempt_id, ctx.node_id, keep=keep) as cwd:
            extra_env = string_env(ctx.config.get("env")) or {}
            extra_env["TASKOPS_RUN_DIR"] = str(ctx.run_dir)
            return run_bash(
                command=ctx.config.get("command", ""),
                log_path=ctx.log_path,
                cancel=ctx.cancel,
                timeout_seconds=ctx.timeout_seconds,
                cwd=cwd,
                extra_env=extra_env,
                shown=text_field(ctx.visible, "command"),
            )
    except OutsideWorkdir:
        append_log(ctx.log_path, OUTSIDE_WORKDIR, level="ERROR")
        return OperatorOutcome("failed", OUTSIDE_WORKDIR)


def check(config: dict, _env: CheckEnv) -> str | None:
    command = config.get("command")
    if not isinstance(command, str) or command.strip() == "":
        return "bash: command is required"
    return None
