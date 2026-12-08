"""HttpCall keeps a finite connect timeout even with no overall deadline."""

from __future__ import annotations

import io

import httpx

from app.services.http_call import CONNECT_TIMEOUT_SECONDS, HttpCall


class _NotCancelled:
    cancelled = False


class _Response:
    status_code = 204
    headers = httpx.Headers({"content-type": "text/plain"})

    def iter_bytes(self, chunk_size: int):
        return iter(())


class _Stream:
    def __init__(self, captured: list[dict[str, object]]) -> None:
        self._captured = captured

    def __enter__(self) -> _Response:
        return _Response()

    def __exit__(self, *_exc: object) -> bool:
        return False


class _Client:
    """Capture the stream kwargs instead of opening a socket."""

    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []

    def stream(self, *_args: object, **kwargs: object) -> _Stream:
        self.calls.append(kwargs)
        return _Stream(self.calls)

    def close(self) -> None:
        return


def _call(client: _Client) -> HttpCall:
    return HttpCall(
        base_url="http://1.1.1.1/",
        client=client,  # type: ignore[arg-type]
        auth_kind="none",
        redact=lambda text: text,
    )


def _perform(call: HttpCall) -> None:
    call.perform(
        method="GET",
        url="http://1.1.1.1/",
        headers=(),
        body=None,
        timeout_seconds=None,
        sink=io.BytesIO(),
        cancel=_NotCancelled(),
    )


def test_no_overall_deadline_still_caps_connect():
    client = _Client()
    _perform(_call(client))

    timeout = client.calls[0]["timeout"]
    assert isinstance(timeout, httpx.Timeout)
    assert timeout.connect == CONNECT_TIMEOUT_SECONDS
    # Read/write keep the caller's "no deadline" choice for a long stream.
    assert timeout.read is None
    assert timeout.write is None


def test_a_shorter_overall_deadline_also_caps_connect():
    client = _Client()
    call = _call(client)
    call.perform(
        method="GET",
        url="http://1.1.1.1/",
        headers=(),
        body=None,
        timeout_seconds=2.5,
        sink=io.BytesIO(),
        cancel=_NotCancelled(),
    )

    timeout = client.calls[0]["timeout"]
    assert isinstance(timeout, httpx.Timeout)
    assert timeout.connect == 2.5
    assert timeout.read == 2.5
