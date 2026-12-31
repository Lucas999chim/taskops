"""Mounted Python script files shared by the ``python`` and ``python_branch`` operators.

A script file is resolved inside the read-only directory named by
``PYTHON_SCRIPTS_DIR`` (default ``/scripts``). The path must stay relative:
absolute paths, ``..`` segments, and symlinks that resolve outside the root are
refused before the interpreter starts. The interpreter runs in its own process
group with the same rlimits, timeout, and cancel handling as inline Python.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import subprocess
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from app.config import get_settings
from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log, log_message, logged_streams, using_masker
from app.services.operators.identity import (
    OperatorIdentityError,
    operator_identity,
    operator_popen_kwargs,
)
from app.services.operators.log_text import failed_message, running_message, started_message
from app.services.operators.python_skip import (
    ChildSignal,
    read_child_signal,
    skip_outcome,
)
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
from app.services.python_sdk.broker import (
    ConnectionBroker,
    taskops_context,
    taskops_sdk_root,
)

MODE_INLINE = "inline"
MODE_FILE = "file"
MODES = (MODE_INLINE, MODE_FILE)
DEFAULT_SCRIPTS_DIR = "/scripts"

# File-mode scripts run through the same private skip pipe as inline scripts.
# The wrapper keeps argv, __file__, and sys.path[0] identical to running the
# script directly, and turns TaskSkipException into a skip signal + exit 0.
_FILE_BOOTSTRAP = """\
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
    import os, runpy, sys
    flag = int(sys.argv[1])
    script = sys.argv[2]
    sys.argv = [script, *sys.argv[3:]]
    sys.path[0] = os.path.dirname(os.path.abspath(script))
    from taskops import TaskSkipException
    try:
        runpy.run_path(script, run_name="__main__")
    except TaskSkipException as skip:
        _taskops_report_skip(flag, skip.args[0] if skip.args else None)


_taskops_main()
"""

_ARGS_MAX = 64
_ARG_MAX_CHARS = 4096
_BRANCH_LINE = re.compile(r"^BRANCH\s+(.*)$")

LIST_MAX_DEPTH = 6
LIST_MAX_SCRIPTS = 500
LIST_MAX_SCANNED_ENTRIES = 5000

FILE_KEYS = ("script", "path", "file", "script_path", "filename")


class ScriptError(Exception):
    """A script path or parameter is not allowed. It is never retryable."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


