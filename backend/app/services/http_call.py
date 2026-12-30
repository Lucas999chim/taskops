from __future__ import annotations

import base64
import io
import re
import socket
import ssl
import threading
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Any, BinaryIO, Literal, Protocol
from urllib.parse import urlsplit

import httpcore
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


class _AbortError(httpcore.ConnectError):
    """A stream finished connecting after the call was aborted."""


def _interrupt_stream(stream: httpcore.NetworkStream) -> None:
    """Shut a stream's socket down and close the stream, ignoring cleanup errors.

    ``shutdown`` wakes a thread already blocked in a socket read; closing the
    descriptor alone does not reliably interrupt that thread on Linux.
    """
    try:
        sock = stream.get_extra_info("socket")
    except Exception:
        sock = None
    if sock is not None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
    try:
        stream.close()
    except Exception:
        pass


class _AbortState:
    """Lock-protected registry of live network streams for one HttpCall."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._aborted = False
        self._streams: set[_TrackedStream] = set()

    def register(
        self,
        stream: httpcore.NetworkStream,
        *,
        replacing: _TrackedStream | None = None,
    ) -> _TrackedStream:
        with self._lock:
            if replacing is not None:
                replacing._superseded_locked()
            wrapped = _TrackedStream(stream, self)
            if self._aborted:
                _interrupt_stream(stream)
                raise _AbortError("http call aborted")
            self._streams.add(wrapped)
            return wrapped

    def discard(self, tracked: _TrackedStream) -> None:
        with self._lock:
            self._streams.discard(tracked)

    def abort(self) -> None:
        with self._lock:
            if self._aborted:
                return
            self._aborted = True
            streams = list(self._streams)
            self._streams.clear()
            for tracked in streams:
                tracked._closed = True
                _interrupt_stream(tracked._inner)


class _TrackedStream(httpcore.NetworkStream):
    """Forwards a NetworkStream and stays registered until it closes."""

    def __init__(self, inner: httpcore.NetworkStream, state: _AbortState) -> None:
        self._inner = inner
        self._state = state
        self._closed = False

    def _superseded_locked(self) -> None:
        self._closed = True
        self._state._streams.discard(self)

    def read(self, max_bytes: int, timeout: float | None = None) -> bytes:
        return self._inner.read(max_bytes, timeout=timeout)

    def write(self, buffer: bytes, timeout: float | None = None) -> None:
        self._inner.write(buffer, timeout=timeout)

    def close(self) -> None:
        with self._state._lock:
            self._state._streams.discard(self)
            if self._closed:
                return
            self._closed = True
        self._inner.close()

    def start_tls(
        self,
        ssl_context: ssl.SSLContext,
        server_hostname: str | None = None,
        timeout: float | None = None,
    ) -> httpcore.NetworkStream:
        with self._state._lock:
            if self._state._aborted:
                raise _AbortError("http call aborted")
        stream = self._inner.start_tls(
            ssl_context,
            server_hostname=server_hostname,
            timeout=timeout,
        )
        return self._state.register(stream, replacing=self)

    def get_extra_info(self, info: str) -> Any:
        return self._inner.get_extra_info(info)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


class _AbortableBackend(httpcore.NetworkBackend):
    """Wraps an httpcore backend so streams are registered before use."""

    def __init__(self, inner: httpcore.NetworkBackend, state: _AbortState) -> None:
        self._inner = inner
        self._state = state

    def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: Any = None,
    ) -> httpcore.NetworkStream:
        stream = self._inner.connect_tcp(
            host,
            port,
            timeout=timeout,
            local_address=local_address,
            socket_options=socket_options,
        )
        # abort() may have run while connect_tcp was finishing, before
        # httpcore assigns this stream to its connection object.
        return self._state.register(stream)

    def connect_unix_socket(
        self,
        path: str,
        timeout: float | None = None,
        socket_options: Any = None,
    ) -> httpcore.NetworkStream:
        stream = self._inner.connect_unix_socket(
            path,
            timeout=timeout,
            socket_options=socket_options,
        )
        return self._state.register(stream)

    def sleep(self, seconds: float) -> None:
        self._inner.sleep(seconds)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


def _wrap_client_transports(client: httpx.Client) -> _AbortState:
    state = _AbortState()
    transports: list[Any] = []
    default_transport = getattr(client, "_transport", None)
    if default_transport is not None:
        transports.append(default_transport)
    mounts = getattr(client, "_mounts", None)
    if isinstance(mounts, dict):
        transports.extend(mounts.values())
    seen_pools: set[int] = set()
    for transport in transports:
        pool = getattr(transport, "_pool", None)
        if pool is None or id(pool) in seen_pools:
            continue
        seen_pools.add(id(pool))
        backend = getattr(pool, "_network_backend", None)
        if backend is None or isinstance(backend, _AbortableBackend):
            continue
        pool._network_backend = _AbortableBackend(backend, state)
    return state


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
        self._abort_state = _wrap_client_transports(client)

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
        response headers keeps the request blocked. The locked stream registry
        closes every live stream, including one that finishes connecting right
        as abort() runs, and the socket sweep below covers clients whose
        transport pools were not wrapped. Repeated calls are idempotent.
        """
        self._abort_state.abort()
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
