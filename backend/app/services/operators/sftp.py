from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Never, Protocol

from app.database import get_session_factory
from app.services import credentials
from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    failed_message,
    refused,
    running_message,
    started_message,
)
from app.services.operators.types import OperatorOutcome
from app.services.run_files import (
    RunFileError,
    resolve_run_file,
    record_run_artifact_producer,
    run_directory,
    set_run_artifact_downloadable,
)
from app.services.xcom import XcomError, xcom_line

_OPERATOR = "sftp"


class TransferRejected(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


class _Files(Protocol):
    def put(self, local: Path, remote: str) -> int:
        ...

    def get(self, remote: str, local: Path) -> int:
        ...


@dataclass(frozen=True)
class Transfer:
    host: str
    direction: Literal["put", "get"]
    local_path: str
    remote_path: str
    allow_download: bool = True


def parse_transfer(config: Mapping[str, object]) -> Transfer:
    return Transfer(
        host=_host(config.get("host")),
        direction=_direction(config.get("direction")),
        local_path=_required(config.get("local_path"), "local path is required"),
        remote_path=_required(config.get("remote_path"), "remote path is required"),
        allow_download=_allow_download(config.get("allow_download")),
    )


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        transfer = parse_transfer(ctx.config)
    except TransferRejected as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    run_dir = run_directory(ctx.dag_id, ctx.run_id)
    try:
        local = resolve_run_file(
            run_dir,
            transfer.local_path,
            must_exist=transfer.direction == "put",
        )
    except RunFileError as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    if transfer.direction == "get":
        try:
            local.parent.mkdir(parents=True, exist_ok=True)
        except OSError:
            return refused(ctx.log_path, _OPERATOR, "path escapes the run directory")
    try:
        xcom_line(_payload(transfer, 0))
    except XcomError as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    try:
        with get_session_factory()() as session:
            sftp = credentials.open_sftp_session(
                session,
                transfer.host,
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
        append_log(ctx.log_path, started_message(_OPERATOR), level="INFO")
        append_log(ctx.log_path, failed_message(_OPERATOR, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=exc.reason != "timeout")
    except OSError:
        return refused(ctx.log_path, _OPERATOR, "failed to start")
    detail = _detail(ctx.visible, transfer)
    append_log(ctx.log_path, started_message(_OPERATOR), level="INFO")
    append_log(ctx.log_path, running_message(_OPERATOR, detail), level="INFO")
    try:
        try:
            relative = local.relative_to(run_dir).as_posix()
            if transfer.direction == "get" and not transfer.allow_download:
                set_run_artifact_downloadable(run_dir, relative, False)
            size = _move(sftp, transfer, local)
            if transfer.direction == "get" and transfer.allow_download:
                set_run_artifact_downloadable(run_dir, relative, True)
            if transfer.direction == "get":
                record_run_artifact_producer(
                    run_dir,
                    relative,
                    node_id=ctx.node_id,
                    node_name=ctx.node_name or ctx.node_id,
                )
            line = xcom_line(_payload(transfer, size))
        except XcomError as exc:
            append_log(ctx.log_path, exited_message(_OPERATOR, 1, exc.reason), level="ERROR")
            return OperatorOutcome("failed", exc.reason, retryable=False)
        except credentials.SftpError as exc:
            if exc.reason == "cancelled" or ctx.cancel.cancelled:
                append_log(ctx.log_path, cancelled_message(_OPERATOR), level="WARN")
                return OperatorOutcome("cancelled", "cancelled")
            append_log(ctx.log_path, exited_message(_OPERATOR, 1, exc.reason), level="ERROR")
            return OperatorOutcome("failed", exc.reason, retryable=exc.reason != "timeout")
        except OSError:
            append_log(ctx.log_path, exited_message(_OPERATOR, 1, "file is missing"), level="ERROR")
            return OperatorOutcome("failed", "file is missing", retryable=False)
        append_log(ctx.log_path, line, level="INFO")
    finally:
        sftp.close()
    append_log(ctx.log_path, exited_message(_OPERATOR, 0, detail), level="INFO")
    return OperatorOutcome("success", "completed")


def check(config: dict, _env: CheckEnv) -> str | None:
    try:
        transfer = parse_transfer(config)
    except TransferRejected as exc:
        return f"{_OPERATOR}: {exc.reason}"
    return _host_ready(transfer.host)


def _move(sftp: _Files, transfer: Transfer, local: Path) -> int:
    match transfer.direction:
        case "put":
            return sftp.put(local, transfer.remote_path)
        case "get":
            return sftp.get(transfer.remote_path, local)
        case _ as unexpected:
            _never: Never = unexpected
            raise AssertionError(_never)


def _payload(transfer: Transfer, size: int) -> dict[str, object]:
    return {
        "local_path": transfer.local_path,
        "remote_path": transfer.remote_path,
        "byte_size": size,
        "direction": transfer.direction,
    }


def _detail(visible: Mapping[str, object], transfer: Transfer) -> str:
    try:
        shown = parse_transfer(visible)
    except TransferRejected:
        shown = transfer
    return f"{shown.direction} {shown.local_path} {shown.remote_path}"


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
        raise TransferRejected("host is required")
    if isinstance(value, str) and value.strip() == "":
        raise TransferRejected("host is required")
    if isinstance(value, int):
        return str(value)
    return value


def _direction(value: object) -> Literal["put", "get"]:
    if value == "put":
        return "put"
    if value == "get":
        return "get"
    raise TransferRejected("direction must be put or get")


def _allow_download(value: object) -> bool:
    if value is None:
        return True
    if not isinstance(value, bool):
        raise TransferRejected("allow_download must be true or false")
    return value


def _required(value: object, reason: str) -> str:
    if not isinstance(value, str) or value.strip() == "" or "\x00" in value:
        raise TransferRejected(reason)
    return value
