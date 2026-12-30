from __future__ import annotations

import base64
import errno
import io
import os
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

try:  # httpcore keeps the sync stream class private; fall back if it moves.
    from httpcore._backends.sync import SyncStream as _HTTPSyncStream
except ImportError:  # pragma: no cover - defensive import
    _HTTPSyncStream = None  # type: ignore[assignment]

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
    """Connecting, TLS handshake, or stream registration lost an abort race."""


class _FdExhaustedError(httpcore.ConnectError):
    """The process or system ran out of file descriptors to duplicate a socket."""


def _shutdown_and_close(sock: Any) -> None:
    """Shut a socket down and close it, ignoring already-closed errors.

    ``shutdown`` wakes a thread already blocked in a socket read/write/connect
    or TLS handshake; closing the descriptor alone does not reliably interrupt
    that thread on Linux.
    """
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except (OSError, ValueError):
        pass
    try:
        sock.close()
    except (OSError, ValueError):
        pass


def _dup_socket(sock: socket.socket) -> socket.socket | None:
    """Return a plain socket referring to the same connection as ``sock``.

    A duplicate lets abort() run ``shutdown`` on the live connection without
    touching an SSLSocket object that another thread is using for a handshake.
    """
    try:
        fd = os.dup(sock.fileno())
    except ValueError:
        return None
    except OSError as exc:
        if exc.errno in (errno.EMFILE, errno.ENFILE):
            raise _FdExhaustedError(
                f"cannot duplicate socket: {exc.strerror or exc}"
            ) from exc
        return None
    try:
        return socket.socket(sock.family, sock.type, sock.proto, fileno=fd)
    except OSError as exc:
        os.close(fd)
        if exc.errno in (errno.EMFILE, errno.ENFILE):
            raise _FdExhaustedError(
                f"cannot duplicate socket: {exc.strerror or exc}"
            ) from exc
        return None


def _interrupt_stream(stream: httpcore.NetworkStream) -> None:
    """Shut a stream's socket down and close the stream, ignoring cleanup errors."""
    try:
        sock = stream.get_extra_info("socket")
    except Exception:
        sock = None
    if sock is not None:
        _shutdown_and_close(sock)
    try:
        stream.close()
    except Exception:
        pass


