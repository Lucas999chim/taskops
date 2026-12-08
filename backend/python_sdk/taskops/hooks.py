"""Lightweight connection hooks returned by ``taskops.get_connection``.

Each hook sends a high-level operation to the parent broker. The object itself
holds public metadata only: ``kind``, ``name``, ``extra``, and ``raw``. Its
``repr`` and ``str`` never contain a password, token, or private key.
"""

from __future__ import annotations

import base64
import json
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, ClassVar

from ._transport import request
from .errors import ConnectionOperationError


class _BrokerTransport:
    def resolve(self, name: str, kind: str | None) -> dict[str, object]:
        return request({"op": "resolve", "name": name, "kind": kind})

    def call(self, token: str, op: str, **kwargs: object) -> dict[str, object]:
        return request({"op": op, "token": token, **kwargs})


@dataclass(frozen=True)
class CommandResult:
    exit_code: int
    stdout: str
    stderr: str


class HttpResponse:
    def __init__(
        self,
        *,
        status_code: int,
        headers: dict[str, str],
        content: bytes,
        truncated: bool = False,
    ) -> None:
        self.status_code = status_code
        self.headers = headers
        self.content = content
        self.truncated = truncated

    @property
    def text(self) -> str:
        return self.content.decode("utf-8", errors="replace")

    def json(self) -> object:
        return json.loads(self.text)

    @property
    def ok(self) -> bool:
        return 200 <= self.status_code < 300

    def __repr__(self) -> str:
        return f"HttpResponse(status_code={self.status_code}, bytes={len(self.content)})"


class BaseConnectionHook:
    """Common metadata for every hook.

    ``extra`` is the stored Airflow-style JSON object. ``raw`` is the public
    column set the broker returned. Neither carries a decrypted credential.
    """

    kind: ClassVar[str] = ""

    def __init__(
        self,
        *,
        name: str,
        connection: dict[str, object],
        token: str,
        transport: Any,
    ) -> None:
        self.name = name
        self.id = int(connection.get("id") or 0)
        self.extra = dict(connection.get("extra") or {})
        self.raw = dict(connection.get("raw") or {})
        self._token = token
        self._transport = transport

    def _call(self, op: str, **kwargs: object) -> dict[str, object]:
        return self._transport.call(self._token, op, **kwargs)

    def __repr__(self) -> str:
        return f"{type(self).__name__}(kind={self.kind!r}, name={self.name!r})"

    def __str__(self) -> str:
        return self.__repr__()


class DataSourceHook(BaseConnectionHook):
    kind = "data_source"

    def query(self, sql: str, params: Sequence[object] | None = None) -> list[dict[str, object]]:
        response = self._call("sql_query", sql=sql, params=None if params is None else list(params))
        rows = response.get("rows")
        return list(rows) if isinstance(rows, list) else []

    def execute(self, sql: str, params: Sequence[object] | None = None) -> int:
        response = self._call("sql_execute", sql=sql, params=None if params is None else list(params))
        rowcount = response.get("rowcount")
        return int(rowcount) if isinstance(rowcount, int) else 0

    @contextmanager
    def connect(self) -> Iterator["_SqlConnection"]:
        connection = _SqlConnection(self)
        try:
            yield connection
        finally:
            connection.close()


class _SqlConnection:
    """DB-API-shaped proxy over the broker's parent-side connection."""

    def __init__(self, hook: DataSourceHook) -> None:
        self._hook = hook
        self._cursor: _SqlCursor | None = None
        self._closed = False

    def cursor(self) -> "_SqlCursor":
        if self._closed:
            raise ConnectionOperationError("data source connection is closed")
        if self._cursor is None:
            self._cursor = _SqlCursor(self._hook)
        return self._cursor

    def execute(self, sql: str, params: Sequence[object] | None = None) -> "_SqlCursor":
        cursor = self.cursor()
        cursor.execute(sql, params)
        return cursor

    def fetchall(self) -> list[dict[str, object]]:
        return self.cursor().fetchall()

    def fetchone(self) -> dict[str, object] | None:
        return self.cursor().fetchone()

    def fetchmany(self, size: int = 1) -> list[dict[str, object]]:
        return self.cursor().fetchmany(size)

    def commit(self) -> None:
        self._hook._call("sql_commit")

    def rollback(self) -> None:
        self._hook._call("sql_rollback")

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._cursor is not None:
            self._cursor.close()
            self._cursor = None
        self._hook._call("sql_close")

    def __enter__(self) -> "_SqlConnection":
        return self

    def __exit__(self, *_args: object) -> None:
        self.close()

    def __repr__(self) -> str:
        return f"SqlConnection(name={self._hook.name!r})"


