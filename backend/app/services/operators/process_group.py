"""Wait on a command started in its own session and kill that process group.

bash, python, ssh, and timedelta share this wait. Cancel and timeout both signal the
group, not only the direct child.
"""

from __future__ import annotations

import ctypes
import enum
import math
import os
import re
import resource
import signal
import subprocess
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Never

from app.config import Settings, get_settings
from app.services import artifact_trace
from app.services.cancel_watch import CancelWatch, kill_process_group
from app.services.logs import append_log
from app.services.operators.identity import operator_env_overrides, operator_identity
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    failed_message,
)
from app.services.operators.types import OperatorOutcome

KEPT_ENV = ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TZ", "USER")
ENV_KEY_PATTERN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*\Z")
_LIMIT_SIGNALS = frozenset({signal.SIGXCPU, signal.SIGXFSZ, signal.SIGKILL})

# Loaded once before any fork. Calling ctypes.CDLL inside ``preexec_fn`` would
# run the dynamic loader in a forked child of a multithreaded process.
try:
    import ctypes

    _LIBC: object | None = ctypes.CDLL(None, use_errno=True)
except (ImportError, OSError):
    ctypes = None  # type: ignore[assignment]
    _LIBC = None
_PR_SET_PDEATHSIG = 1


@dataclass(frozen=True)
class Budget:
    """A wall-clock budget. ``seconds=None`` means unbounded.

    Node mode gives the process-group slot the only deadline: the runner and
    its operator must not impose a second, hidden clock. Legacy mode still uses
    a budget when a node or the environment opts in.
    """

    seconds: float | None
    started: float

    @classmethod
    def start(cls, seconds: float | None) -> Budget:
        return cls(seconds=seconds, started=time.monotonic())

    @property
    def bounded(self) -> bool:
        return self.seconds is not None

    def spent(self) -> bool:
        if self.seconds is None:
            return False
        return time.monotonic() - self.started >= self.seconds

    def cpu_seconds(self) -> int | None:
        if self.seconds is None:
            return None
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
    # Root's HOME is not readable by a dropped operator account. Point the
    # child at its own home and name before an operator overrides them.
    env.update(operator_env_overrides())
    if extra:
        env.update(extra)
    artifact_trace.inject_env(env)
    return env


def validate_env_key(key: str) -> str:
    if ENV_KEY_PATTERN.fullmatch(key) is None:
        raise ValueError(
            f"env key {key!r} must match [A-Za-z_][A-Za-z0-9_]*"
        )
    return key


def env_keys_config_error(config: Mapping[str, object] | None) -> str | None:
    if not isinstance(config, Mapping):
        return None
    raw = config.get("env")
    if raw is None:
        return None
    if not isinstance(raw, Mapping):
        return None
    for key in raw:
        if not isinstance(key, str):
            return "env keys must be strings matching [A-Za-z_][A-Za-z0-9_]*"
        try:
            validate_env_key(key)
        except ValueError as exc:
            return str(exc)
    return None


def string_env(raw: object) -> dict[str, str] | None:
    if not isinstance(raw, dict):
        return None
    env: dict[str, str] = {}
    for key, value in raw.items():
        if isinstance(key, str) and isinstance(value, str):
            validate_env_key(key)
            env[key] = value
    return env


def operator_new_session() -> bool:
    """Whether an operator subprocess should lead its own session.

    Legacy execution starts every bash/python/ssh/timedelta child in a new
    session so the worker can kill only that operator's group. A node runner is
    already the leader of the executable node's process group: descendants must
    stay in that group so one ``killpg`` reaches the whole tree.
    """
    return os.environ.get("NODE_RUNNER_PROCESS_GROUP") != "1"


