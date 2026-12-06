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
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

from app.config import get_settings
from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log, log_message, logged_stdout
from app.services.operators.identity import (
    OperatorIdentityError,
    hand_to_operator,
    operator_identity,
    operator_popen_kwargs,
)
from app.services.operators.log_text import failed_message, running_message, started_message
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

MODE_INLINE = "inline"
MODE_FILE = "file"
MODES = (MODE_INLINE, MODE_FILE)
DEFAULT_SCRIPTS_DIR = "/scripts"

_ARGS_MAX = 64
_ARG_MAX_CHARS = 4096
_BRANCH_LINE = re.compile(r"^BRANCH\s+(.*)$")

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
    with logged_stdout(log_path) as handle:
        try:
            process = subprocess.Popen(
                [sys.executable, str(launch), *args],
                stdin=subprocess.DEVNULL,
                stdout=handle,
                stderr=subprocess.STDOUT,
                cwd=cwd,
                env=kept_env(extra_env),
                start_new_session=operator_new_session(),
                preexec_fn=rlimit_preexec(budget),
                **identity,
            )
        except OSError:
            append_log(log_path, failed_message(operator, "failed to start"), level="ERROR")
            return OperatorOutcome("failed", "failed to start", retryable=False)
        cancel.bind_process_group(process.pid)
        end = wait_process_group(process, cancel, budget)
    return outcome_from_exit(
        log_path,
        end,
        operator=operator,
        detail=f"script {script.name}",
    )


def _operator_script(script: Path, cwd: str) -> Path:
    """Return a script path the dropped operator account can read.

    A read-only host mount may be owned by a uid the operator account cannot
    read. The source stays untouched: the worker copies it into the attempt
    work directory, which the operator already owns. Without a configured
    account this returns the mounted path unchanged.
    """
    identity = operator_identity()
    if identity is None or _readable_by(script, identity.uid, identity.gid):
        return script
    copy = Path(cwd) / f"taskops-{script.name}"
    shutil.copyfile(script, copy)
    os.chmod(copy, 0o640)
    hand_to_operator(copy)
    return copy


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
