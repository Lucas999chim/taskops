"""HTTP sensor: poll an HTTP endpoint until its response matches.

Node mode pokes once per wake. A pending poke returns ``reschedule`` so the
engine parks the attempt as ``rescheduled`` without holding a worker slot;
a later wake pokes again with the rendered config. The sequential executor
keeps a blocking loop for compatibility. A debug or try-run pokes once and
reports the would-be wake instead of waiting.

The sensor reuses ``http_connection`` through the same HTTP call path as the
``http`` operator: the base-origin credential guard, the SSRF private-network
guard, pinned targets, and the no-redirect client all apply unchanged.

Matching has three modes:

* ``status_only`` (default) succeeds when the response status is in
  ``expected_status``;
* ``json_path_equals`` also requires the JSON value at the dotted ``json_path``
  to equal ``expected_value``;
* ``regex`` also requires ``pattern`` to match the response body.

Responses are read up to a fixed byte cap, and the published XCom ``body`` is
bounded so a huge response cannot exhaust memory or the XCom size limit.
"""

from __future__ import annotations

import io
import json
import math
import os
import re
import signal
import subprocess
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal

from app.database import get_session_factory
from app.services import credentials
from app.services.http_url import (
    HttpUrlError,
    StatusMatch,
    join_base,
    parse_status_match,
    pin_target,
)
from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    failed_message,
    refused,
    running_message,
    started_message,
    truncate_log_text,
)
from app.services.operators.sensor_common import first_round, poke_timeout
from app.services.operators.types import OperatorOutcome
from app.services.reschedule import remaining_timeout
from app.services.xcom import XcomError, xcom_line

OPERATOR = "http_sensor"
METHODS = ("GET", "HEAD", "POST")
CHECK_MODES = ("status_only", "json_path_equals", "regex")
DEFAULT_POKE_INTERVAL_SECONDS = 30
MIN_POKE_INTERVAL_SECONDS = 5
MAX_POKE_INTERVAL_SECONDS = 3600
DEFAULT_REQUEST_TIMEOUT_SECONDS = 15.0
MAX_REQUEST_TIMEOUT_SECONDS = 60.0
DEFAULT_EXPECTED_STATUS = "200"
MAX_RESPONSE_BYTES = 64 * 1024
MAX_XCOM_BODY_CHARS = 4096
MAX_PATTERN_LENGTH = 512
REGEX_TIMEOUT_SECONDS = 1.0
_REGEX_WORKER = Path(__file__).with_name("_regex_worker.py")
_REGEX_WORKER_REAP_SECONDS = 1.0


