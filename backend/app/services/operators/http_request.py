from __future__ import annotations

import io
import json
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from app.database import get_session_factory
from app.services import credentials
from app.services.http_url import HttpUrlError, StatusMatch, join_base, parse_status_match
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
from app.services.run_files import (
    RunFileError,
    publish_file,
    resolve_run_file,
    record_run_artifact_producer,
    run_directory,
    set_run_artifact_downloadable,
)
from app.services.xcom import XcomError, xcom_line

_OPERATOR = "http"


class HttpRejected(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class TextBody:
    text: str


@dataclass(frozen=True)
class FileBody:
    relative: str


@dataclass(frozen=True)
class HttpRequest:
    connection: str
    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"]
    path: str
    headers: tuple[tuple[str, str], ...]
    body: TextBody | FileBody
    expected: StatusMatch
    allow_download: bool = True


def parse_http(config: Mapping[str, object]) -> HttpRequest:
    connection = _connection(config.get("http_connection"))
    method = _method(config.get("method", "GET"), "method" in config)
    path = config.get("path")
    if not isinstance(path, str):
        raise HttpRejected("path is required")
    source = config.get("body_source", "text")
    if source is None or source == "":
        source = "text"
    if source == "text":
        body: TextBody | FileBody = TextBody(_text(config.get("body")))
    elif source == "file":
        relative = config.get("body_file")
        if not isinstance(relative, str) or relative.strip() == "":
            raise HttpRejected("body file is required")
        body = FileBody(relative)
    else:
        raise HttpRejected("body source must be text or file")
    expected_raw = config.get("expected_status", "")
    if expected_raw is None:
        expected_raw = ""
    if not isinstance(expected_raw, str):
        raise HttpRejected("expected status is invalid")
    try:
        expected = parse_status_match(expected_raw)
    except HttpUrlError as exc:
        raise HttpRejected(exc.reason) from None
    return HttpRequest(
        connection=connection,
        method=method,
        path=path,
        headers=_headers(config.get("headers")),
        body=body,
        expected=expected,
        allow_download=_allow_download(config.get("allow_download")),
    )


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        request = parse_http(ctx.config)
    except HttpRejected as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    local: Path | None = None
    if isinstance(request.body, FileBody):
        try:
            local = resolve_run_file(
                run_directory(ctx.dag_id, ctx.run_id),
                request.body.relative,
                must_exist=True,
            )
        except RunFileError as exc:
            return refused(ctx.log_path, _OPERATOR, exc.reason)
    try:
        with get_session_factory()() as session:
            call = credentials.open_http(session, request.connection)
    except credentials.HttpConnectionNotFound:
        return refused(ctx.log_path, _OPERATOR, "http connection not found")
    except credentials.HttpAuthIncomplete:
        return refused(ctx.log_path, _OPERATOR, "username requires a password")
    except credentials.HttpBaseInvalid as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    except credentials.CredentialError:
        return refused(ctx.log_path, _OPERATOR, "credential decrypt failed")
    try:
        url = join_base(call.base_url, request.path, auth=call.auth_kind() != "none")
    except HttpUrlError as exc:
        call.close()
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    append_log(ctx.log_path, started_message(_OPERATOR), level="INFO")
    target = _log_target(request.method, url)
    append_log(ctx.log_path, running_message(_OPERATOR, target), level="INFO")
    source: io.BufferedIOBase | io.BytesIO | None = None
    partial: Path | None = None
    try:
        if isinstance(request.body, TextBody):
            source = None if request.body.text == "" else io.BytesIO(request.body.text.encode("utf-8"))
        else:
            assert local is not None
            source = local.open("rb")
        name = f"http-{ctx.attempt_id}.body"
        partial = run_directory(ctx.dag_id, ctx.run_id) / f"{name}.partial"
        with partial.open("wb") as sink:
            exchange = call.perform(
                method=request.method,
                url=url,
                headers=request.headers,
                body=source,
                timeout_seconds=ctx.timeout_seconds,
                sink=sink,
                cancel=ctx.cancel,
            )
        if exchange.status_code not in request.expected.codes:
            _discard(partial)
            reason = f"unexpected status {exchange.status_code}"
            append_log(ctx.log_path, exited_message(_OPERATOR, 1, reason), level="ERROR")
            return OperatorOutcome("failed", reason)
        payload = {
            "output_path": name,
            "status_code": exchange.status_code,
            "headers": json.dumps(dict(exchange.headers), separators=(",", ":"), ensure_ascii=False),
        }
        try:
            line = xcom_line(payload)
        except XcomError as exc:
            _discard(partial)
            append_log(ctx.log_path, exited_message(_OPERATOR, 1, exc.reason), level="ERROR")
            return OperatorOutcome("failed", exc.reason)
        run_dir = partial.parent
        if not request.allow_download:
            set_run_artifact_downloadable(run_dir, name, False)
        final_path = partial.with_name(name)
        publish_file(partial, final_path)
        if request.allow_download:
            set_run_artifact_downloadable(run_dir, name, True)
        record_run_artifact_producer(
            run_dir,
            final_path.relative_to(run_dir).as_posix(),
            node_id=ctx.node_id,
            node_name=ctx.node_name or ctx.node_id,
        )
        partial = None
        append_log(ctx.log_path, line, level="INFO")
    except credentials.HttpCallError as exc:
        _discard(partial)
        if exc.reason == "cancelled" or ctx.cancel.cancelled:
            append_log(ctx.log_path, cancelled_message(_OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason)
    finally:
        if source is not None:
            source.close()
        call.close()
    append_log(ctx.log_path, exited_message(_OPERATOR, 0, target), level="INFO")
    return OperatorOutcome("success", "completed")


def check(config: dict, _env: CheckEnv) -> str | None:
    try:
        request = parse_http(config)
    except HttpRejected as exc:
        return f"{_OPERATOR}: {exc.reason}"
    try:
        with get_session_factory()() as session:
            credentials.resolve_http_connection(session, request.connection)
    except credentials.HttpConnectionNotFound:
        return f"{_OPERATOR}: http connection not found"
    except credentials.HttpAuthIncomplete:
        return f"{_OPERATOR}: username requires a password"
    except credentials.HttpBaseInvalid as exc:
        return f"{_OPERATOR}: {exc.reason}"
    except credentials.CredentialError:
        return f"{_OPERATOR}: credential decrypt failed"
    return None


def _connection(value: object) -> str:
    if isinstance(value, bool) or not isinstance(value, (str, int)) or str(value).strip() == "":
        raise HttpRejected("http connection is required")
    return str(value)


def _method(value: object, present: bool) -> Literal["GET", "POST", "PUT", "PATCH", "DELETE"]:
    if not present or value is None or value == "":
        return "GET"
    if not isinstance(value, str):
        raise HttpRejected("method must be GET, POST, PUT, PATCH, or DELETE")
    upper = value.upper()
    if upper == "GET":
        return "GET"
    if upper == "POST":
        return "POST"
    if upper == "PUT":
        return "PUT"
    if upper == "PATCH":
        return "PATCH"
    if upper == "DELETE":
        return "DELETE"
    raise HttpRejected("method must be GET, POST, PUT, PATCH, or DELETE")


def _text(value: object) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise HttpRejected("body must be text")
    return value


def _headers(value: object) -> tuple[tuple[str, str], ...]:
    if value is None:
        return ()
    if not isinstance(value, list):
        raise HttpRejected("headers are invalid")
    pairs: list[tuple[str, str]] = []
    for item in value:
        if not isinstance(item, dict):
            raise HttpRejected("headers are invalid")
        name = item.get("name", "")
        header_value = item.get("value", "")
        if not isinstance(name, str) or not isinstance(header_value, str):
            raise HttpRejected("headers are invalid")
        if name.strip() == "":
            raise HttpRejected("header name is required")
        if _broken_header(name) or _broken_header(header_value):
            raise HttpRejected("header is invalid")
        pairs.append((name, header_value))
    return tuple(pairs)


def _broken_header(value: str) -> bool:
    return any(char in value for char in "\r\n\x00")


def _log_target(method: str, url: str) -> str:
    parts = urlsplit(url)
    host = parts.hostname or ""
    if parts.port is not None:
        host = f"{host}:{parts.port}"
    path = parts.path or "/"
    query = "?…" if parts.query else ""
    return f"{method} {parts.scheme}://{host}{path}{query}"


def _allow_download(value: object) -> bool:
    if value is None:
        return True
    if not isinstance(value, bool):
        raise HttpRejected("allow_download must be true or false")
    return value


def _discard(path: Path | None) -> None:
    if path is not None and path.exists():
        path.unlink()
