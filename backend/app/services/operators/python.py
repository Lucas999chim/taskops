"""Run Python in a separate interpreter process.

Two modes are supported:

* ``inline`` (default) executes ``config.code`` from stdin through the existing
  isolated bootstrap. A legacy config that carries a path key but no ``mode``
  is still refused, so existing inline DAGs keep their exact contract.
* ``file`` executes a ``.py`` file relative to ``PYTHON_SCRIPTS_DIR``. The path
  is resolved strictly inside that root: absolute paths, ``..``, non-``.py``
  files, missing files, and symlinks that escape the root are refused.

Both modes inject direct-parent XCom JSON as ``TASKOPS_XCOM_JSON`` (and direct
downstream ids as ``TASKOPS_DOWNSTREAM_IDS``). The interpreter is a new process
group with the existing rlimits, timeout, and cancel handling. A private socket
pair carries ``taskops.get_connection`` requests back to a parent-side broker;
this module never reads a credential and the child never sees the TaskOps
database URL or the credential key.
"""

from __future__ import annotations

import os
import subprocess
import sys
import threading
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log, logged_streams, using_masker
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.identity import OperatorIdentityError, operator_popen_kwargs
from app.services.operators.log_text import (
    failed_message,
    refused,
    running_message,
    started_message,
)
from app.services.operators.process_group import (
    Budget,
    Exited,
    Stopped,
    kept_env,
    operator_new_session,
    outcome_from_exit,
    rlimit_preexec,
    wait_process_group,
)
from app.services.operators.python_script import (
    FILE_KEYS,
    MODE_FILE,
    MODE_INLINE,
    ScriptError,
    check_config,
    injected_env,
    merged_env,
    mode_of,
    resolve_script,
    run_file,
    script_args,
    with_context_env,
)
from app.services.operators.python_skip import (
    ChildSignal,
    read_child_signal,
    skip_outcome,
)
from app.services.operators.types import OperatorOutcome
from app.services.python_sdk.broker import ConnectionBroker, taskops_sdk_root
from app.services.workdirs import OUTSIDE_WORKDIR, OutsideWorkdir, attempt_dir
from app.services.xcom import placeholder_spans

# CPython exits 1 on MemoryError, EMFILE, and EFBIG rather than dying from a
# signal, so the child reports those through a private pipe. ``python -I``
# ignores PYTHONPATH, so the bootstrap adds the SDK directory explicitly and
# publishes only the broker file descriptor number in the child environment.
_BOOTSTRAP = """\
def _taskops_report_skip(fd, message):
    import os
    if message is None:
        message = ""
    text = (message if isinstance(message, str) else str(message)).strip()
    if text:
        text = text.splitlines()[0].strip()
    if not text:
        text = "skipped by operator"
    try:
        os.write(fd, b"S" + text.encode("utf-8", "replace")[:4000])
    except OSError:
        pass


def _taskops_main():
    import errno, os, sys
    flag = int(sys.argv[1])
    broker_fd = sys.argv[2]
    os.environ["TASKOPS_BROKER_FD"] = broker_fd
    sys.path.insert(0, sys.argv[3])
    sys.argv = ["-"]
    from taskops import TaskSkipException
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
    source = sys.stdin.buffer.read()
    code = compile(source, "<stdin>", "exec")
    try:
        exec(code, {"__name__": "__main__"})
    except TaskSkipException as skip:
        _taskops_report_skip(flag, skip.args[0] if skip.args else None)
    return 0


raise SystemExit(_taskops_main())
"""


