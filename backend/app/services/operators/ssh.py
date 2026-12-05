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
from app.services.logs import append_log, logged_stdout
from app.services.operators.binding import AttemptCtx, CheckEnv, text_field
from app.services.operators.log_text import failed_message, refused, running_message, started_message
from app.services.operators.process_group import Budget, outcome_from_exit, wait_process_group
from app.services.operators.types import OperatorOutcome


class SshLaunch(Protocol):
    hostname: str
    port: int
    username: str | None
    extra_note: str | None

    def start(self, command: str, stdout: BinaryIO, budget: Budget) -> subprocess.Popen[bytes]:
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
    with logged_stdout(log_path) as handle:
        budget = Budg…