class BranchOutputError(Exception):
    """The branch script did not publish a valid direct-downstream selection."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class BranchSelection:
    node_ids: tuple[str, ...]


def mode_of(config: dict) -> str:
    """``file`` only when explicitly requested; everything else is inline."""
    mode = config.get("mode")
    if mode is None or mode == "":
        return MODE_INLINE
    if mode not in MODES:
        raise ScriptError("mode must be inline or file")
    return mode


def scripts_root() -> Path:
    return Path(get_settings().python_scripts_dir).expanduser().resolve()


def list_scripts() -> dict[str, object]:
    """Safely walk ``PYTHON_SCRIPTS_DIR`` read-only and list regular ``.py`` files.

    Never raises for a missing or unreadable root and never discloses absolute
    host paths. Symlinks (file and directory), hidden names, and ``__pycache__``
    are skipped, and traversal is bounded by depth and entry caps.
    """
    empty: dict[str, object] = {
        "root_configured": False,
        "scripts": [],
        "truncated": False,
    }
    raw_root = get_settings().python_scripts_dir
    if not raw_root or not raw_root.strip():
        return empty
    try:
        root = Path(raw_root).expanduser().resolve(strict=True)
        if not root.is_dir():
            return empty
        root_real = Path(os.path.realpath(root))
        # Verify the root itself is readable before reporting root_configured=True.
        with os.scandir(root_real) as initial:
            next(initial, None)
    except (OSError, ValueError, RuntimeError):
        return empty

    scripts: list[str] = []
    truncated = False
    limit_hit = False
    scanned = 0
    stack: list[tuple[Path, tuple[str, ...], int]] = [(root_real, (), 0)]

    while stack and not limit_hit:
        current_dir, rel_parts, depth = stack.pop()
        try:
            with os.scandir(current_dir) as it:
                entries = sorted(it, key=lambda entry: entry.name)
        except OSError:
            continue

        subdirs: list[tuple[Path, tuple[str, ...], int]] = []
        for entry in entries:
            scanned += 1
            if scanned > LIST_MAX_SCANNED_ENTRIES:
                truncated = True
                limit_hit = True
                break
            name = entry.name
            if name.startswith(".") or name == "__pycache__":
                continue
            try:
                if entry.is_symlink():
                    continue
                resolved_entry = Path(os.path.realpath(entry.path))
                if not resolved_entry.is_relative_to(root_real) or resolved_entry == root_real:
                    continue
                if entry.is_dir(follow_symlinks=False):
                    if depth >= LIST_MAX_DEPTH:
                        truncated = True
                        continue
                    subdirs.append((resolved_entry, (*rel_parts, name), depth + 1))
                elif entry.is_file(follow_symlinks=False) and name.endswith(".py"):
                    if len(scripts) >= LIST_MAX_SCRIPTS:
                        truncated = True
                        limit_hit = True
                        break
                    scripts.append("/".join((*rel_parts, name)))
            except (OSError, ValueError):
                continue

        # Push in reverse sorted order so depth-first traversal stays deterministic.
        for item in reversed(subdirs):
            stack.append(item)

    scripts.sort()
    return {
        "root_configured": True,
        "scripts": scripts,
        "truncated": truncated,
    }


def relative_script(config: dict) -> str:
    raw = None
    for key in FILE_KEYS:
        value = config.get(key)
        if isinstance(value, str) and value.strip():
            raw = value
            break
    if raw is None:
        raise ScriptError("script file is required")
    return raw.strip()


def resolve_script(config: dict) -> Path:
    """Resolve a configured script inside ``PYTHON_SCRIPTS_DIR``.

    ``Path.resolve(strict=True)`` follows symlinks, so a link inside the root
    that points outside it is rejected by the same ``is_relative_to`` check as
    ``..`` and an absolute path.
    """
    raw = relative_script(config)
    if len(raw) > _ARG_MAX_CHARS:
        raise ScriptError("script path is too long")
    if "\x00" in raw:
        raise ScriptError("script path must not contain NUL bytes")
    path = Path(raw)
    if path.is_absolute():
        raise ScriptError("script path must be relative")
    if ".." in path.parts:
        raise ScriptError("script path must not contain '..'")
    if path.suffix != ".py":
        raise ScriptError("script path must end in .py")
    root = scripts_root()
    if not root.is_dir():
        raise ScriptError("script root is missing")
    try:
        resolved = (root / path).resolve(strict=True)
    except (FileNotFoundError, OSError, ValueError):
        raise ScriptError("script file is missing") from None
    try:
        inside = resolved.is_relative_to(root)
    except ValueError:
        inside = False
    if not inside:
        raise ScriptError("script path escapes the script root")
    if not resolved.is_file():
        raise ScriptError("script file is missing")
    if resolved.suffix != ".py":
        raise ScriptError("script path must end in .py")
    return resolved


def script_args(config: dict) -> list[str]:
    raw = config.get("args")
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ScriptError("args must be a list of strings")
    if len(raw) > _ARGS_MAX:
        raise ScriptError("args has too many items")
    args: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            raise ScriptError("args must be a list of strings")
        if len(item) > _ARG_MAX_CHARS:
            raise ScriptError("args item is too long")
        args.append(item)
    return args


def injected_env(
    *,
    parents: set[str],
    typed: dict[str, dict[str, object]],
    downstream: tuple[str, ...],
) -> dict[str, str]:
    """Environment every Python operator child can read.

    ``TASKOPS_XCOM_JSON`` holds only direct parents' published values, so a
    script cannot read a sibling that is not upstream of it. The values are
    JSON-serialisable scalars collected by the existing XCom parser.
    """
    visible = {name: typed[name] for name in sorted(parents) if name in typed}
    return {
        "TASKOPS_XCOM_JSON": json.dumps(visible, separators=(",", ":"), ensure_ascii=False),
        "TASKOPS_DOWNSTREAM_IDS": json.dumps(list(downstream), ensure_ascii=False),
    }


def is_script_mode(config: dict) -> bool:
    try:
        return mode_of(config) == MODE_FILE
    except ScriptError:
        return False


def check_config(config: dict, operator: str) -> str | None:
    """Validate mode and path without starting a process."""
    try:
        mode = mode_of(config)
        if mode == MODE_FILE:
            resolve_script(config)
            script_args(config)
            return None
        code = config.get("code")
        if not isinstance(code, str) or code.strip() == "":
            return f"{operator}: inline source is required"
        if any(key in config for key in FILE_KEYS) and config.get("mode") is None:
            return f"{operator}: inline source only"
        return None
    except ScriptError as exc:
        return f"{operator}: {exc.reason}"


def run_inline(
    *,
    source: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float | None,
    cwd: str,
    extra_env: dict[str, str],
    operator: str,
    allowed_connection_team_ids: frozenset[int] | None = None,
    local_variables: Mapping[str, str] | None = None,
) -> OperatorOutcome:
    """Run inline source through the existing bootstrap, with extra env."""
    from app.services.operators.python import run_python

    return run_python(
        source=source,
        log_path=log_path,
        cancel=cancel,
        timeout_seconds=timeout_seconds,
        cwd=cwd,
        extra_env=extra_env,
        allowed_connection_team_ids=allowed_connection_team_ids,
        local_variables=local_variables,
    )


def run_file(
    *,
    script: Path,
    args: list[str],
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float | None,
    cwd: str,
    extra_env: dict[str, str],
    operator: str,
    run_dir: Path | None = None,
    allowed_connection_team_ids: frozenset[int] | None = None,
    local_variables: Mapping[str, str] | None = None,
) -> OperatorOutcome:
    append_log(log_path, started_message(operator), level="INFO")
    append_log(
        log_path,
        running_message(operator, f"script {script.name}"),
        level="INFO",
    )
    budget = Budget.start(timeout_seconds)
    try:
        launch = _operator_script(script, cwd)
        identity = operator_popen_kwargs()
    except OperatorIdentityError as exc:
        append_log(log_path, failed_message(operator, str(exc)), level="ERROR")
        return OperatorOutcome("failed", str(exc), retryable=False)
    broker = ConnectionBroker(
        log_path=log_path,
        workdir=cwd,
        run_dir=run_dir,
        cancel=cancel,
        allowed_connection_team_ids=allowed_connection_team_ids,
        local_variables=local_variables,
    )
    flag_read, flag_write = os.pipe()
    signal = ChildSignal("none")
    broker.start()
    try:
        with logged_streams(
            log_path,
            masker=broker.masker,
            demote_protocol_lines=True,
        ) as (stdout_handle, stderr_handle):
            try:
                process = subprocess.Popen(
                    [
                        sys.executable,
                        "-c",
                        _FILE_BOOTSTRAP,
                        str(flag_write),
                        str(launch),
                        *args,
                    ],
                    stdin=subprocess.DEVNULL,
                    stdout=stdout_handle,
                    stderr=stderr_handle,
                    cwd=cwd,
                    env=_file_env(extra_env, broker),
                    start_new_session=operator_new_session(),
                    pass_fds=(flag_write, broker.child_fd()),
                    preexec_fn=rlimit_preexec(budget),
                    **identity,
                )
            except OSError:
                append_log(log_path, failed_message(operator, "failed to start"), level="ERROR")
                return OperatorOutcome("failed", "failed to start", retryable=False)
            finally:
                os.close(flag_write)
            broker.child_started()
            cancel.bind_process_group(process.pid)
            end = wait_process_group(process, cancel, budget)
            signal = read_child_signal(flag_read)
    finally:
        os.close(flag_read)
        broker.close()
    if signal.kind == "skipped":
        with using_masker(broker.masker):
            return skip_outcome(log_path, signal.message)
    return outcome_from_exit(
        log_path,
        end,
        operator=operator,
        detail=f"script {script.name}",
    )


def _file_env(extra_env: dict[str, str], broker: ConnectionBroker) -> dict[str, str]:
    """Environment for script-file mode: the SDK on PYTHONPATH, broker fd only."""
    env = kept_env(extra_env)
    sdk_root = taskops_sdk_root()
    previous = env.get("PYTHONPATH")
    env["PYTHONPATH"] = sdk_root if not previous else sdk_root + os.pathsep + previous
    env["TASKOPS_BROKER_FD"] = str(broker.child_fd())
    return env


def _operator_script(script: Path, cwd: str) -> Path:
    """Return a script path the dropped operator account can read.

    A read-only host mount may be owned by a uid the operator account cannot
    read. The source stays untouched: the worker copies it into the attempt
    work directory, which the operator owns.

    The work directory is shared across kept attempts and may already contain
    files written by the operator. A predictable copy path would let an
    operator pre-plant a symlink and make root overwrite or chown its target.
    The copy therefore uses a random name and is created with
    ``O_CREAT | O_EXCL | O_NOFOLLOW``; the content, mode, and owner are set on
    that file descriptor only, so no path component is followed.
    """
    identity = operator_identity()
    if identity is None or _readable_by(script, identity.uid, identity.gid):
        return script
    try:
        source_fd = os.open(script, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as exc:
        raise OperatorIdentityError(
            f"cannot read script {script.name}: {exc.strerror}"
        ) from None
    try:
        target, target_fd = _private_script_copy(Path(cwd), script.suffix)
        try:
            _copy_fd(source_fd, target_fd)
            os.fchmod(target_fd, 0o640)
            if os.geteuid() == 0:
                os.fchown(target_fd, identity.uid, identity.gid)
        except OSError as exc:
            target.unlink(missing_ok=True)
            raise OperatorIdentityError(
                f"cannot stage script {script.name}: {exc.strerror}"
            ) from None
        finally:
            os.close(target_fd)
    finally:
        os.close(source_fd)
    return target


def _private_script_copy(cwd: Path, suffix: str) -> tuple[Path, int]:
    """Create a new private file in ``cwd`` without following any symlink."""
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
    for _ in range(16):
        target = cwd / f"taskops-{secrets.token_hex(16)}{suffix or '.py'}"
        try:
            return target, os.open(target, flags, 0o600)
        except FileExistsError:
            continue
    raise OperatorIdentityError("cannot create a private script copy")


def _copy_fd(source: int, target: int) -> None:
    while True:
        chunk = os.read(source, 65536)
        if not chunk:
            return
        view = memoryview(chunk)
        while view:
            written = os.write(target, view)
            view = view[written:]


def _readable_by(path: Path, uid: int, gid: int) -> bool:
    """Approximate the dropped account's read access to ``path``."""
    for candidate in (path, *path.parents):
        try:
            info = candidate.stat()
        except OSError:
            return False
        if info.st_uid == uid:
            permissions = (info.st_mode >> 6) & 0o7
        elif info.st_gid == gid:
            permissions = (info.st_mode >> 3) & 0o7
        else:
            permissions = info.st_mode & 0o7
        needed = 0o4 if candidate == path else 0o1
        if permissions & needed != needed:
            return False
    return True