def run_python(
    *,
    source: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float | None,
    cwd: str,
    extra_env: dict[str, str] | None = None,
    operator: str = "python",
    run_dir: Path | None = None,
    announce: bool = True,
    allowed_connection_team_ids: frozenset[int] | None = None,
    local_variables: Mapping[str, str] | None = None,
) -> OperatorOutcome:
    """Run one source string in an isolated interpreter.

    ``announce`` is false for a sensor poke after its first wake, so a waiting
    node does not write a fresh start/exit pair to the log every interval.
    """
    if announce:
        append_log(log_path, started_message(operator), level="INFO")
    if not isinstance(source, str) or source.strip() == "":
        append_log(log_path, failed_message(operator, "inline source is required"), level="ERROR")
        return OperatorOutcome("failed", "inline source is required", retryable=False)
    syntax = check_python_syntax(source)
    if syntax is not None:
        # The child's traceback would print the offending source line, so a
        # snippet that cannot compile never starts a process.
        detail = syntax_failure_text(source, syntax)
        append_log(log_path, failed_message(operator, detail), level="ERROR")
        return OperatorOutcome("failed", detail, retryable=False)
    if announce:
        append_log(log_path, running_message(operator, "inline interpreter"), level="INFO")
    flag_read, flag_write = os.pipe()
    broker = ConnectionBroker(
        log_path=log_path,
        workdir=cwd,
        run_dir=run_dir,
        cancel=cancel,
        allowed_connection_team_ids=allowed_connection_team_ids,
        local_variables=local_variables,
    )
    broker.start()
    signal = ChildSignal("none")
    try:
        with logged_streams(
            log_path,
            masker=broker.masker,
            demote_protocol_lines=True,
        ) as (stdout_handle, stderr_handle):
            budget = Budget.start(timeout_seconds)
            try:
                process = subprocess.Popen(
                    [
                        sys.executable,
                        "-I",
                        "-c",
                        _BOOTSTRAP,
                        str(flag_write),
                        str(broker.child_fd()),
                        taskops_sdk_root(),
                    ],
                    stdin=subprocess.PIPE,
                    stdout=stdout_handle,
                    stderr=stderr_handle,
                    cwd=cwd,
                    env=kept_env(extra_env),
                    start_new_session=operator_new_session(),
                    pass_fds=(flag_write, broker.child_fd()),
                    preexec_fn=rlimit_preexec(budget),
                    **operator_popen_kwargs(),
                )
            except OperatorIdentityError as exc:
                append_log(log_path, failed_message(operator, str(exc)), level="ERROR")
                return OperatorOutcome("failed", str(exc), retryable=False)
            except OSError:
                append_log(log_path, failed_message(operator, "failed to start"), level="ERROR")
                return OperatorOutcome("failed", "failed to start", retryable=False)
            finally:
                os.close(flag_write)
                broker.child_started()
            cancel.bind_process_group(process.pid)
            _feed(process, source.encode("utf-8"))
            end = wait_process_group(process, cancel, budget)
            signal = read_child_signal(flag_read)
    finally:
        os.close(flag_read)
        broker.close()
    if signal.kind == "skipped":
        with using_masker(broker.masker):
            return skip_outcome(log_path, signal.message)
    if isinstance(end, Exited) and end.code != 0 and signal.kind == "limit":
        end = Stopped.LIMIT
    return outcome_from_exit(
        log_path, end, operator=operator, detail="inline interpreter", announce=announce
    )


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

# One admission ceiling keeps the syntax pre-check and the interpreter start
# from copying an unbounded source string. CPython can also exhaust its parser
# stack on a much smaller but deeply nested program; ``check_python_syntax``
# reports that as a fixed "too complex" hint instead of raising.
MAX_PYTHON_SOURCE_BYTES = 1024 * 1024
TOO_COMPLEX_MESSAGE = "SyntaxError: source is too complex to compile"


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
    if len(source.encode("utf-8", errors="surrogatepass")) > MAX_PYTHON_SOURCE_BYTES:
        return PythonSyntax(
            line=1,
            message=f"SyntaxError: source exceeds {MAX_PYTHON_SOURCE_BYTES} bytes",
        )
    try:
        masked = _mask_copy(source)
        compile(masked, "<stdin>", "exec")
    except (MemoryError, RecursionError):
        # CPython 3.14 raises MemoryError for a parser stack overflow and
        # RecursionError for compiler recursion; neither may reach the API or
        # the worker as an internal error.
        return PythonSyntax(line=1, message=TOO_COMPLEX_MESSAGE)
    except SyntaxError as err:
        detail = err.msg or "invalid syntax"
        return PythonSyntax(line=err.lineno or 1, message=f"{type(err).__name__}: {detail}")
    except ValueError as err:
        return PythonSyntax(line=1, message=f"SyntaxError: {err}")
    return None


