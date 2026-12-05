"""Run inline Python in a separate interpreter process.

Phase 1 accepts source text only. ``execute`` refuses a path, file, or script
name before the interpreter starts. The interpreter is a new isolated process, not an
in-process call. Cancel kills that process group. This module does not read host
or data-source credentials.
"""

from __future__ import annotations

import os
import subprocess
import sys
import threading
from dataclasses import dataclass
from pathlib import Path

from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log, logged_stdout
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import failed_message, refused, running_message, started_message
from app.services.operators.process_group import (
    Budget,
    Exited,
    Stopped,
    kept_env,
    operator_new_session,
    outcome_from_exit,
    rlimit_preexec,
    string_env,
    wait_process_group,
)
from app.services.operators.types import OperatorOutcome
from app.services.workdirs import OUTSIDE_WORKDIR, OutsideWorkdir, attempt_dir
from app.services.xcom import placeholder_spans

FILE_KEYS = ("path", "file", "script", "script_path", "filename")

# CPython exits 1 on MemoryError, EMFILE, and EFBIG rather than dying from a
# signal, so the child reports those through a private pipe.
_BOOTSTRAP = """\
def _bootstrap():
    import errno, os, sys
    flag = int(sys.argv[1])
    sys.argv = ["-"]
    shown = sys.excepthook
    def hook(kind, value, traceback):
        if issubclass(kind, MemoryError) or (
            issubclass(kind, OSError)
            and value.errno in (errno.ENOMEM, errno.EMFILE, errno.EFBIG)
        ):
            try:
                os.write(flag, b"1")
            except OSError:
                pass
        shown(kind, value, traceback)
    sys.excepthook = hook
    del globals()["_bootstrap"]
    return compile(sys.stdin.buffer.read(), "<stdin>", "exec")
exec(_bootstrap())
"""


def run…