class _AbortState:
    """Lock-protected registry of live network streams for one HttpCall.

    ``_handles`` holds temporary duplicates of sockets that are still in a
    blocking connect or TLS handshake. Those sockets are either not wrapped by
    a tracked stream yet or have been detached from the stream object by
    ``ssl.SSLContext.wrap_socket``, so abort() must shut the duplicate down to
    reach the live connection.
    """

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._aborted = False
        self._streams: set[_TrackedStream] = set()
        self._handles: set[socket.socket] = set()

    def is_aborted(self) -> bool:
        with self._lock:
            return self._aborted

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
            if not self._aborted:
                self._streams.add(wrapped)
                return wrapped
        # Socket I/O stays outside the registry lock.
        _interrupt_stream(stream)
        raise _AbortError("http call aborted")

    def add_handle(self, handle: socket.socket) -> bool:
        with self._lock:
            if self._aborted:
                return False
            self._handles.add(handle)
            return True

    def remove_handle(self, handle: socket.socket) -> bool:
        """Untrack a handle; True means the caller still owns and must close it."""
        with self._lock:
            if handle in self._handles:
                self._handles.discard(handle)
                return True
            return False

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
            handles = list(self._handles)
            self._handles.clear()
        # Socket I/O stays outside the registry lock.
        for tracked in streams:
            _interrupt_stream(tracked._inner)
        for handle in handles:
            _shutdown_and_close(handle)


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
        if self._state.is_aborted():
            raise _AbortError("http call aborted")
        # ``ssl_context.wrap_socket`` detaches this socket object (its fd
        # becomes -1) and hands the live descriptor to a new SSLSocket that
        # is local to httpcore until the handshake finishes. Keep a duplicate
        # registered so abort() can shut the real connection down and wake a
        # handshake blocked waiting for the server's ServerHello.
        handle: socket.socket | None = None
        try:
            sock = self._inner.get_extra_info("socket")
        except Exception:
            sock = None
        if isinstance(sock, socket.socket):
            try:
                handle = _dup_socket(sock)
            except _FdExhaustedError:
                # Without a duplicate abort() cannot interrupt the handshake;
                # release this connection instead of starting it unguarded.
                self._state.discard(self)
                try:
                    self._inner.close()
                except Exception:
                    pass
                if self._state.is_aborted():
                    raise _AbortError("http call aborted") from None
                raise
            if handle is not None and not self._state.add_handle(handle):
                handle.close()
                raise _AbortError("http call aborted")
        try:
            stream = self._inner.start_tls(
                ssl_context,
                server_hostname=server_hostname,
                timeout=timeout,
            )
        except Exception:
            # The inner stream closes its own socket on handshake failure, but
            # this wrapper would otherwise stay tracked forever.
            self._state.discard(self)
            if self._state.is_aborted():
                raise _AbortError("http call aborted") from None
            raise
        finally:
            if handle is not None and self._state.remove_handle(handle):
                try:
                    handle.close()
                except OSError:
                    pass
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
        if _HTTPSyncStream is not None and isinstance(
            self._inner, httpcore.SyncBackend
        ):
            return self._connect_tcp_interruptible(
                host,
                port,
                timeout=timeout,
                local_address=local_address,
                socket_options=socket_options,
            )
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

    def _connect_tcp_interruptible(
        self,
        host: str,
        port: int,
        *,
        timeout: float | None,
        local_address: str | None,
        socket_options: Any,
    ) -> httpcore.NetworkStream:
        """Connect while exposing a duplicate socket to abort().

        Mirrors httpcore's SyncBackend.connect_tcp but registers the socket
        before the blocking connect() call, so abort() can shut down a connect
        that is still waiting for a SYN/ACK.
        """
        source_address = None if local_address is None else (local_address, 0)
        try:
            addresses = socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM)
        except TimeoutError as exc:
            raise httpcore.ConnectTimeout(str(exc)) from None
        except OSError as exc:
            raise httpcore.ConnectError(str(exc)) from None
        last_error: OSError | None = None
        for family, socktype, proto, _name, address in addresses:
            sock: socket.socket | None = None
            handle: socket.socket | None = None
            try:
                sock = socket.socket(family, socktype, proto)
                if timeout is not None:
                    sock.settimeout(timeout)
                handle = _dup_socket(sock)
                if handle is not None:
                    if not self._state.add_handle(handle):
                        handle.close()
                        handle = None
                        raise _AbortError("http call aborted")
                elif self._state.is_aborted():
                    raise _AbortError("http call aborted")
                if source_address:
                    sock.bind(source_address)
                sock.connect(address)
                for option in socket_options or ():
                    sock.setsockopt(*option)
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                if handle is not None and self._state.remove_handle(handle):
                    handle.close()
                handle = None
                return self._state.register(_HTTPSyncStream(sock))
            except _AbortError:
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass
                raise
            except _FdExhaustedError:
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass
                if self._state.is_aborted():
                    raise _AbortError("http call aborted") from None
                raise
            except OSError as exc:
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass
                if self._state.is_aborted():
                    raise _AbortError("http call aborted") from None
                last_error = exc
            finally:
                if handle is not None and self._state.remove_handle(handle):
                    try:
                        handle.close()
                    except OSError:
                        pass
        if self._state.is_aborted():
            raise _AbortError("http call aborted")
        if last_error is not None:
            if isinstance(last_error, TimeoutError):
                raise httpcore.ConnectTimeout(str(last_error)) from None
            raise httpcore.ConnectError(str(last_error)) from None
        raise httpcore.ConnectError("getaddrinfo returns an empty list")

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
