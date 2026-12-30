"""HttpCall.abort() closes streams that finish connecting mid-abort."""

from __future__ import annotations

import errno
import io
import os
import socket
import threading
import time
from typing import Any

import httpcore
import httpx
import pytest

from app.config import get_settings
from app.services.http_call import HttpCall, HttpCallError, build_call


class _NotCancelled:
    cancelled = False


class _FakeStream(httpcore.NetworkStream):
    def __init__(
        self,
        *,
        response: bytes = b"",
        on_start_tls: Any = None,
        block_read: bool = False,
    ) -> None:
        self.response = response
        self._on_start_tls = on_start_tls
        self._block_read = block_read
        self.closed = False
        self.close_calls = 0
        self.read_calls = 0
        self.write_calls = 0
        self.read_started = threading.Event()
        self._closed_event = threading.Event()
        self.tls_calls: list[tuple[str | None, float | None]] = []

    def read(self, max_bytes: int, timeout: float | None = None) -> bytes:
        self.read_calls += 1
        self.read_started.set()
        if self._block_read:
            self._closed_event.wait(5)
            if self.closed:
                raise httpcore.ReadError("stream closed")
            return b""
        if self.closed:
            raise httpcore.ReadError("stream closed")
        if not self.response:
            return b""
        chunk, self.response = self.response, b""
        return chunk

    def write(self, buffer: bytes, timeout: float | None = None) -> None:
        self.write_calls += 1
        if self.closed:
            raise httpcore.WriteError("stream closed")

    def close(self) -> None:
        self.closed = True
        self.close_calls += 1
        self._closed_event.set()

    def start_tls(
        self,
        ssl_context: Any,
        server_hostname: str | None = None,
        timeout: float | None = None,
    ) -> httpcore.NetworkStream:
        self.tls_calls.append((server_hostname, timeout))
        if self._on_start_tls is not None:
            return self._on_start_tls()
        return self

    def get_extra_info(self, info: str) -> Any:
        if info == "socket":
            return None
        return None


class _HookBackend(httpcore.NetworkBackend):
    def __init__(self, stream: _FakeStream, *, on_connect: Any = None) -> None:
        self._stream = stream
        self._on_connect = on_connect
        self.connect_calls = 0

    def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: Any = None,
    ) -> httpcore.NetworkStream:
        self.connect_calls += 1
        if self._on_connect is not None:
            self._on_connect()
        return self._stream

    def connect_unix_socket(
        self,
        path: str,
        timeout: float | None = None,
        socket_options: Any = None,
    ) -> httpcore.NetworkStream:
        raise AssertionError("unix socket not expected")

    def sleep(self, seconds: float) -> None:
        return None


def _call_with_backend(
    base_url: str, backend: _HookBackend
) -> tuple[HttpCall, httpx.Client]:
    client = httpx.Client(trust_env=False)
    pool = client._transport._pool  # type: ignore[attr-defined]
    pool._network_backend = backend
    call = HttpCall(
        base_url=base_url,
        client=client,
        auth_kind="none",
        redact=lambda text: text,
    )
    return call, client


def _perform(call: HttpCall, url: str) -> None:
    call.perform(
        method="GET",
        url=url,
        headers=(),
        body=None,
        timeout_seconds=5,
        sink=io.BytesIO(),
        cancel=_NotCancelled(),
    )


def test_abort_after_connect_tcp_returns_closes_stream_and_raises_immediately():
    """Abort lands after the socket connected but before httpcore stores it."""
    stream = _FakeStream()
    holder: dict[str, HttpCall] = {}

    def abort_during_connect() -> None:
        # connect_tcp is about to return this stream, so it is not registered
        # on an HTTPConnection yet.
        holder["call"].abort()

    backend = _HookBackend(stream, on_connect=abort_during_connect)
    call, _client = _call_with_backend("http://1.1.1.1/", backend)
    holder["call"] = call

    started = time.monotonic()
    with pytest.raises(HttpCallError) as caught:
        _perform(call, "http://1.1.1.1/")
    elapsed = time.monotonic() - started

    assert "abort" in caught.value.reason.lower()
    assert stream.closed is True
    assert stream.close_calls == 1
    assert stream.read_calls == 0
    assert stream.write_calls == 0
    assert elapsed < 1.0
    assert call._abort_state._streams == set()

    # abort() is idempotent and must not close or fail a second time.
    call.abort()
    call.abort()
    assert stream.close_calls == 1