class _SqlCursor:
    def __init__(self, hook: DataSourceHook) -> None:
        self._hook = hook
        self._cursor_id: int | None = None
        self.description: list[str] = []
        self.rowcount = -1
        self._closed = False

    def execute(self, sql: str, params: Sequence[object] | None = None) -> "_SqlCursor":
        if self._closed:
            raise ConnectionOperationError("cursor is closed")
        response = self._hook._call(
            "sql_cursor_execute",
            sql=sql,
            params=None if params is None else list(params),
        )
        raw_id = response.get("cursor")
        self._cursor_id = int(raw_id) if isinstance(raw_id, int) else None
        description = response.get("description")
        self.description = [str(item) for item in description] if isinstance(description, list) else []
        rowcount = response.get("rowcount")
        self.rowcount = int(rowcount) if isinstance(rowcount, int) else -1
        return self

    def fetchall(self) -> list[dict[str, object]]:
        return self._fetch(None)

    def fetchone(self) -> dict[str, object] | None:
        rows = self._fetch(1)
        return rows[0] if rows else None

    def fetchmany(self, size: int = 1) -> list[dict[str, object]]:
        return self._fetch(size)

    def __iter__(self) -> Iterator[dict[str, object]]:
        return iter(self.fetchall())

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._cursor_id is not None:
            self._hook._call("sql_cursor_close", cursor=self._cursor_id)
            self._cursor_id = None

    def _fetch(self, size: int | None) -> list[dict[str, object]]:
        if self._cursor_id is None:
            return []
        response = self._hook._call("sql_cursor_fetch", cursor=self._cursor_id, size=size)
        rows = response.get("rows")
        return list(rows) if isinstance(rows, list) else []

    def __enter__(self) -> "_SqlCursor":
        return self

    def __exit__(self, *_args: object) -> None:
        self.close()

    def __repr__(self) -> str:
        return f"SqlCursor(name={self._hook.name!r})"


class HostHook(BaseConnectionHook):
    kind = "host"

    def get_file(self, remote_path: str, local_path: str) -> int:
        response = self._call("host_get_file", remote_path=remote_path, local_path=local_path)
        return int(response.get("byte_size") or 0)

    def put_file(self, local_path: str, remote_path: str) -> int:
        response = self._call("host_put_file", local_path=local_path, remote_path=remote_path)
        return int(response.get("byte_size") or 0)

    def listdir(self, remote_path: str) -> list[str]:
        response = self._call("host_listdir", remote_path=remote_path)
        entries = response.get("entries")
        return [str(item) for item in entries] if isinstance(entries, list) else []

    def exists(self, remote_path: str) -> bool:
        response = self._call("host_exists", remote_path=remote_path)
        return bool(response.get("exists"))

    def run(self, cmd: str) -> CommandResult:
        response = self._call("host_run", command=cmd)
        return CommandResult(
            exit_code=int(response.get("exit_code") or 0),
            stdout=str(response.get("stdout") or ""),
            stderr=str(response.get("stderr") or ""),
        )


class HttpHook(BaseConnectionHook):
    kind = "http_connection"

    def request(
        self,
        method: str,
        path: str,
        *,
        headers: dict[str, str] | None = None,
        body: object = None,
        json: object = None,
    ) -> HttpResponse:
        merged = dict(headers or {})
        payload: object = body
        body_base64: str | None = None
        if isinstance(body, (bytes, bytearray)):
            body_base64 = base64.b64encode(bytes(body)).decode("ascii")
            payload = None
        if json is not None:
            payload = json
            if not any(name.lower() == "content-type" for name in merged):
                merged["Content-Type"] = "application/json"
        response = self._call(
            "http_request",
            method=method,
            path=path,
            headers=merged,
            body=payload,
            body_base64=body_base64,
        )
        encoded = response.get("body")
        content = base64.b64decode(encoded) if isinstance(encoded, str) else b""
        raw_headers = response.get("headers")
        return HttpResponse(
            status_code=int(response.get("status_code") or 0),
            headers={str(key): str(value) for key, value in (raw_headers or {}).items()},
            content=content,
            truncated=bool(response.get("truncated")),
        )

    def get(self, path: str, **kwargs: object) -> HttpResponse:
        return self.request("GET", path, **kwargs)

    def post(self, path: str, **kwargs: object) -> HttpResponse:
        return self.request("POST", path, **kwargs)

    def put(self, path: str, **kwargs: object) -> HttpResponse:
        return self.request("PUT", path, **kwargs)

    def patch(self, path: str, **kwargs: object) -> HttpResponse:
        return self.request("PATCH", path, **kwargs)

    def delete(self, path: str, **kwargs: object) -> HttpResponse:
        return self.request("DELETE", path, **kwargs)


class SmtpHook(BaseConnectionHook):
    kind = "smtp_connection"

    def send_email(
        self,
        to: str | Sequence[str],
        subject: str,
        *,
        body_html: str = "",
        body_text: str = "",
        cc: str | Sequence[str] | None = None,
        bcc: str | Sequence[str] | None = None,
        attachments: Sequence[str] | None = None,
    ) -> int:
        response = self._call(
            "smtp_send",
            to=to,
            subject=subject,
            body_html=body_html,
            body_text=body_text,
            cc=cc,
            bcc=bcc,
            attachments=[str(item) for item in (attachments or [])],
        )
        return int(response.get("recipients") or 0)


SDK_HOOKS: dict[str, type[BaseConnectionHook]] = {
    "data_source": DataSourceHook,
    "host": HostHook,
    "http_connection": HttpHook,
    "smtp_connection": SmtpHook,
}


def make_hook(
    *,
    kind: str,
    name: str,
    connection: dict[str, object],
    token: str,
    transport: Any,
) -> BaseConnectionHook:
    hook_type = SDK_HOOKS.get(kind)
    if hook_type is None:
        raise ConnectionOperationError(f"no SDK hook is registered for kind {kind!r}")
    return hook_type(name=name, connection=connection, token=token, transport=transport)
