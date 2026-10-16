"""Run inline Python in a separate interpreter process.

Phase 1 accepts source text only. A path, file, or script name is refused
before this module runs. The interpreter is a new process (`python -`), not
an in-process call. Cancel kills that process group. This module does not
read host or data-source credentials.
"""

from __future__ import annotations

import os
import subprocess
import sys
import threading
from pathlib import Path

from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log, logged_stdout
from app.services.operators.log_text import failed_message, running_message, started_message
from app.services.operators.process_group import kept_env, outcome_from_exit, wait_process_group
from app.services.operators.types import OperatorOutcome


def run_python(
    *,
    source: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float,
    cwd: str | None = None,
    extra_env: dict[str, str] | None = None,
) -> OperatorOutcome:
    append_log(log_path, started_message("python"), level="INFO")
    if not isinstance(source, str) or source.strip() == "":
        append_log(log_path, failed_message("python", "inline source is required"), level="ERROR")
        return OperatorOutcome("failed", "inline source is required")
    workdir = cwd or os.getcwd()
    if not os.path.isdir(workdir):
        append_log(log_path, failed_message("python", f"cwd does not exist: {workdir}"), level="ERROR")
        return OperatorOutcome("failed", "cwd does not exist")
    append_log(log_path, running_message("python", "inline interpreter"), level="INFO")
    with logged_stdout(log_path) as handle:
        try:
            process = subprocess.Popen(
                [sys.executable, "-I", "-"],
                stdin=subprocess.PIPE,
                stdout=handle,
                stderr=subprocess.STDOUT,
                cwd=workdir,
                env=kept_env(extra_env),
                start_new_session=True,
            )
        except OSError:
            append_log(log_path, failed_message("python", "failed to start"), level="ERROR")
            return OperatorOutcome("failed", "failed to start")
        cancel.bind_process_group(process.pid)
        _feed(process, source.encode("utf-8"))
        code = wait_process_group(process, cancel, timeout_seconds)
    return outcome_from_exit(log_path, code, cancel, operator="python", detail="inline interpreter")


def _feed(process: subprocess.Popen[bytes], payload: bytes) -> None:
    stdin = process.stdin
    if stdin is None:
        return

    def _write() -> None:
        try:
            stdin.write(payload)
            stdin.close()
        except (BrokenPipeError, OSError):
            pass

    threading.Thread(target=_write, name="python-stdin", daemon=True).start()
