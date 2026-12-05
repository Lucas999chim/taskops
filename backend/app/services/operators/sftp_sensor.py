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
      …