def rlimit_preexec(budget: Budget) -> Callable[[], None]:
    settings = get_settings()
    wanted: list[tuple[int, int]] = []
    cpu = budget.cpu_seconds()
    if cpu is not None:
        wanted.append((resource.RLIMIT_CPU, cpu))
    wanted.extend(
        (
            (resource.RLIMIT_NOFILE, settings.operator_rlimit_nofile),
            (resource.RLIMIT_FSIZE, settings.operator_rlimit_fsize_bytes),
            # Last, so a tight address space cannot stop the calls before it.
            (resource.RLIMIT_AS, settings.operator_rlimit_as_bytes),
        )
    )
    # A fork bomb inside one operator must not take the worker down with it.
    # RLIMIT_NPROC counts every process and thread of the real UID, so it is
    # only safe for an operator account that is not the worker's own account.
    if (nproc := _nproc_limit(settings)) > 0:
        wanted.append((resource.RLIMIT_NPROC, nproc))
    limits = tuple((kind, _below_hard(kind, value)) for kind, value in wanted)

    # Runs between fork and exec in a multithreaded worker, so it only calls
    # setrlimit and prctl.
    def apply() -> None:
        for kind, value in limits:
            resource.setrlimit(kind, (value, value))
        set_parent_death_signal()

    return apply


def _nproc_limit(settings: object) -> int:
    """The RLIMIT_NPROC value to apply to one operator child, or 0.

    The limit is per real UID. Applying it to the worker's own account would
    cap the worker, the API, and every thread of the desktop session that
    shares that account, not just the operator. It therefore applies by
    default only when the operator drops to a dedicated account
    (``OPERATOR_RUN_AS_USER``). An explicit ``OPERATOR_MAX_PROCS`` is always
    honoured, because whoever sets it chose the number; 0 disables the limit.
    "Explicit" means pydantic saw the field, so a value in the environment,
    ``.env``, or a compose file all count. A value equal to the built-in
    default is not treated as a choice: the compose template always passes
    ``256``, and that must not pin the cap onto a shared worker account.
    """
    default = int(Settings.model_fields["operator_max_procs"].default)
    value = int(getattr(settings, "operator_max_procs", 0))
    if value <= 0:
        return 0
    if (
        "operator_max_procs" in getattr(settings, "model_fields_set", frozenset())
        and value != default
    ):
        return value
    identity = operator_identity()
    if identity is None or identity.uid == os.geteuid():
        return 0
    return value


def set_parent_death_signal() -> None:
    """Ask Linux to kill this process when its parent dies.

    Used by the node runner for itself and by every operator subprocess in
    ``preexec_fn``. The signal is not inherited across ``fork``, so each child
    sets it again. Platforms without ``prctl`` stay unsupported for orphan
    safety, matching the ADR.
    """
    if _LIBC is None:
        return
    try:
        _LIBC.prctl(_PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
    except (OSError, AttributeError):
        return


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
    announce: bool = True,
) -> OperatorOutcome:
    """Map one process end to an outcome.

    ``announce`` is false for a rescheduling sensor after its first wake: the
    process still runs, but the operator start/exit bookkeeping is written once
    instead of on every poke.
    """
    match end:
        case Exited(code=0):
            if announce:
                append_log(log_path, exited_message(operator, 0, detail), level="INFO")
            return OperatorOutcome("success", "exit 0")
        case Exited(code=code):
            if announce:
                append_log(log_path, exited_message(operator, code, detail), level="ERROR")
            return OperatorOutcome("failed", f"exit {code}")
        case Stopped.TIMEOUT:
            if announce:
                append_log(
                    log_path,
                    failed_message(operator, "timeout; process group killed"),
                    level="ERROR",
                )
            return OperatorOutcome("failed", "timeout", retryable=False)
        case Stopped.LIMIT:
            if announce:
                append_log(
                    log_path,
                    failed_message(operator, "resource limit exceeded"),
                    level="ERROR",
                )
            return OperatorOutcome("failed", "resource limit exceeded")
        case Stopped.CANCELLED:
            if announce:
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
