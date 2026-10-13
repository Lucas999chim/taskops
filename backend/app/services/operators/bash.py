"""Run a bash command. stdout and stderr share the attempt log.

Cancel kills the process group started for this command. The command does
not receive DataSource passwords or the credential key.
"""

from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path

from app.services.cancel_watch import CancelWatch, kill_process_group
from app.services.logs import append_log
from app.services.operators.types import OperatorOutcome

_KEPT_ENV = ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TZ", "USER")


def run_bash(
    *,
    command: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float,
    cwd: str | None = None,
    extra_env: dict[str, str] | None = None,
) -> OperatorOutcome:
    if not isinstance(command, str) or command.strip() == "":
        append_log(log_path, "bash: command is required")
        return OperatorOutcome("failed", "command is required")
    workdir = cwd or os.getcwd()
    if not os.path.isdir(workdir):
        append_log(log_path, f"bash: cwd does not exist: {workdir}")
        return OperatorOutcome("failed", "cwd does not exist")
    append_log(log_path, f"$ {command}")
    env = {key: os.environ[key] for key in _KEPT_ENV if key in os.environ}
    if extra_env:
        env.update(extra_env)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("ab") as handle:
        process = subprocess.Popen(
            ["bash", "-lc", command],
            stdout=handle,
            stderr=subprocess.STDOUT,
            cwd=workdir,
            env=env,
            start_new_session=True,
        )
        cancel.bind_process_group(process.pid)
        code = _wait(process, cancel, timeout_seconds)
    if code is None:
        append_log(log_path, "failed: timeout; process group killed")
        return OperatorOutcome("failed", "timeout")
    if cancel.cancelled and code != 0:
        append_log(log_path, f"cancelled: process group killed (exit {code})")
        return OperatorOutcome("cancelled", "process group killed")
    append_log(log_path, f"exit {code}")
    if code == 0:
        return OperatorOutcome("success", "exit 0")
    return OperatorOutcome("failed", f"exit {code}")


def _wait(
    process: subprocess.Popen[bytes],
    cancel: CancelWatch,
    timeout_seconds: float,
) -> int | None:
    deadline = time.monotonic() + timeout_seconds
    while True:
        try:
            return process.wait(timeout=0.2)
        except subprocess.TimeoutExpired:
            if cancel.cancelled:
                kill_process_group(process.pid)
                return _reap(process)
            if time.monotonic() >= deadline:
                kill_process_group(process.pid)
                _reap(process)
                return None


def _reap(process: subprocess.Popen[bytes]) -> int:
    try:
        return process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        kill_process_group(process.pid)
        try:
            os.killpg(process.pid, 9)
        except ProcessLookupError:
            pass
        return process.wait(timeout=5)
