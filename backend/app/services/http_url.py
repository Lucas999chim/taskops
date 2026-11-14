"""Join an HTTP path to a base URL, and expand expected status tokens.

This module does not open a socket and does not see a password.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import urljoin, urlsplit

_STATUS = re.compile(r"^([1-5])(?:(\d{2})|xx)$")


class HttpUrlError(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class StatusMatch:
    """Expanded status codes. ``2xx`` is 200 through 299."""

    codes: frozenset[int]


def parse_status_match(text: str) -> StatusMatch:
    """Comma-separated ``NNN`` or ``Nxx`` tokens. Empty means 2xx.

    ``200-299`` is rejected so the field has one syntax.
    """
    stripped = text.strip()
    if stripped == "":
        return StatusMatch(frozenset(range(200, 300)))
    codes: set[int] = set()
    for part in stripped.split(","):
        token = part.strip()
        match = _STATUS.fullmatch(token)
        if match is None:
            raise HttpUrlError("expected status is invalid")
        family = int(match.group(1))
        exact = match.group(2)
        if exact is None:
            start = family * 100
            codes.update(range(start, start + 100))
            continue
        codes.add(int(f"{family}{exact}"))
    return StatusMatch(frozenset(codes))


def join_base(base: str, path: str) -> str:
    """Absolute http(s) URL, or a path joined to ``base``.

    An absolute http(s) path is returned unchanged. Any other scheme, or a
    path that starts with ``//``, is rejected. A rooted path replaces the
    base path. A relative path is joined under the base.
    """
    parsed = urlsplit(path)
    if parsed.scheme in {"http", "https"}:
        return path
    if parsed.scheme or path.startswith("//"):
        raise HttpUrlError("path is not an http(s) URL")
    base_parts = urlsplit(base)
    if not _http_origin(base_parts):
        raise HttpUrlError("base_url must be an http(s) URL")
    if path.startswith("/"):
        joined = urljoin(base, path)
    else:
        root = base if base.endswith("/") else base + "/"
        joined = urljoin(root, path)
    if not _http_origin(urlsplit(joined)):
        raise HttpUrlError("path is not an http(s) URL")
    return joined


def _http_origin(parsed: object) -> bool:
    scheme = getattr(parsed, "scheme", "")
    return (
        scheme in {"http", "https"}
        and getattr(parsed, "hostname", None) is not None
        and getattr(parsed, "username", None) is None
        and getattr(parsed, "password", None) is None
    )
