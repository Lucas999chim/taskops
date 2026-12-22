from __future__ import annotations

import base64
import io
import re
import socket
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import BinaryIO, Literal, Protocol
from urllib.parse import urlsplit

import httpx

from app.services.http_url import HttpUrlError, pin_target

PROBE_TIMEOUT_SECONDS = 5
# A caller may pass no overall deadline while a long upload or stream is
# legitimate. Connecting is different: a blackholed TCP handshake must not
# hang the broker forever, so every request keeps a finite connect timeout.
CONNECT_TIMEOUT_SECONDS = 10.0
PUBLISHED_HEADERS = (
    "content-type",
    "content-length",
    "content-disposition",
    "etag",
    "last-modified",
    "location",
)
_CHUNK = 65536
_QUERY = re.compile(r"(https?://\S*?)\?\S*")

AuthKind = Literal["basic", "bearer", "none"]


class HttpBaseInvalid(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


class HttpCallError(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


class _Cancel(Protocol):
    @property
    def cancelled(self) -> bool: ...


@dataclass(frozen=True)
class HttpExchange:
    status_code: int
    headers: tuple[tuple[str, str], ...]
    byte_size: int
    # True when the caller capped the response with ``max_bytes`` and at least
    # one more byte was available but intentionally left unread.
    truncated: bool = False


class _BearerAuth(httpx.Auth):
    def __init__(self, token: str) -> None:
        self._token = token

    def auth_flow(self, request: httpx.Request) -> Iterator[httpx.Request]:
        request.headers["Authorization"] = "Bearer " + self._token
        yield request

    def __repr__(self) -> str:
        return "BearerAuth()"


class _NotCancelled:
    cancelled = False


class HttpCall:
    def __init__(
        self,
        *,
        base_url: str,
        client: httpx.Client,
        auth_kind: AuthKind,
        redact: Callable[[str], str],
    ) -> None:
        self.base_url = base_url
        self._client = client
        self._auth_kind = auth_kind
        self._redact = redact
        self._closed = False

    def auth_kind(self) -> AuthKind:
        return self._auth_kind

    def perform(
        self,
        *,
        method: str,
        url: str,
        headers: tuple[tuple[str, str], ...],
        body: BinaryIO | None,
        timeout_seconds: float | None,
        sink: BinaryIO,
        cancel: _Cancel,
        max_bytes: int | None = None,
    ) -> HttpExchange:
        if self._closed:
            raise HttpCallError("http call is closed")
        if cancel.cancelled:
            raise HttpCallError("cancelled")
        # Redirects are never followed, so this is the only hop that connects.
        # The URL is pinned to the address that was just validated, and the
        # client cannot resolve the hostname a second time to another one.
        try:
            target = pin_target(url)
        except HttpUrlError as exc:
            raise HttpCallError(exc.reason) from None
        request_headers = {name: value for name, value in headers}
        if target.host_header is not None and "host" not in {
            name.lower() for name in request_headers
        }:
            request_headers["Host"] = target.host_header
        extensions = (
            {"sni_hostname": target.sni_hostname}
            if target.sni_hostname is not None
            else None
        )
        content = None if body is None else _chunks(body)
        # Keep an explicit overall timeout when the attempt has one, but cap
        # the connect phase so a blackholed handshake cannot outlive it or
        # block forever when there is no deadline at all.
        connect_timeout = (
            CONNECT_TIMEOUT_SECONDS
            if timeout_seconds is None
            else min(timeout_seconds, CONNECT_TIMEOUT_SECONDS)
        )
        try:
            with self._client.stream(
                method,
                target.url,
                headers=request_headers,
                content=content,
                timeout=httpx.Timeout(timeout_seconds, connect=connect_timeout),
                follow_redirects=False,
                extensions=extensions,
            ) as response:
                size = 0
                truncated = False
                for chunk in response.iter_bytes(chunk_size=_CHUNK):
                    if cancel.cancelled:
                        raise HttpCallError("cancelled")
                    if max_bytes is not None and size + len(chunk) > max_bytes:
                        allowed = max(0, max_bytes - size)
                        if allowed:
                            sink.write(chunk[:allowed])
                            size += allowed
                        truncated = True
                        break
                    sink.write(chunk)
                    size += len(chunk)
                return HttpExchange(
                    status_code=response.status_code,
                    headers=_published(response.headers),
                    byte_size=size,
                    truncated=truncated,
                )
        except HttpCallError:
            raise
        except httpx.TimeoutException:
            raise HttpCallError("connection timed out") from None
        except httpx.HTTPError as exc:
            raise HttpCallError(self._public(exc)) from None

    def probe(self) -> None:
        self.perform(
            method="GET",
            url=self.base_url,
            headers=(),
            body=None,
            timeout_seconds=PROBE_TIMEOUT_SECONDS,
            sink=io.BytesIO(),
            cancel=_NotCancelled(),
        )

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._client.close()

    def abort(self) -> None:
        """Abort an in-flight request, including one still waiting for headers.

        ``httpx.Client.close()`` closes the pool but leaves the socket of an
        active stream open, so a server that accepts TCP and never sends
        response headers keeps the request blocked. Closing the active
        connection sockets first forces the stream to fail immediately.
        """
        transport = getattr(self._client, "_transport", None)
        pool = getattr(transport, "_pool", None)
        for connection in list(getattr(pool, "connections", ()) or ()):
            inner = getattr(connection, "_connection", None)
            network_stream = getattr(inner, "_network_stream", None)
            if network_stream is None:
                continue
            try:
                sock = network_stream.get_extra_info("socket")
            except Exception:
                continue
            if sock is None:
                continue
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                sock.close()
            except OSError:
                pass
        self.close()

    def __repr__(self) -> str:
        return f"HttpCall(base_url={self.base_url!r})"

    def __str__(self) -> str:
        return repr(self)

    def _public(self, exc: BaseException) -> str:
        text = self._redact(str(exc)).strip()
        if not text:
            return "connection failed"
        line = text.splitlines()[0].strip()
        if len(line) > 240:
            return "connection failed"
        return line


def build_call(*, base_url: str, username: str | None, password: str | None) -> HttpCall:
    auth: httpx.Auth | None
    kind: AuthKind
    hidden: list[str] = []
    if username is not None and password is not None:
        kind = "basic"
        auth = httpx.BasicAuth(username, password)
        token = base64.b64encode(f"{username}:{password}".encode()).decode("ascii")
        hidden.extend([password, token, f"Basic {token}"])
    elif password is not None:
        kind = "bearer"
        auth = _BearerAuth(password)
        hidden.extend([password, f"Bearer {password}"])
    else:
        kind = "none"
        auth = None
    # trust_env is off so an environment proxy cannot receive Authorization.
    client = httpx.Client(auth=auth, follow_redirects=False, trust_env=False)
    return HttpCall(
        base_url=base_url,
        client=client,
        auth_kind=kind,
        redact=_redactor(hidden),
    )


def require_base_url(value: str) -> str:
    stripped = value.strip()
    parsed = urlsplit(stripped)
    if (
        parsed.scheme not in {"http", "https"}
        or parsed.hostname is None
        or parsed.username is not None
        or parsed.password is not None
    ):
        raise HttpBaseInvalid("base_url must be an http(s) URL")
    return stripped


def _published(headers: httpx.Headers) -> tuple[tuple[str, str], ...]:
    found: list[tuple[str, str]] = []
    for name in PUBLISHED_HEADERS:
        value = headers.get(name)
        if value is not None:
            found.append((name, value))
    return tuple(found)


def _chunks(body: BinaryIO) -> Iterator[bytes]:
    while True:
        block = body.read(_CHUNK)
        if not block:
            return
        if isinstance(block, str):
            yield block.encode()
            continue
        yield block


def _redactor(hidden: list[str]):
    secrets = tuple(item for item in hidden if item)

    def redact(text: str) -> str:
        for secret in secrets:
            text = text.replace(secret, "")
        return _QUERY.sub(r"\1", text)

    return redact
