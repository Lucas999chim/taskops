"""SFTP sensor: wait for a matching file and survive across worker wakeups.

Node mode pokes once per wake. The engine parks the attempt between pokes and
stores ``sensor_state["prev_sizes"]`` so the two-listing stability check still
works without holding a connection, a process, or an executable slot.

The sequential executor keeps its blocking loop for compatibility. A debug or
try-run pokes once and reports the would-be wake instead of waiting.
"""

from __future__ import annotations

import fnmatch
import json
import math
import time
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Protocol

from app.database import get_session_factory
from app.services import credentials
from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    refused,
    running_message,
    skipped_message,
    started_message,
    truncate_log_text,
)
from app.services.operators.types import OperatorOutcome
from app.services.xcom import XcomError, xcom_line

_OPERATOR = "sftp_sensor"
SENSOR_POLL_SECONDS = 5
DEFAULT_POKE_INTERVAL_SECONDS = 30
MIN_POKE_INTERVAL_SECONDS = 5
MAX_POKE_INTERVAL_SECONDS = 86_400


class WatchRejected(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


class _Timeout(Exception):
    pass


class _Cancelled(Exception):
    pass


@dataclass(frozen=True)
class Watch:
    host: str
    remote_path: str
    match_pattern: str


@dataclass(frozen=True)
class Controls:
    poke_interval_seconds: float | None
    soft_fail: bool
    require_stable: bool


class _Cancel(Protocol):
    @property
    def cancelled(self) -> bool:
        ...

    def wait(self, timeout: float) -> bool:
        ...


class _Entry(Protocol):
    name: str
    size: int


class _Lister(Protocol):
    host_name: str

    def list_dir(self, remote_dir: str) -> Iterable[_Entry]:
        ...


def parse_watch(config: Mapping[str, object]) -> Watch:
    pattern = config.get("match_pattern")
    if not isinstance(pattern, str) or pattern.strip() == "":
        raise WatchRejected("match pattern is required")
    if "/" in pattern or "\\" in pattern or "\x00" in pattern:
        raise WatchRejected("match pattern is invalid")
    return Watch(
        host=_host(config.get("host")),
        remote_path=_required(config.get("remote_path"), "remote path is required"),
        match_pattern=pattern,
    )


def parse_controls(config: Mapping[str, object]) -> Controls:
    raw_interval = config.get("poke_interval_seconds")
    interval: float | None = None
    if raw_interval is not None:
        if isinstance(raw_interval, bool) or not isinstance(raw_interval, (int, float)):
            raise WatchRejected(
                "poke_interval_seconds must be a number between 5 and 86400"
            )
        interval = float(raw_interval)
        if (
            not math.isfinite(interval)
            or interval < MIN_POKE_INTERVAL_SECONDS
            or interval > MAX_POKE_INTERVAL_SECONDS
        ):
            raise WatchRejected(
                "poke_interval_seconds must be a number between 5 and 86400"
            )
    soft_fail = config.get("soft_fail", False)
    if not isinstance(soft_fail, bool):
        raise WatchRejected("soft_fail must be true or false")
    require_stable = config.get("require_stable", True)
    if not isinstance(require_stable, bool):
        raise WatchRejected("require_stable must be true or false")
    return Controls(
        poke_interval_seconds=interval,
        soft_fail=soft_fail,
        require_stable=require_stable,
    )


def matching_sizes(session: _Lister, watch: Watch) -> dict[str, int]:
    return {
        entry.name: entry.size
        for entry in session.list_dir(watch.remote_path)
        if fnmatch.fnmatchcase(entry.name, watch.match_pattern)
    }


def stable_paths(session: _Lister, watch: Watch, previous: dict[str, int] | None) -> tuple[str, ...]:
    """One listing; return matched paths only when the size snapshot is stable."""
    current = matching_sizes(session, watch)
    if previous is not None and current and current == previous:
        return tuple(sorted(_join(watch.remote_path, name) for name in current))
    return ()


def poll_until_stable(
    session: _Lister,
    watch: Watch,
    *,
    timeout_seconds: float | None,
    cancel: _Cancel,
    poke_interval_seconds: float = SENSOR_POLL_SECONDS,
    require_stable: bool = True,
) -> tuple[str, ...]:
    deadline = (
        None if not timeout_seconds else time.monotonic() + timeout_seconds
    )
    previous: dict[str, int] | None = None
    while True:
        if cancel.cancelled:
            raise _Cancelled
        current = matching_sizes(session, watch)
        if require_stable:
            if previous is not None and current and current == previous:
                return tuple(sorted(_join(watch.remote_path, name) for name in current))
        elif current:
            return tuple(sorted(_join(watch.remote_path, name) for name in current))
        previous = current
        wait_for = poke_interval_seconds
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _Timeout
            wait_for = min(poke_interval_seconds, remaining)
        if cancel.wait(wait_for):
            raise _Cancelled


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        watch = parse_watch(ctx.config)
        controls = parse_controls(ctx.config)
    except WatchRejected as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    try:
        with get_session_factory()() as session:
            sftp = credentials.open_sftp_session(
                session,
                watch.host,
                cancel=ctx.cancel,
                timeout_seconds=ctx.timeout_seconds,
            )
    except credentials.HostNotFound:
        return refused(ctx.log_path, _OPERATOR, "host not found")
    except credentials.HostCredentialMissing:
        return refused(ctx.log_path, _OPERATOR, "host credential is required")
    except credentials.CredentialError:
        return refused(ctx.log_path, _OPERATOR, "credential decrypt failed")
    except credentials.SftpError as exc:
        if exc.reason == "cancelled" or ctx.cancel.cancelled:
            append_log(ctx.log_path, cancelled_message(_OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    except OSError:
        return refused(ctx.log_path, _OPERATOR, "failed to start")
    detail = _detail(ctx.visible, watch)
    previous_round = bool(ctx.sensor_state.get("__round__"))
    if not previous_round:
        append_log(ctx.log_path, started_message(_OPERATOR), level="INFO")
        append_log(ctx.log_path, running_message(_OPERATOR, detail), level="INFO")
    try:
        if ctx.node_mode or ctx.preview:
            outcome = _poke_once(ctx, sftp, watch, controls, detail)
        else:
            outcome = _blocking_poll(ctx, sftp, watch, controls, detail)
    finally:
        sftp.close()
    return outcome


def _poke_once(
    ctx: AttemptCtx,
    sftp: _Lister,
    watch: Watch,
    controls: Controls,
    detail: str,
) -> OperatorOutcome:
    current = matching_sizes(sftp, watch)
    previous_raw = ctx.sensor_state.get("prev_sizes")
    previous = _size_map(previous_raw)
    if controls.require_stable:
        matched = (
            tuple(sorted(_join(watch.remote_path, name) for name in current))
            if previous is not None and current and current == previous
            else ()
        )
    else:
        matched = tuple(sorted(_join(watch.remote_path, name) for name in current))
    if matched:
        return _success(ctx, sftp, matched, detail)
    interval = controls.poke_interval_seconds or DEFAULT_POKE_INTERVAL_SECONDS
    wake_at = datetime.now(timezone.utc) + timedelta(seconds=interval)
    summary = (
        f"{detail}; {len(current)} matching file(s) seen"
        if current
        else f"{detail}; no matching file yet"
    )
    return OperatorOutcome(
        "reschedule",
        summary,
        wake_at=wake_at,
        sensor_state={"prev_sizes": current, "summary": summary},
        summary=summary,
        soft_fail=controls.soft_fail,
        retryable=False,
    )


def _blocking_poll(
    ctx: AttemptCtx,
    sftp: _Lister,
    watch: Watch,
    controls: Controls,
    detail: str,
) -> OperatorOutcome:
    interval = controls.poke_interval_seconds or SENSOR_POLL_SECONDS
    try:
        matched = poll_until_stable(
            sftp,
            watch,
            timeout_seconds=ctx.timeout_seconds,
            cancel=ctx.cancel,
            poke_interval_seconds=interval,
            require_stable=controls.require_stable,
        )
    except _Timeout:
        if controls.soft_fail:
            append_log(ctx.log_path, skipped_message("timeout; soft_fail"), level="INFO")
            return OperatorOutcome("skipped", "timeout", retryable=False)
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, "timeout"), level="ERROR")
        return OperatorOutcome("failed", "timeout")
    except _Cancelled:
        append_log(ctx.log_path, cancelled_message(_OPERATOR), level="WARN")
        return OperatorOutcome("cancelled", "cancelled")
    except credentials.SftpError as exc:
        if exc.reason == "cancelled" or ctx.cancel.cancelled:
            append_log(ctx.log_path, cancelled_message(_OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")
        reason = "timeout" if exc.reason == "timeout" else exc.reason
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, reason), level="ERROR")
        return OperatorOutcome("failed", reason)
    except XcomError as exc:
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason)
    return _success(ctx, sftp, matched, detail)


