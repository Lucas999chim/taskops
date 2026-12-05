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


def run_python(
    *,
    source: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float | None,
    cwd: str,
    extra_env: dict[str, str] | None = None,
) -> OperatorOutcome:
    append_log(log_path, started_message("python"), level="INFO")
    if not isinstance(source, str) or source.strip() == "":
        append_log(log_path, failed_message("python", "inline source is required"), level="ERROR")
        return OperatorOutcome("failed", "inline source is required")
    append_log(log_path, running_message("python", "inline interpreter"), level="INFO")
    flag_read, flag_write = os.pipe()
    try:
        with logged_stdout(log_path) as handle:
            budget = Budget.start(timeout_seconds)
            try:
                process = subprocess.Popen(
                    [sys.executable, "-I", "-c", _BOOTSTRAP, str(flag_write)],
                    stdin=subprocess.PIPE,
                    stdout=handle,
                    stderr=subprocess.STDOUT,
                    cwd=cwd,
                    env=kept_env(extra_env),
                    start_new_session=operator_new_session(),
                    pass_fds=(flag_write,),
                    preexec_fn=rlimit_preexec(budget),
                )
            except OSError:
                append_log(log_path, failed_message("python", "failed to start"), level="ERROR")
                return OperatorOutcome("failed", "failed to start")
            finally:
                os.close(flag_write)
            cancel.bind_process_group(process.pid)
            _feed(process, source.encode("utf-8"))
            end = wait_process_group(process, cancel, budget)
        if isinstance(end, Exited) and end.code != 0 and _flagged(flag_read):
            end = Stopped.LIMIT
    finally:
        os.close(flag_read)
    return outcome_from_exit(log_path, end, operator="python", detail="inline interpreter")


def _flagged(flag_read: int) -> bool:
    os.set_blocking(flag_read, False)
    try:
        return os.read(flag_read, 1) != b""
    except BlockingIOError:
        return False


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


_COMPILE_ATOM = "None"


@dataclass(frozen=True)
class PythonSyntax:
    line: int
    message: str


def _mask_expression(match_text: str) -> str:
    breaks = "\n" * match_text.count("\n")
    return f"({breaks}{_COMPILE_ATOM})"


def _mask_copy(source: str) -> str:
    parts: list[str] = []
    cursor = 0
    for span in placeholder_spans(source):
        parts.append(source[cursor : span.start])
        parts.append(_mask_expression(source[span.start : span.end]))
        cursor = span.end
    parts.append(source[cursor:])
    return "".join(parts)


def check_python_syntax(source: str) -> PythonSyntax | None:
    if source == "":
        return None
    masked = _mask_copy(source)
    try:
        compile(masked, "<stdin>", "exec")
    except SyntaxError as err:
        detail = err.msg or "invalid syntax"
        return PythonSyntax(line=err.lineno or 1, message=f"{type(err).__name__}: {detail}")
    return None


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    if any(key in ctx.config for key in FILE_KEYS):
        return refused(ctx.log_path, "python", "inline source only")
    keep = ctx.config.get("keep_working_directory") is True
    try:
        with attempt_dir(ctx.dag_id, ctx.attempt_id, ctx.node_id, keep=keep) as cwd:
            return run_python(
                source=ctx.config.get("code", ""),
                log_path=ctx.log_path,
                cancel=ctx.cancel,
                timeout_seconds=ctx.timeout_seconds,
                cwd=cwd,
                extra_env=string_env(ctx.config.get("env")),
            )
    except OutsideWorkdir:
        append_log(ctx.log_path, OUTSIDE_WORKDIR, level="ERROR")
        return OperatorOutcome("failed", OUTSIDE_WORKDIR)


def check(config: dict, _env: CheckEnv) -> str | None:
    if any(key in config for key in FILE_KEYS):
        return "python: inline source only"
    source = config.get("code")
    if not isinstance(source, str) or source.strip() == "":
        return "python: inline source is required"
    return None