def merged_env(config: dict, injected: dict[str, str]) -> dict[str, str] | None:
    """Injected values first, then the node's explicit ``env`` overrides them."""
    env = dict(injected)
    explicit = string_env(config.get("env"))
    if explicit:
        env.update(explicit)
    return env or None


def context_env(
    *,
    run_id: int,
    dag_id: int,
    attempt_id: int,
    node_id: str,
    mode: str,
    workdir: str,
    attempt: int = 1,
    retry_index: int = 0,
    macros: Mapping[str, str] | None = None,
    run_dir: str | None = None,
) -> str:
    """JSON attempt identity the ``taskops`` SDK returns from ``get_context``."""
    payload = taskops_context(
        run_id=run_id,
        dag_id=dag_id,
        attempt_id=attempt_id,
        node_id=node_id,
        mode=mode,
        workdir=workdir,
        attempt=attempt,
        retry_index=retry_index,
        macros=macros,
        run_dir=run_dir,
    )
    return json.dumps(payload, separators=(",", ":"), ensure_ascii=False)


def with_context_env(
    extra_env: dict[str, str],
    *,
    macros: Mapping[str, str] | None = None,
    run_dir: str | None = None,
    **context: object,
) -> dict[str, str]:
    """Add the attempt context after node env, so it cannot be overridden."""
    merged = dict(extra_env)
    if run_dir is not None:
        merged["TASKOPS_RUN_DIR"] = run_dir
    merged["TASKOPS_CONTEXT_JSON"] = context_env(
        macros=macros, run_dir=run_dir, **context  # type: ignore[arg-type]
    )
    return merged