class HttpSensorRejected(Exception):
    """The config or connection cannot run a safe HTTP sensor poke."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


class _PokeCancelled(Exception):
    pass


class _PatternTimeout(Exception):
    pass


@dataclass(frozen=True)
class Spec:
    connection: str
    method: str
    path: str
    shown_path: str
    headers: tuple[tuple[str, str], ...]
    body: bytes | None
    expected: StatusMatch
    expected_text: str
    check_mode: str
    json_path: tuple[str, ...] | None
    expected_value: object
    pattern_text: str | None
    pattern: re.Pattern[str] | None
    poke_interval_seconds: int
    request_timeout_seconds: float


@dataclass(frozen=True)
class PokeResult:
    """One HTTP poke.

    ``ready`` succeeds the sensor, ``pending`` parks it until the next wake,
    and ``fail`` ends the attempt without retry (for example a regex that hit
    the backtracking guard).
    """

    kind: Literal["ready", "pending", "fail"]
    status_code: int | None = None
    body: str = ""
    summary: str = ""
    reason: str = ""


def parse_spec(config: Mapping[str, object], visible: Mapping[str, object] | None = None) -> Spec:
    connection = _connection(config.get("http_connection"))
    method = _method(config.get("method"))
    path = config.get("path")
    if not isinstance(path, str) or path.strip() == "":
        raise HttpSensorRejected("path is required")
    if "\x00" in path:
        raise HttpSensorRejected("path is invalid")
    shown_path = path
    if isinstance(visible, Mapping):
        candidate = visible.get("path")
        if isinstance(candidate, str) and candidate.strip() != "":
            shown_path = candidate
    headers = _headers(config.get("headers"))
    body = _body(config.get("body"))
    expected, expected_text = _expected_status(config.get("expected_status"))
    check_mode = _check_mode(config.get("response_check_mode"))
    json_path: tuple[str, ...] | None = None
    expected_value: object = None
    pattern_text: str | None = None
    pattern: re.Pattern[str] | None = None
    if check_mode == "json_path_equals":
        json_path = _json_path(config.get("json_path"))
        expected_value = _expected_value(config.get("expected_value"))
    elif check_mode == "regex":
        pattern_text, pattern = _pattern(config.get("pattern"))
    interval = _poke_interval(config.get("poke_interval_seconds"))
    request_timeout = _request_timeout(config.get("request_timeout_seconds"))
    return Spec(
        connection=connection,
        method=method,
        path=path,
        shown_path=shown_path,
        headers=headers,
        body=body,
        expected=expected,
        expected_text=expected_text,
        check_mode=check_mode,
        json_path=json_path,
        expected_value=expected_value,
        pattern_text=pattern_text,
        pattern=pattern,
        poke_interval_seconds=interval,
        request_timeout_seconds=request_timeout,
    )


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        spec = parse_spec(ctx.config, ctx.visible)
    except HttpSensorRejected as exc:
        return refused(ctx.log_path, OPERATOR, exc.reason)
    first_log = first_round(ctx.sensor_state)
    if ctx.node_mode or ctx.preview:
        return _poke_once(ctx, spec, first_log=first_log)
    return _blocking_poll(ctx, spec)


def _poke_once(ctx: AttemptCtx, spec: Spec, *, first_log: bool) -> OperatorOutcome:
    if first_log:
        _log_start(ctx, spec)
    budget = _request_budget(ctx, spec)
    if budget is not None and budget <= 0:
        return _timeout(ctx)
    try:
        result = poke(spec, timeout_seconds=budget, cancel=ctx.cancel)
    except HttpSensorRejected as exc:
        append_log(ctx.log_path, failed_message(OPERATOR, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=False)
    except _PokeCancelled:
        append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
        return OperatorOutcome("cancelled", "cancelled", retryable=False)
    if result.kind == "ready":
        return _success(ctx, spec, result)
    if result.kind == "fail":
        append_log(ctx.log_path, failed_message(OPERATOR, result.reason), level="ERROR")
        return OperatorOutcome("failed", result.reason, retryable=False)
    summary = _summary(spec, result)
    wake_at = datetime.now(timezone.utc) + timedelta(
        seconds=spec.poke_interval_seconds
    )
    return OperatorOutcome(
        "reschedule",
        summary,
        wake_at=wake_at,
        sensor_state={},
        summary=summary,
        soft_fail=False,
        retryable=False,
    )


def _blocking_poll(ctx: AttemptCtx, spec: Spec) -> OperatorOutcome:
    _log_start(ctx, spec)
    started = ctx.first_started_at or datetime.now(timezone.utc)
    last_summary: str | None = None
    while True:
        if ctx.cancel.cancelled:
            append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled", retryable=False)
        remaining = remaining_timeout(
            started,
            ctx.timeout_seconds,
            now=datetime.now(timezone.utc),
        )
        if remaining is not None and remaining <= 0:
            return _timeout(ctx)
        budget = spec.request_timeout_seconds
        if remaining is not None:
            budget = min(budget, remaining)
        try:
            result = poke(spec, timeout_seconds=budget, cancel=ctx.cancel)
        except HttpSensorRejected as exc:
            append_log(ctx.log_path, failed_message(OPERATOR, exc.reason), level="ERROR")
            return OperatorOutcome("failed", exc.reason, retryable=False)
        except _PokeCancelled:
            append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled", retryable=False)
        if result.kind == "ready":
            return _success(ctx, spec, result)
        if result.kind == "fail":
            append_log(ctx.log_path, failed_message(OPERATOR, result.reason), level="ERROR")
            return OperatorOutcome("failed", result.reason, retryable=False)
        remaining = remaining_timeout(
            started,
            ctx.timeout_seconds,
            now=datetime.now(timezone.utc),
        )
        if remaining is not None and remaining <= 0:
            return _timeout(ctx)
        summary = _summary(spec, result)
        if last_summary is not None and summary != last_summary:
            append_log(
                ctx.log_path,
                f"{OPERATOR}: {truncate_log_text(summary)}",
                level="INFO",
            )
        last_summary = summary
        wait_for = spec.poke_interval_seconds
        if remaining is not None:
            wait_for = min(wait_for, remaining)
        if ctx.cancel.wait(max(0.0, wait_for)):
            append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled", retryable=False)


def poke(
    spec: Spec,
    *,
    timeout_seconds: float | None,
    cancel: object,
) -> PokeResult:
    """Open one HTTP connection, perform one request, and classify it."""
    try:
        with get_session_factory()() as session:
            call = credentials.open_http(session, spec.connection)
    except credentials.HttpConnectionNotFound:
        raise HttpSensorRejected("http connection not found") from None
    except credentials.HttpAuthIncomplete:
        raise HttpSensorRejected("username requires a password") from None
    except credentials.HttpBaseInvalid as exc:
        raise HttpSensorRejected(exc.reason) from None
    except credentials.CredentialError:
        raise HttpSensorRejected("credential decrypt failed") from None
    try:
        try:
            url = join_base(
                call.base_url, spec.path, auth=call.auth_kind() != "none"
            )
        except HttpUrlError as exc:
            raise HttpSensorRejected(exc.reason) from None
        except ValueError:
            raise HttpSensorRejected("path is not an http(s) URL") from None
        try:
            pin_target(url)
        except HttpUrlError as exc:
            raise HttpSensorRejected(exc.reason) from None
        sink = io.BytesIO()
        source = io.BytesIO(spec.body) if spec.body else None
        try:
            try:
                exchange = call.perform(
                    method=spec.method,
                    url=url,
                    headers=spec.headers,
                    body=source,
                    timeout_seconds=timeout_seconds,
                    sink=sink,
                    cancel=cancel,
                    max_bytes=MAX_RESPONSE_BYTES,
                )
            except credentials.HttpCallError as exc:
                if exc.reason == "cancelled" or getattr(cancel, "cancelled", False):
                    raise _PokeCancelled from None
                return PokeResult(
                    kind="pending",
                    summary=exc.reason or "request failed",
                )
        finally:
            if source is not None:
                source.close()
    finally:
        call.close()
    return _classify(spec, exchange, sink.getvalue())


def _classify(spec: Spec, exchange: object, raw: bytes) -> PokeResult:
    status = int(getattr(exchange, "status_code", 0))
    truncated = bool(getattr(exchange, "truncated", False))
    text = raw.decode("utf-8", errors="replace")
    body = _xcom_body(text, truncated=truncated)
    if status not in spec.expected.codes:
        return PokeResult(
            kind="pending",
            status_code=status,
            body=body,
            summary=f"status {status} is not in expected {spec.expected_text}",
        )
    if spec.check_mode == "status_only":
        return PokeResult(
            kind="ready",
            status_code=status,
            body=body,
            summary=f"status {status} matched",
        )
    if spec.check_mode == "json_path_equals":
        path = spec.json_path or ()
        dotted = ".".join(path)
        if truncated:
            return PokeResult(
                kind="pending",
                status_code=status,
                body=body,
                summary="response body exceeded the byte limit before JSON parsing",
            )
        try:
            data = json.loads(text)
        except (json.JSONDecodeError, ValueError, RecursionError):
            return PokeResult(
                kind="pending",
                status_code=status,
                body=body,
                summary="response is not valid JSON",
            )
        found, actual = _json_path_get(data, path)
        if not found:
            return PokeResult(
                kind="pending",
                status_code=status,
                body=body,
                summary=f"json path {dotted} not found",
            )
        if not _json_equal(actual, spec.expected_value):
            return PokeResult(
                kind="pending",
                status_code=status,
                body=body,
                summary=f"json path {dotted} does not equal the expected value",
            )
        return PokeResult(
            kind="ready",
            status_code=status,
            body=body,
            summary=f"status {status}; {dotted} matched",
        )
    pattern = spec.pattern
    assert pattern is not None
    try:
        matched = _regex_search(pattern, text, REGEX_TIMEOUT_SECONDS)
    except _PatternTimeout:
        return PokeResult(
            kind="fail",
            status_code=status,
            body=body,
            reason="pattern timed out",
        )
    if matched:
        return PokeResult(
            kind="ready",
            status_code=status,
            body=body,
            summary=f"status {status}; pattern matched",
        )
    return PokeResult(
        kind="pending",
        status_code=status,
        body=body,
        summary="pattern did not match",
    )


def _success(ctx: AttemptCtx, spec: Spec, result: PokeResult) -> OperatorOutcome:
    payload = {
        "status_code": int(result.status_code or 0),
        "body": result.body,
        "matched": True,
    }
    try:
        append_log(ctx.log_path, xcom_line(payload), level="INFO")
    except XcomError as exc:
        append_log(
            ctx.log_path,
            f"{OPERATOR} xcom skipped: {truncate_log_text(exc.reason)}",
            level="WARN",
        )
    append_log(
        ctx.log_path,
        exited_message(OPERATOR, 0, _summary(spec, result)),
        level="INFO",
    )
    return OperatorOutcome("success", "completed")


def _timeout(ctx: AttemptCtx) -> OperatorOutcome:
    append_log(ctx.log_path, exited_message(OPERATOR, 1, "timeout"), level="ERROR")
    return OperatorOutcome("failed", "timeout", retryable=False)


def _log_start(ctx: AttemptCtx, spec: Spec) -> None:
    append_log(ctx.log_path, started_message(OPERATOR), level="INFO")
    append_log(
        ctx.log_path,
        running_message(OPERATOR, _shown_target(spec.method, spec.shown_path)),
        level="INFO",
    )


def _summary(spec: Spec, result: PokeResult) -> str:
    detail = result.summary or "condition not met yet"
    return truncate_log_text(f"{_shown_target(spec.method, spec.shown_path)}; {detail}")


def _shown_target(method: str, path: str) -> str:
    shown = path
    if "?" in shown:
        shown = shown.split("?", 1)[0] + "?…"
    return f"{method} {shown}"


def _request_budget(ctx: AttemptCtx, spec: Spec) -> float | None:
    if ctx.node_mode:
        remaining = poke_timeout(ctx)
    else:
        started = ctx.first_started_at or datetime.now(timezone.utc)
        remaining = remaining_timeout(started, ctx.timeout_seconds)
    if remaining is None:
        return spec.request_timeout_seconds
    if remaining <= 0:
        return 0.0
    return min(spec.request_timeout_seconds, remaining)


def _xcom_body(text: str, *, truncated: bool) -> str:
    if not text:
        return ""
    rendered = text
    if not truncated:
        try:
            parsed = json.loads(text)
        except (json.JSONDecodeError, ValueError, RecursionError):
            parsed = None
        else:
            try:
                rendered = json.dumps(
                    parsed, ensure_ascii=False, separators=(",", ":")
                )
            except (TypeError, ValueError, RecursionError):
                rendered = text
    rendered = rendered.replace("\x00", "")
    return rendered[:MAX_XCOM_BODY_CHARS]


def _json_path_get(data: object, segments: tuple[str, ...]) -> tuple[bool, object]:
    current = data
    for segment in segments:
        if isinstance(current, dict):
            if segment not in current:
                return False, None
            current = current[segment]
        elif isinstance(current, list):
            if not segment.isdigit():
                return False, None
            index = int(segment)
            if index < 0 or index >= len(current):
                return False, None
            current = current[index]
        else:
            return False, None
    return True, current


def _json_equal(left: object, right: object) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return isinstance(left, bool) and isinstance(right, bool) and left == right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return left == right
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(
            _json_equal(left[key], right[key]) for key in left
        )
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(
            _json_equal(a, b) for a, b in zip(left, right, strict=True)
        )
    return type(left) is type(right) and left == right


def _regex_search(pattern: re.Pattern[str], text: str, timeout: float) -> bool:
    """Search in an isolated worker so a hard timeout can always kill it.

    ``re`` runs in C and can hold the GIL while backtracking, so neither a
    signal (main thread only) nor a daemon thread (cannot be stopped) guarantees
    a timeout. A child process is killed and reaped when the deadline expires.
    """
    request = json.dumps(
        {"pattern": pattern.pattern, "flags": pattern.flags, "text": text},
        separators=(",", ":"),
    ).encode("utf-8")
    try:
        worker = subprocess.Popen(
            [sys.executable, "-I", "-S", str(_REGEX_WORKER)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except OSError:
        return False
    try:
        stdout, _ = worker.communicate(request, timeout=timeout)
    except subprocess.TimeoutExpired:
        _kill_regex_worker(worker)
        raise _PatternTimeout from None
    except BaseException:
        _kill_regex_worker(worker)
        raise
    if worker.returncode != 0:
        return False
    return stdout == b"1"


def _kill_regex_worker(worker: subprocess.Popen[bytes]) -> None:
    if worker.poll() is None:
        try:
            if os.name == "posix":
                os.killpg(worker.pid, signal.SIGKILL)
            else:
                worker.kill()
        except OSError:
            pass
    try:
        worker.communicate(timeout=_REGEX_WORKER_REAP_SECONDS)
    except (subprocess.TimeoutExpired, OSError, ValueError):
        try:
            worker.kill()
        except OSError:
            pass
        try:
            worker.wait(timeout=_REGEX_WORKER_REAP_SECONDS)
        except (subprocess.TimeoutExpired, OSError):
            pass


def check(config: dict, _env: CheckEnv) -> str | None:
    try:
        spec = parse_spec(config)
    except HttpSensorRejected as exc:
        return f"{OPERATOR}: {truncate_log_text(exc.reason)}"
    try:
        with get_session_factory()() as session:
            credentials.resolve_http_connection(session, spec.connection)
    except credentials.HttpConnectionNotFound:
        return f"{OPERATOR}: http connection not found"
    except credentials.HttpAuthIncomplete:
        return f"{OPERATOR}: username requires a password"
    except credentials.HttpBaseInvalid as exc:
        return f"{OPERATOR}: {exc.reason}"
    except credentials.CredentialError:
        return f"{OPERATOR}: credential decrypt failed"
    return None


def _connection(value: object) -> str:
    if isinstance(value, bool) or not isinstance(value, (str, int)) or str(value).strip() == "":
        raise HttpSensorRejected("http connection is required")
    return str(value)


def _method(value: object) -> str:
    if value is None or value == "":
        return "GET"
    if not isinstance(value, str):
        raise HttpSensorRejected("method must be GET, HEAD, or POST")
    upper = value.upper()
    if upper not in METHODS:
        raise HttpSensorRejected("method must be GET, HEAD, or POST")
    return upper


def _headers(raw: object) -> tuple[tuple[str, str], ...]:
    if raw is None:
        return ()
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return ()
        try:
            raw = json.loads(text)
        except (json.JSONDecodeError, ValueError, RecursionError):
            raise HttpSensorRejected(
                "headers must be a JSON object of header names to values"
            ) from None
    pairs: list[tuple[str, str]] = []
    if isinstance(raw, Mapping):
        for name, value in raw.items():
            if not isinstance(name, str) or not isinstance(value, str):
                raise HttpSensorRejected(
                    "headers must be a JSON object of header names to values"
                )
            _append_header(pairs, name, value)
        return tuple(pairs)
    if isinstance(raw, list):
        for item in raw:
            if not isinstance(item, Mapping):
                raise HttpSensorRejected("headers are invalid")
            name = item.get("name", "")
            value = item.get("value", "")
            if not isinstance(name, str) or not isinstance(value, str):
                raise HttpSensorRejected("headers are invalid")
            _append_header(pairs, name, value)
        return tuple(pairs)
    raise HttpSensorRejected("headers must be a JSON object of header names to values")


def _append_header(pairs: list[tuple[str, str]], name: str, value: str) -> None:
    if name.strip() == "":
        raise HttpSensorRejected("header name is required")
    if _broken_header(name) or _broken_header(value):
        raise HttpSensorRejected("header is invalid")
    pairs.append((name, value))


def _broken_header(value: str) -> bool:
    return any(char in value for char in "\r\n\x00")


def _body(raw: object) -> bytes | None:
    if raw is None:
        return None
    if isinstance(raw, str):
        return raw.encode("utf-8") if raw != "" else None
    if isinstance(raw, (bool, int, dict, list)):
        return json.dumps(raw, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if isinstance(raw, float):
        if not math.isfinite(raw):
            raise HttpSensorRejected("body must be text or JSON")
        return json.dumps(raw, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    raise HttpSensorRejected("body must be text or JSON")


def _expected_status(raw: object) -> tuple[StatusMatch, str]:
    if raw is None:
        text = DEFAULT_EXPECTED_STATUS
    elif not isinstance(raw, str):
        raise HttpSensorRejected("expected status is invalid")
    else:
        text = raw.strip() or DEFAULT_EXPECTED_STATUS
    try:
        match = parse_status_match(text)
    except HttpUrlError:
        raise HttpSensorRejected("expected status is invalid") from None
    return match, text


def _check_mode(raw: object) -> str:
    if raw is None or raw == "":
        return "status_only"
    if not isinstance(raw, str) or raw not in CHECK_MODES:
        raise HttpSensorRejected(
            "response_check_mode must be status_only, json_path_equals, or regex"
        )
    return raw


def _json_path(raw: object) -> tuple[str, ...]:
    if not isinstance(raw, str) or raw.strip() == "":
        raise HttpSensorRejected(
            "json_path is required when response_check_mode is json_path_equals"
        )
    if "\x00" in raw:
        raise HttpSensorRejected("json_path must be a dotted path such as data.status")
    segments = tuple(raw.split("."))
    if any(segment.strip() == "" for segment in segments):
        raise HttpSensorRejected("json_path must be a dotted path such as data.status")
    return segments


def _expected_value(raw: object) -> object:
    if raw is None or (isinstance(raw, str) and raw.strip() == ""):
        raise HttpSensorRejected(
            "expected_value is required when response_check_mode is json_path_equals"
        )
    if isinstance(raw, str):
        try:
            value = json.loads(raw)
        except (json.JSONDecodeError, ValueError, RecursionError):
            return raw
        _require_finite_json(value)
        return value
    _require_finite_json(raw)
    return raw


def _require_finite_json(value: object) -> None:
    pending: list[object] = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, float):
            if not math.isfinite(item):
                raise HttpSensorRejected("expected_value must be finite")
        elif isinstance(item, dict):
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)


def _pattern(raw: object) -> tuple[str, re.Pattern[str]]:
    if not isinstance(raw, str) or raw == "":
        raise HttpSensorRejected(
            "pattern is required when response_check_mode is regex"
        )
    if len(raw) > MAX_PATTERN_LENGTH:
        raise HttpSensorRejected(
            f"pattern must be at most {MAX_PATTERN_LENGTH} characters"
        )
    try:
        compiled = re.compile(raw)
    except re.error:
        raise HttpSensorRejected("pattern is not a valid regular expression") from None
    return raw, compiled


def _poke_interval(raw: object) -> int:
    if raw is None:
        return DEFAULT_POKE_INTERVAL_SECONDS
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise HttpSensorRejected(
            f"poke_interval_seconds must be an integer between {MIN_POKE_INTERVAL_SECONDS} and {MAX_POKE_INTERVAL_SECONDS}"
        )
    value = float(raw)
    if (
        not math.isfinite(value)
        or not value.is_integer()
        or value < MIN_POKE_INTERVAL_SECONDS
        or value > MAX_POKE_INTERVAL_SECONDS
    ):
        raise HttpSensorRejected(
            f"poke_interval_seconds must be an integer between {MIN_POKE_INTERVAL_SECONDS} and {MAX_POKE_INTERVAL_SECONDS}"
        )
    return int(value)


def _request_timeout(raw: object) -> float:
    if raw is None:
        return DEFAULT_REQUEST_TIMEOUT_SECONDS
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise HttpSensorRejected(
            f"request_timeout_seconds must be a number greater than 0 and at most {int(MAX_REQUEST_TIMEOUT_SECONDS)}"
        )
    value = float(raw)
    if (
        not math.isfinite(value)
        or value <= 0
        or value > MAX_REQUEST_TIMEOUT_SECONDS
    ):
        raise HttpSensorRejected(
            f"request_timeout_seconds must be a number greater than 0 and at most {int(MAX_REQUEST_TIMEOUT_SECONDS)}"
        )
    return value


__all__ = [
    "CHECK_MODES",
    "DEFAULT_POKE_INTERVAL_SECONDS",
    "DEFAULT_REQUEST_TIMEOUT_SECONDS",
    "MAX_PATTERN_LENGTH",
    "MAX_POKE_INTERVAL_SECONDS",
    "MAX_REQUEST_TIMEOUT_SECONDS",
    "MAX_RESPONSE_BYTES",
    "MAX_XCOM_BODY_CHARS",
    "METHODS",
    "MIN_POKE_INTERVAL_SECONDS",
    "OPERATOR",
    "HttpSensorRejected",
    "PokeResult",
    "Spec",
    "check",
    "execute",
    "parse_spec",
    "poke",
]