def test_abort_after_start_tls_returns_closes_new_stream_and_keeps_sni():
    tcp_stream = _FakeStream()
    tls_stream = _FakeStream()
    holder: dict[str, HttpCall] = {}

    def abort_during_handshake() -> httpcore.NetworkStream:
        # start_tls is about to return the TLS stream, still unregistered.
        holder["call"].abort()
        return tls_stream

    tcp_stream._on_start_tls = abort_during_handshake
    backend = _HookBackend(tcp_stream)
    call, _client = _call_with_backend("https://1.1.1.1/", backend)
    holder["call"] = call

    started = time.monotonic()
    with pytest.raises(HttpCallError) as caught:
        _perform(call, "https://1.1.1.1/")
    elapsed = time.monotonic() - started

    assert "abort" in caught.value.reason.lower()
    assert tcp_stream.tls_calls == [("1.1.1.1", 5)]
    assert tcp_stream.closed is True
    assert tcp_stream.close_calls == 1
    assert tls_stream.closed is True
    assert tls_stream.close_calls == 1
    assert tls_stream.read_calls == 0
    assert tls_stream.write_calls == 0
    assert elapsed < 1.0
    assert call._abort_state._streams == set()


def test_abort_wakes_a_stream_blocked_in_read():
    stream = _FakeStream(block_read=True)
    backend = _HookBackend(stream)
    call, _client = _call_with_backend("http://1.1.1.1/", backend)
    errors: list[BaseException] = []

    def run() -> None:
        try:
            _perform(call, "http://1.1.1.1/")
        except Exception as exc:  # pragma: no cover - asserted below
            errors.append(exc)

    worker = threading.Thread(target=run, name="http-abort-reader", daemon=True)
    worker.start()
    assert stream.read_started.wait(2), "request never reached the read phase"

    started = time.monotonic()
    call.abort()
    worker.join(timeout=2)
    elapsed = time.monotonic() - started

    assert worker.is_alive() is False
    assert elapsed < 1.0
    assert stream.closed is True
    assert stream.close_calls == 1
    assert errors and isinstance(errors[0], HttpCallError)
    assert call._abort_state._streams == set()


def test_abort_wakes_real_tls_handshake_blocked_on_loopback(monkeypatch):
    """A server that reads ClientHello and never replies must not hold abort()."""
    monkeypatch.setenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", "1")
    get_settings.cache_clear()
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    port = listener.getsockname()[1]
    hello_received = threading.Event()
    peer: dict[str, Any] = {}

    def serve() -> None:
        conn, _ = listener.accept()
        conn.settimeout(5)
        try:
            head = conn.recv(4096)
            peer["hello_bytes"] = len(head)
            hello_received.set()
            # Hang without sending ServerHello until the client closes.
            while True:
                chunk = conn.recv(4096)
                if not chunk:
                    peer["eof"] = True
                    break
        except OSError as exc:
            peer["error"] = exc
        finally:
            conn.close()

    server = threading.Thread(target=serve, name="tls-hello-peer", daemon=True)
    server.start()
    url = f"https://127.0.0.1:{port}/"
    call = build_call(base_url=url, username=None, password=None)
    failures: list[BaseException] = []

    def run() -> None:
        try:
            call.perform(
                method="GET",
                url=url,
                headers=(),
                body=None,
                timeout_seconds=4,
                sink=io.BytesIO(),
                cancel=_NotCancelled(),
            )
        except Exception as exc:  # asserted below
            failures.append(exc)

    worker = threading.Thread(target=run, name="http-abort-tls", daemon=True)
    try:
        worker.start()
        assert hello_received.wait(3), "server never received a TLS ClientHello"
        assert peer["hello_bytes"] > 0

        started = time.monotonic()
        call.abort()
        worker.join(timeout=1.5)
        elapsed = time.monotonic() - started

        assert worker.is_alive() is False, "abort() left TLS handshake blocked"
        assert elapsed < 1.5
        assert failures and isinstance(failures[0], HttpCallError)
        reason = failures[0].reason.lower()
        assert "abort" in reason
        assert "timed out" not in reason
        server.join(timeout=2)
        assert server.is_alive() is False
        assert peer.get("eof") is True or isinstance(
            peer.get("error"), (ConnectionResetError, BrokenPipeError)
        ), peer
        assert call._abort_state._streams == set()
        assert call._abort_state._handles == set()
    finally:
        call.abort()
        listener.close()
        worker.join(timeout=1)
        server.join(timeout=1)


