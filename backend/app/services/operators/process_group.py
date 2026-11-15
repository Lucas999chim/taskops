"""Wait on a command started in its own session and kill that process group.

bash, python, ssh, and timedelta share this wait. Cancel and timeout both signal the
group, not only the direct child.
"""

from __future__ import annotations

import enum
import math
import os
import resource
import signal
import subprocess
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Never

from app.config import get_settings
from app.services.cancel_watch import CancelWatch, kill_process_group
from app.services.logs import append_log
from app.services.operators.log_text import cancelled_message, exited_message, failed_message
from app.services.operators.types import OperatorOutcome

KEPT_ENV = ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TZ", "USER")
_LIMIT_SIGNALS = frozenset({signal.SIGXCPU, signal.SIGXFSZ, signal.SIGKILL})


@dataclass(frozen=True)
class Budget:
    seconds: float
    started: float

    @classmethod
    def start(cls, seconds: float) -> Budget:
        return cls(seconds=seconds, started=time.monotonic())

    def spent(self) -> bool:
        return time.monotonic() - self.started >= self.seconds

    def cpu_seconds(self) -> int:
        return max(1, math.ceil(self.seconds))


@dataclass(frozen=True)
class Exited:
    code: int


class Stopped(enum.Enum):
    TIMEOUT = "timeout"
    LIMIT = "limit"
    CANCELLED = "cancelled"


ProcessEnd = Exited | Stopped


def kept_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = {key: os.environ[key] for key in KEPT_ENV if key in os.environ}
    if extra:
        env.update(extra)
    return env


def string_env(raw: object) -> dict[str, str] | None:
    if not isinstance(raw, dict):
        return None
    env: dict[str, str] = {}
    for key, value in raw.items():
        if isinstance(key, str) and isinstance(value, str):
            env[key] = value
    return env


def rlimit_preexec(budget: Budget) -> Callable[[], None]:
    settings = get_settings()
    wanted = (
        (resource.RLIMIT_CPU, budget.cpu_seconds()),
        (resource.RLIMIT_NPROC, settings.operator_rlimit_nproc),
        (resource.RLIMIT_NOFILE, settings.operator_rlimit_nofile),
        (resource.RLIMIT_FSIZE, settings.operator_rlimit_fsize_bytes),
        # Last, so a tight address space cannot stop the calls before it.
        (resource.RLIMIT_AS, settings.operator_rlimit_as_bytes),
    )
    limits = tuple((kind, _below_hard(kind, value)) for kind, value in wanted)

    # Runs between fork and exec in a multithreaded worker, so it only calls setrlimit.
    def apply() -> None:
        for kind, value in limits:
            resource.setrlimit(kind, (value, value))

    return apply


def _below_hard(kind: int, value: int) -> int:
    _soft, hard = resource.getrlimit(kind)
    if hard == resource.RLIM_INFINITY:
        return value
    return min(value, hard)


def killed_by_limit(code: int) -> bool:
    return code < 0 and -code in _LIMIT_SIGNALS


def wait_process_group(
    process: subprocess.Popen[bytes],
    cancel: CancelWatch,
    budget: Budget,
) -> ProcessEnd:
    while True:
        try:
            code = process.wait(timeout=0.2)
        except subprocess.TimeoutExpired:
            if cancel.cancelled:
                kill_process_group(process.pid)
                return _ended(_reap(process), cancel, budget)
            if budget.spent():
                kill_process_group(process.pid)
                _reap(process)
                return Stopped.TIMEOUT
            continue
        return _ended(code, cancel, budget)


def _ended(code: int, cancel: CancelWatch, budget: Budget) -> ProcessEnd:
    if code != 0 and cancel.cancelled:
        return Stopped.CANCELLED
    if killed_by_limit(code):
        # CPU seconds never outrun wall seconds for one thread, so a busy loop
        # that hits RLIMIT_CPU has also spent its wall clock.
        return Stopped.TIMEOUT if budget.spent() else Stopped.LIMIT
    return Exited(code)


def outcome_from_exit(
    log_path: Path,
    end: ProcessEnd,
    *,
    operator: str,
    detail: str,
) -> OperatorOutcome:
    match end:
        case Exited(code=0):
            append_log(log_path, exited_message(operator, 0, detail), level="INFO")
            return OperatorOutcome("success", "exit 0")
        case Exited(code=code):
            append_log(log_path, exited_message(operator, code, detail), level="ERROR")
            return OperatorOutcome("failed", f"exit {code}")
        case Stopped.TIMEOUT:
            append_log(
                log_path,
                failed_message(operator, "timeout; process group killed"),
                level="ERROR",
            )
            return OperatorOutcome("failed", "timeout")
        case Stopped.LIMIT:
            append_log(
                log_path,
                failed_message(operator, "resource limit exceeded"),
                level="ERROR",
            )
            return OperatorOutcome("failed", "resource limit exceeded")
        case Stopped.CANCELLED:
            append_log(log_path, cancelled_message(operator), level="WARN")
            return OperatorOutcome("cancelled", "process group killed")
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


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
