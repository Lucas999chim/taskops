"""Newline-delimited JSON transport to the parent connection broker.

The child only knows a file descriptor number from ``TASKOPS_BROKER_FD``. It
has no database URL, credential key, or socket address. A broken or missing
broker is reported as a plain SDK error.
"""

from __future__ import annotations

import json
import os
import socket
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Iterator

from .errors import (
    AmbiguousConnectionError,
    BrokerUnavailable,
    ConnectionKindError,
    ConnectionNotFoundError,
    ConnectionOperationError,
    LocalPathError,
    TaskOpsError,
)

MAX_RESPONSE_BYTES = 17_825_792

_ERRORS = {
    "AmbiguousConnectionError": AmbiguousConnectionError,
    "ConnectionNotFoundError": ConnectionNotFoundError,
    "ConnectionKindError": ConnectionKindError,
    "ConnectionOperationError": ConnectionOperationError,
    "LocalPathError": LocalPathError,
    "BrokerError": ConnectionOperationError,
    "KeyError": KeyError,
}


class _Client:
    def __init__(self, fd: int) -> None:
        self._lock = threading.Lock()
        self._socket = socket.socket(fileno=fd)
        self._reader = self._socket.makefile("rb")
        self._writer = self._socket.makefile("wb")

    def request(self, payload: dict[str, object]) -> dict[str, object]:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
        with self._lock:
            try:
                self._writer.write(body)
                self._writer.flush()
                raw = self._reader.readline(MAX_RESPONSE_BYTES + 1)
            except (OSError, ValueError):
                raise BrokerUnavailable("the TaskOps connection broker is not reachable") from None
        if not raw:
            raise BrokerUnavailable("the TaskOps connection broker closed the connection")
        if len(raw) > MAX_RESPONSE_BYTES:
            raise ConnectionOperationError("broker response is too large")
        try:
            response = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ConnectionOperationError("broker response is not JSON") from None
        if not isinstance(response, dict):
            raise ConnectionOperationError("broker response is not an object")
        if response.get("ok") is True:
            return response
        name = response.get("error")
        message = response.get("message")
        error_type = _ERRORS.get(str(name), ConnectionOperationError)
        raise error_type(str(message or "connection operation failed"))


_CLIENT: _Client | None = None
_CLIENT_LOCK = threading.Lock()


def _client() -> _Client:
    global _CLIENT
    with _CLIENT_LOCK:
        if _CLIENT is not None:
            return _CLIENT
        raw = os.environ.get("TASKOPS_BROKER_FD", "").strip()
        if not raw:
            raise BrokerUnavailable(
                "taskops get_connection() is only available inside a TaskOps python node"
            )
        try:
            fd = int(raw)
        except ValueError:
            raise BrokerUnavailable("the TaskOps broker descriptor is invalid") from None
        _CLIENT = _Client(fd)
        return _CLIENT


def request(payload: dict[str, object]) -> dict[str, object]:
    return _client().request(payload)


def _reset_for_tests() -> None:
    global _CLIENT
    with _CLIENT_LOCK:
        _CLIENT = None


class _MockTransport:
    """Process-local transport used by ``taskops.testing.mock_connections``."""

    def __init__(self, connections: dict[tuple[str, str], dict[str, Any]]) -> None:
        self._connections = connections

    def resolve(self, name: str, kind: str | None) -> dict[str, object]:
        if kind is None:
            matches = [
                (candidate, spec)
                for (candidate, candidate_name), spec in self._connections.items()
                if candidate_name == name
            ]
            if not matches:
                raise ConnectionNotFoundError(f"connection {name!r} was not found")
            if len(matches) > 1:
                kinds = ", ".join(candidate for candidate, _spec in matches)
                raise AmbiguousConnectionError(
                    f"connection {name!r} exists in more than one kind ({kinds}); "
                    "pass kind= to choose one"
                )
            resolved_kind, spec = matches[0]
        else:
            spec = self._connections.get((kind, name))
            if spec is None:
                raise ConnectionNotFoundError(f"connection {name!r} was not found as {kind}")
            resolved_kind = kind
        return {
            "token": f"mock:{resolved_kind}:{name}",
            "connection": {
                "id": spec.get("id", 0),
                "name": name,
                "kind": resolved_kind,
                "extra": dict(spec.get("extra") or {}),
                "raw": dict(spec.get("raw") or {"id": spec.get("id", 0), "name": name, "kind": resolved_kind}),
            },
        }

    def call(self, token: str, op: str, **kwargs: object) -> dict[str, object]:
        _prefix, kind, name = token.split(":", 2)
        spec = self._connections.get((kind, name))
        if spec is None:
            raise ConnectionNotFoundError(f"connection {name!r} is not mocked")
        handler = spec.get(op)
        if callable(handler):
            result = handler(**kwargs)
            return result if isinstance(result, dict) else {"result": result}
        if op == "sql_query":
            rows = spec.get("rows", [])
            return {"rows": list(rows)}
        if op == "sql_execute":
            return {"rowcount": int(spec.get("rowcount", 0))}
        if op == "host_run":
            return {"exit_code": 0, "stdout": "", "stderr": ""}
        if op == "host_exists":
            return {"exists": bool(spec.get("exists", False))}
        if op == "host_listdir":
            return {"entries": list(spec.get("entries", []))}
        if op == "host_get_file":
            return {"byte_size": 0}
        if op == "host_put_file":
            return {"byte_size": 0}
        if op == "http_request":
            return {
                "status_code": int(spec.get("status_code", 200)),
                "headers": dict(spec.get("headers") or {}),
                "body": "",
                "truncated": False,
            }
        if op == "smtp_send":
            return {"recipients": len(spec.get("to", []) or [])}
        if op == "sql_cursor_execute":
            return {"cursor": 1, "description": [], "rowcount": int(spec.get("rowcount", 0))}
        if op == "sql_cursor_fetch":
            return {"rows": list(spec.get("rows", []))}
        if op in {"sql_cursor_close", "sql_commit", "sql_rollback", "sql_close", "sql_connect"}:
            return {}
        raise ConnectionOperationError(f"mock connection does not implement {op}")


_MOCK: ContextVar[_MockTransport | None] = ContextVar("taskops_mock_connections", default=None)


def current_mock() -> _MockTransport | None:
    return _MOCK.get()


@contextmanager
def using_mock(connections: dict[tuple[str, str], dict[str, Any]]) -> Iterator[None]:
    token = _MOCK.set(_MockTransport(connections))
    try:
        yield
    finally:
        _MOCK.reset(token)

