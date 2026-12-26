"""Run a command over ssh.

``execute`` asks credentials for a launch. This module does not read host
rows, ciphertext, passwords, or private keys.
"""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import BinaryIO, Protocol

from app.database import get_session_factory
from app.services import credentials
from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log, logged_streams
from app.services.operators.binding import AttemptCtx, CheckEnv, text_field
from app.services.operators.identity import OperatorIdentityError
from app.services.operators.log_text import (
    failed_message,
    refused,
    running_message,
    started_message,
)
from app.services.operators.process_group import (
    Budget,
    outcome_from_exit,
    wait_process_group,
)
from app.services.operators.types import OperatorOutcome


class SshLaunch(Protocol):
    hostname: str
    port: int
    username: str | None
    extra_note: str | None

    def start(
        self,
        command: str,
        stdout: BinaryIO,
        budget: Budget,
        stderr: BinaryIO | None = None,
    ) -> subprocess.Popen[bytes]:
        """Start ssh in its own session. No secret on the process."""


def run_ssh(
    *,
    launch: SshLaunch,
    command: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float | None,
    shown: str | None = None,
) -> OperatorOutcome:
    append_log(log_path, started_message("ssh"), level="INFO")
    if not isinstance(command, str) or command.strip() == "":
        append_log(log_path, failed_message("ssh", "command is required"), level="ERROR")
        return OperatorOutcome("failed", "command is required")
    who = launch.username or ""
    target = f"{who}@{launch.hostname}" if who else launch.hostname
    append_log(log_path, f"connecting ssh: {target}:{launch.port}", level="INFO")
    if launch.extra_note:
        append_log(log_path, launch.extra_note, level="INFO")
    visible = command if shown is None else shown
    append_log(log_path, running_message("ssh", visible), level="INFO")
    with logged_streams(log_path, demote_protocol_lines=True) as (stdout_handle, stderr_handle):
        budget = Budget.start(timeout_seconds)
        try:
            process = launch.start(command, stdout_handle, budget, stderr=stderr_handle)
        except OperatorIdentityError as exc:
            append_log(log_path, failed_message("ssh", str(exc)), level="ERROR")
            return OperatorOutcome("failed", str(exc), retryable=False)
        except OSError:
            append_log(log_path, failed_message("ssh", "failed to start"), level="ERROR")
            return OperatorOutcome("failed", "failed to start")
        cancel.bind_process_group(process.pid)
        end = wait_process_group(process, cancel, budget)
    return outcome_from_exit(log_path, end, operator="ssh", detail=visible)


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    ref = ctx.config.get("host")
    if isinstance(ref, bool) or not isinstance(ref, (str, int)):
        return refused(ctx.log_path, "ssh", "host is required")
    try:
        with get_session_factory()() as session:
            launch = credentials.open_ssh_launch(session, ref)
    except credentials.HostNotFound:
        return refused(ctx.log_path, "ssh", "host not found")
    except credentials.HostCredentialMissing:
        return refused(ctx.log_path, "ssh", "host credential is required")
    except credentials.CredentialError:
        return refused(ctx.log_path, "ssh", "credential decrypt failed")
    try:
        return run_ssh(
            launch=launch,
            command=ctx.config.get("command", ""),
            log_path=ctx.log_path,
            cancel=ctx.cancel,
            timeout_seconds=ctx.timeout_seconds,
            shown=text_field(ctx.visible, "command"),
        )
    finally:
        launch.close()


def check(config: dict, _env: CheckEnv) -> str | None:
    problem = _ssh_connection(config)
    if problem:
        return problem
    command = config.get("command")
    if not isinstance(command, str) or command.strip() == "":
        return "ssh: command is required"
    return None


def _ssh_connection(config: dict) -> str | None:
    ref = config.get("host")
    if isinstance(ref, bool) or not isinstance(ref, (str, int)):
        return "ssh: host is required"
    try:
        with get_session_factory()() as session:
            credentials.resolve_host(session, ref)
    except credentials.HostNotFound:
        return "ssh: host not found"
    except credentials.HostCredentialMissing:
        return "ssh: host credential is required"
    except credentials.CredentialError:
        return "ssh: credential decrypt failed"
    return None
