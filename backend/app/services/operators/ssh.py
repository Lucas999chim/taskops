"""Run a command over ssh.

The backend decrypts the host secret and returns a launch. This module only
starts that launch. It does not read host rows, ciphertext, passwords, or
private keys.
"""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import BinaryIO, Protocol

from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log, logged_stdout
from app.services.operators.process_group import outcome_from_exit, wait_process_group
from app.services.operators.types import OperatorOutcome


class SshLaunch(Protocol):
    hostname: str
    port: int
    username: str | None
    extra_note: str | None

    def start(self, command: str, stdout: BinaryIO) -> subprocess.Popen[bytes]:
        """Start ssh in its own session. The returned process has no secret."""


def run_ssh(
    *,
    launch: SshLaunch,
    command: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float,
) -> OperatorOutcome:
    if not isinstance(command, str) or command.strip() == "":
        append_log(log_path, "ssh: command is required", level="ERROR")
        return OperatorOutcome("failed", "command is required")
    who = launch.username or ""
    target = f"{who}@{launch.hostname}" if who else launch.hostname
    append_log(log_path, f"ssh {target}:{launch.port}", level="INFO")
    if launch.extra_note:
        append_log(log_path, launch.extra_note, level="INFO")
    append_log(log_path, "\n".join(f"$ {line}" for line in command.splitlines() or [""]), level="INFO")
    with logged_stdout(log_path) as handle:
        try:
            process = launch.start(command, handle)
        except OSError:
            append_log(log_path, "ssh: failed to start", level="ERROR")
            return OperatorOutcome("failed", "failed to start")
        cancel.bind_process_group(process.pid)
        code = wait_process_group(process, cancel, timeout_seconds)
    return outcome_from_exit(log_path, code, cancel)
