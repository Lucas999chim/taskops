from __future__ import annotations

import fnmatch
import json
import time
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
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
    started_message,
)
from app.services.operators.types import OperatorOutcome
from app.services.xcom import XcomError, xcom_line

_OPERATOR = "sftp_sensor"
SENSOR_POLL_SECONDS = 5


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


def poll_until_stable(
    session: _Lister,
    watch: Watch,
    *,
    timeout_seconds: float | None,
    cancel: _Cancel,
) -> tuple[str, ...]:
    deadline = (
        None if not timeout_seconds else time.monotonic() + timeout_seconds
    )
    previous: dict[str, int] | None = None
    while True:
        if cancel.cancelled:
            raise _Cancelled
        current = {
            entry.name: entry.size
            for entry in session.list_dir(watch.remote_path)
            if fnmatch.fnmatchcase(entry.name, watch.match_pattern)
        }
        if previous is not None and current and current == previous:
            return tuple(sorted(_join(watch.remote_path, name) for name in current))
        previous = current
        wait_for = SENSOR_POLL_SECONDS
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _Timeout
            wait_for = min(SENSOR_POLL_SECONDS, remaining)
        if cancel.wait(wait_for):
            raise _Cancelled


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        watch = parse_watch(ctx.config)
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
    append_log(ctx.log_path, started_message(_OPERATOR), level="INFO")
    append_log(ctx.log_path, running_message(_OPERATOR, detail), level="INFO")
    try:
        try:
            matched = poll_until_stable(
                sftp,
                watch,
                timeout_seconds=ctx.timeout_seconds,
                cancel=ctx.cancel,
            )
            line = xcom_line(
                {
                    "matched_path": json.dumps(list(matched), separators=(",", ":"), ensure_ascii=False),
                    "host": sftp.host_name,
                }
            )
        except _Timeout:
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
        append_log(ctx.log_path, line, level="INFO")
    finally:
        sftp.close()
    append_log(ctx.log_path, exited_message(_OPERATOR, 0, detail), level="INFO")
    return OperatorOutcome("success", "completed")


def check(config: dict, _env: CheckEnv) -> str | None:
    try:
        watch = parse_watch(config)
    except WatchRejected as exc:
        return f"{_OPERATOR}: {exc.reason}"
    return _host_ready(watch.host)


def _detail(visible: Mapping[str, object], watch: Watch) -> str:
    try:
        shown = parse_watch(visible)
    except WatchRejected:
        shown = watch
    return f"{shown.remote_path} {shown.match_pattern}"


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