def parse_branch_output(text: str, downstream: tuple[str, ...]) -> BranchSelection:
    """Read the last ``BRANCH`` line and validate it against direct children.

    Accepted payloads are a JSON string (``"node_a"``), a list of strings, or
    an empty list. Every id must be an immediate downstream node of the
    ``python_branch`` node. The last marker wins, matching the usual print
    debugging pattern.
    """
    payload: str | None = None
    for raw in text.splitlines():
        line = log_message(raw.strip()).strip()
        match = _BRANCH_LINE.match(line)
        if match:
            payload = match.group(1).strip()
    if payload is None:
        raise BranchOutputError("branch output is missing")
    try:
        parsed = json.loads(payload)
    except json.JSONDecodeError:
        raise BranchOutputError("branch output must be valid JSON") from None
    if isinstance(parsed, str):
        selected: list[str] = [parsed]
    elif isinstance(parsed, list):
        if not all(isinstance(item, str) for item in parsed):
            raise BranchOutputError("branch output must contain node ids")
        selected = list(parsed)
    else:
        raise BranchOutputError("branch output must be a node id or a list of node ids")
    allowed = set(downstream)
    result: list[str] = []
    for node_id in selected:
        if node_id not in allowed:
            raise BranchOutputError(f"branch output is not a direct downstream node: {node_id}")
        if node_id not in result:
            result.append(node_id)
    return BranchSelection(tuple(result))


def branch_output_from_log(log_path: Path, downstream: tuple[str, ...]) -> BranchSelection:
    text = ""
    if log_path.is_file():
        text = log_path.read_text(encoding="utf-8", errors="replace")
    return parse_branch_output(text, downstream)
