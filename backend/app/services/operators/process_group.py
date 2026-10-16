"""Wait on a command started in its own session and kill that process group.

bash, python, ssh, and timedelta share this wait. Cancel and timeout both signal the
group, not only the direct child.
"""

from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path

from app.services.cancel_watch import CancelWatch, kill_process_group
from app.services.logs import append_log
from app.services.operators.log_text import cancelled_message, exited_message, failed_message
from app.services.operators.types import OperatorOutcome

KEPT_ENV = ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TZ", "USER")


def kept_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = {key: os.environ[key] for key in KEPT_ENV if key in os.environ}
    if extra:
        env.update(extra)
    return env


def wait_process_group(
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


def outcome_from_exit(
    log_path: Path,
    code: int | None,
    cancel: CancelWatch,
    *,
    operator: str,
    detail: str,
) -> OperatorOutcome:
    if code is None:
        append_log(
            log_path,
            failed_message(operator, "timeout; process group killed"),
            level="ERROR",
        )
        return OperatorOutcome("failed", "timeout")
    if cancel.cancelled and code != 0:
        append_log(log_path, cancelled_message(operator), level="WARN")
        return OperatorOutcome("cancelled", "process group killed")
    append_log(
        log_path,
        exited_message(operator, code, detail),
        level="INFO" if code == 0 else "ERROR",
    )
    if code == 0:
        return OperatorOutcome("success", "exit 0")
    return OperatorOutcome("failed", f"exit {code}")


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