def _success(
    ctx: AttemptCtx,
    sftp: _Lister,
    matched: tuple[str, ...],
    detail: str,
) -> OperatorOutcome:
    try:
        line = xcom_line(
            {
                "matched_path": json.dumps(
                    list(matched), separators=(",", ":"), ensure_ascii=False
                ),
                "host": sftp.host_name,
            }
        )
    except XcomError as exc:
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason)
    append_log(ctx.log_path, line, level="INFO")
    append_log(ctx.log_path, exited_message(_OPERATOR, 0, detail), level="INFO")
    return OperatorOutcome("success", "completed")


def check(config: dict, _env: CheckEnv) -> str | None:
    try:
        watch = parse_watch(config)
        parse_controls(config)
    except WatchRejected as exc:
        return f"{_OPERATOR}: {truncate_log_text(exc.reason)}"
    return _host_ready(watch.host)


def _detail(visible: Mapping[str, object], watch: Watch) -> str:
    try:
        shown = parse_watch(visible)
    except WatchRejected:
        shown = watch
    return f"{shown.remote_path} {shown.match_pattern}"


def _size_map(value: object) -> dict[str, int] | None:
    if not isinstance(value, dict):
        return None
    result: dict[str, int] = {}
    for name, size in value.items():
        if (
            isinstance(name, str)
            and isinstance(size, int)
            and not isinstance(size, bool)
            and size >= 0
        ):
            result[name] = size
        else:
            return None
    return result


def _join(directory: str, name: str) -> str:
    if directory.endswith("/"):
        return directory + name
    return directory + "/" + name


def _host_ready(ref: str) -> str | None:
    try:
        with get_session_factory()() as session:
            credentials.resolve_host(session, ref)
    except credentials.HostNotFound:
        return f"{_OPERATOR}: host not found"
    except credentials.HostCredentialMissing:
        return f"{_OPERATOR}: host credential is required"
    except credentials.CredentialError:
        return f"{_OPERATOR}: credential decrypt failed"
    return None


def _host(value: object) -> str:
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        raise WatchRejected("host is required")
    if isinstance(value, str) and value.strip() == "":
        raise WatchRejected("host is required")
    if isinstance(value, int):
        return str(value)
    return value


def _required(value: object, reason: str) -> str:
    if not isinstance(value, str) or value.strip() == "" or "\x00" in value:
        raise WatchRejected(reason)
    return value