def syntax_failure_text(source: str, found: PythonSyntax) -> str:
    """One log line in ``SyntaxError: <msg> (line N)`` form, never source text.

    CPython usually keeps the offending line in ``SyntaxError.text`` and the
    traceback prints it. ``check_python_syntax`` reads only ``msg``; as a
    second guard, a message that happens to repeat a source line is replaced
    with a generic one, so no snippet payload reaches the attempt log.
    """
    detail = found.message
    if any(line.strip() and line.strip() in detail for line in source.splitlines()):
        detail = "SyntaxError: invalid syntax"
    return f"{detail} (line {found.line})"


def _context(cwd: str, ctx: AttemptCtx, mode: str) -> dict[str, object]:
    return {
        "run_id": ctx.run_id,
        "dag_id": ctx.dag_id,
        "attempt_id": ctx.attempt_id,
        "node_id": ctx.node_id,
        "mode": mode,
        "workdir": cwd,
        "run_dir": str(ctx.run_dir),
        "attempt": ctx.attempt,
        "retry_index": ctx.retry_index,
        "macros": ctx.macros,
    }


def _with_context(
    extra_env: dict[str, str], ctx: AttemptCtx, mode: str, cwd: str
) -> dict[str, str]:
    return with_context_env(extra_env, **_context(cwd, ctx, mode))


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        mode = mode_of(ctx.config)
    except ScriptError as exc:
        append_log(ctx.log_path, failed_message("python", exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=False)
    # A legacy node that carries a path key but no explicit mode keeps the old
    # inline-only refusal instead of silently running a mounted script.
    if mode == MODE_INLINE and any(key in ctx.config for key in FILE_KEYS):
        return refused(ctx.log_path, "python", "inline source only")
    keep = ctx.config.get("keep_working_directory") is True
    injected = injected_env(
        parents=ctx.parents,
        typed=ctx.typed,
        downstream=ctx.downstream,
    )
    extra_env = merged_env(ctx.config, injected) or {}
    if mode == MODE_FILE:
        try:
            script = resolve_script(ctx.config)
            args = script_args(ctx.config)
        except ScriptError as exc:
            append_log(ctx.log_path, failed_message("python", exc.reason), level="ERROR")
            return OperatorOutcome("failed", exc.reason, retryable=False)
        try:
            with attempt_dir(ctx.dag_id, ctx.attempt_id, ctx.node_id, keep=keep) as cwd:
                return run_file(
                    script=script,
                    args=args,
                    log_path=ctx.log_path,
                    cancel=ctx.cancel,
                    timeout_seconds=ctx.timeout_seconds,
                    cwd=cwd,
                    extra_env=_with_context(extra_env, ctx, mode, cwd),
                    operator="python",
                    run_dir=ctx.run_dir,
                    allowed_connection_team_ids=ctx.allowed_connection_team_ids,
                    local_variables=ctx.local_variables,
                )
        except OutsideWorkdir:
            append_log(ctx.log_path, OUTSIDE_WORKDIR, level="ERROR")
            return OperatorOutcome("failed", OUTSIDE_WORKDIR)
    try:
        with attempt_dir(ctx.dag_id, ctx.attempt_id, ctx.node_id, keep=keep) as cwd:
            return run_python(
                source=ctx.config.get("code", ""),
                log_path=ctx.log_path,
                cancel=ctx.cancel,
                timeout_seconds=ctx.timeout_seconds,
                cwd=cwd,
                extra_env=_with_context(extra_env, ctx, mode, cwd),
                run_dir=ctx.run_dir,
                allowed_connection_team_ids=ctx.allowed_connection_team_ids,
                local_variables=ctx.local_variables,
            )
    except OutsideWorkdir:
        append_log(ctx.log_path, OUTSIDE_WORKDIR, level="ERROR")
        return OperatorOutcome("failed", OUTSIDE_WORKDIR)


def check(config: dict, _env: CheckEnv) -> str | None:
    return check_config(config, "python")
