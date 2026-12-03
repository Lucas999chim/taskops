from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import SplitResult, urljoin, urlsplit

_STATUS = re.compile(r"^([1-5])(?:(\d{2})|xx)$")
_DEFAULT_PORTS = {"http": 80, "https": 443}


class HttpUrlError(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class StatusMatch:
    codes: frozenset[int]


def parse_status_match(text: str) -> StatusMatch:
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


def join_base(base: str, path: str, *, auth: bool = False) -> str:
    """Resolve ``path`` against ``base``.

    A connection that sends Basic or Bearer credentials may only talk to its
    own base origin: an absolute http(s) path must keep the base scheme, host,
    and port (an explicit default port matches the implicit one), and the
    final resolved URL is checked again so a whitespace or control-character
    prefix cannot turn a relative path into a cross-origin one. Without auth,
    an absolute path may still point at another host.
    """
    parsed = urlsplit(path)
    if parsed.scheme in {"http", "https"}:
        if auth:
            _require_same_origin(base, path)
        return path
    if parsed.scheme or parsed.netloc:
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
    if auth:
        _require_same_origin(base, joined)
    return joined


def _require_same_origin(base: str, url: str) -> None:
    base_origin = _origin(urlsplit(base))
    if base_origin is None:
        raise HttpUrlError("base_url must be an http(s) URL")
    url_origin = _origin(urlsplit(url))
    if url_origin is None:
        raise HttpUrlError("path is not an http(s) URL")
    if url_origin != base_origin:
        raise HttpUrlError("path must stay on the base origin")


def _origin(parts: SplitResult) -> tuple[str, str, int] | None:
    """Scheme, lowercased host, and port with the default port filled in."""
    scheme = parts.scheme.lower()
    if scheme not in _DEFAULT_PORTS or parts.hostname is None:
        return None
    try:
        port = parts.port
    except ValueError:
        return None
    return (scheme, parts.hostname.lower(), _DEFAULT_PORTS[scheme] if port is None else port)


def _http_origin(parsed: object) -> bool:
    scheme = getattr(parsed, "scheme", "")
    return (
        scheme in {"http", "https"}
        and getattr(parsed, "hostname", None) is not None
        and getattr(parsed, "username", None) is None
        and getattr(parsed, "password", None) is None
    )
