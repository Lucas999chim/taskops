"""Wait on a command started in its own session and kill that process group.

bash, python, ssh, and timedelta share this wait. Cancel and timeout both signal the
group, not only the direct child.
"""

from __future__ import annotations

import enum
import ctypes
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
        return time.monotonic() - self.started >= self.secon…