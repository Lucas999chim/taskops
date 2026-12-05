from __future__ import annotations

import base64
import io
import re
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import BinaryIO, Literal, Protocol
from urllib.parse import urlsplit

import httpx

PROBE_TIMEOUT_SECONDS = 5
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
        timeout_seconds: floa…