def test_normal_close_untracks_stream_without_leaking():
    response = b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n"
    stream = _FakeStream(response=response)
    backend = _HookBackend(stream)
    call, client = _call_with_backend("http://1.1.1.1/", backend)

    _perform(call, "http://1.1.1.1/")

    assert stream.closed is False
    assert len(call._abort_state._streams) == 1

    # Closing the client closes the pooled keepalive connection, which closes
    # the tracked stream and removes it from the registry.
    client.close()
    assert stream.closed is True
    assert stream.close_calls == 1
    assert call._abort_state._streams == set()

    call.abort()
    assert stream.close_calls == 1


def test_start_tls_failure_untracks_stream_and_releases_socket(monkeypatch):
    """A failed handshake must not leave one tracked wrapper per attempt."""
    monkeypatch.setenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", "1")
    get_settings.cache_clear()
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen(8)
    listener.settimeout(2)
    port = listener.getsockname()[1]

    def serve() -> None:
        while True:
            try:
                conn, _ = listener.accept()
            except OSError:
                return
            try:
                conn.settimeout(2)
                conn.recv(4096)
                conn.sendall(b"not a TLS server\r\n")
            except OSError:
                pass
            finally:
                conn.close()

    server = threading.Thread(target=serve, name="tls-reject-peer", daemon=True)
    server.start()
    url = f"https://127.0.0.1:{port}/"
    call = build_call(base_url=url, username=None, password=None)
    fd_dir = "/proc/self/fd"
    baseline = len(os.listdir(fd_dir)) if os.path.isdir(fd_dir) else None
    try:
        for _ in range(5):
            with pytest.raises(HttpCallError):
                call.perform(
                    method="GET",
                    url=url,
                    headers=(),
                    body=None,
                    timeout_seconds=3,
                    sink=io.BytesIO(),
                    cancel=_NotCancelled(),
                )
            assert call._abort_state._streams == set()
            assert call._abort_state._handles == set()
        if baseline is not None:
            assert len(os.listdir(fd_dir)) <= baseline + 1
    finally:
        call.abort()
        listener.close()
        server.join(timeout=2)
        get_settings.cache_clear()


def test_emfile_while_duplicating_socket_fails_fast_and_closes_stream(monkeypatch):
    """EMFILE during TLS setup must fail fast instead of hanging or leaking."""
    monkeypatch.setenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", "1")
    get_settings.cache_clear()
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    listener.settimeout(3)
    port = listener.getsockname()[1]
    accepted = threading.Event()
    peer: dict[str, Any] = {}

    def serve() -> None:
        try:
            conn, _ = listener.accept()
        except OSError as exc:
            peer["accept_error"] = exc
            return
        accepted.set()
        conn.settimeout(5)
        received = 0
        try:
            while True:
                data = conn.recv(4096)
                if not data:
                    break
                received += len(data)
            peer["received"] = received
        except OSError as exc:
            peer["error"] = exc
        finally:
            conn.close()

    server = threading.Thread(target=serve, name="emfile-peer", daemon=True)
    server.start()
    real_dup = os.dup
    dup_calls = 0

    def flaky_dup(fd: int) -> int:
        nonlocal dup_calls
        dup_calls += 1
        # The connect phase takes one duplicate; start_tls hits the fd limit.
        if dup_calls == 2:
            raise OSError(errno.EMFILE, "Too many open files")
        return real_dup(fd)

    monkeypatch.setattr(os, "dup", flaky_dup)
    url = f"https://127.0.0.1:{port}/"
    call = build_call(base_url=url, username=None, password=None)
    try:
        started = time.monotonic()
        with pytest.raises(HttpCallError) as caught:
            call.perform(
                method="GET",
                url=url,
                headers=(),
                body=None,
                timeout_seconds=10,
                sink=io.BytesIO(),
                cancel=_NotCancelled(),
            )
        elapsed = time.monotonic() - started

        assert dup_calls == 2
        assert elapsed < 2.0
        assert "too many open files" in caught.value.reason.lower()
        assert accepted.wait(2), "underlying TCP connection stayed open"
        server.join(timeout=2)
        assert server.is_alive() is False
        assert peer.get("received") == 0
        assert call._abort_state._streams == set()
        assert call._abort_state._handles == set()
    finally:
        call.abort()
        listener.close()
        server.join(timeout=2)
        get_settings.cache_clear()
