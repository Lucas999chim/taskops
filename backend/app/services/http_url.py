from __future__ import annotations

import ipaddress
import re
import socket
from dataclasses import dataclass
from urllib.parse import SplitResult, urljoin, urlsplit, urlunsplit

from app.config import get_settings

_STATUS = re.compile(r"^([1-5])(?:(\d{2})|xx)$")
_DEFAULT_PORTS = {"http": 80, "https": 443}
_IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address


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


@dataclass(frozen=True)
class PinnedTarget:
    """A connect URL fixed to a validated address, plus what HTTP needs.

    ``url`` names the validated address directly, so the client never resolves
    the hostname a second time. ``host_header`` keeps the original authority
    for virtual hosting and ``sni_hostname`` keeps TLS SNI and certificate
    verification on the original name.
    """

    url: str
    host_header: str | None
    sni_hostname: str | None


def pin_target(url: str) -> PinnedTarget:
    """Resolve, validate, and pin one URL to the address it may connect to.

    The http operator never follows a redirect, so the only request it makes
    is this one. The returned URL already names the validated IP, which closes
    the DNS-rebinding gap between the check and the client's own resolution.

    A private, loopback, link-local, multicast, reserved, or otherwise
    non-global address is refused with ``target address is not allowed``.
    ``HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS`` turns the guard off for a
    deployment that must call internal hosts, and leaves the URL untouched.
    ``HTTP_OPERATOR_ALLOWED_HOSTS`` names hosts, IPs, or CIDRs that stay
    reachable either way; a named hostname is still resolved and pinned.
    """
    settings = get_settings()
    parts = urlsplit(url)
    host = parts.hostname
    if not _http_origin(parts) or host is None:
        raise HttpUrlError("path is not an http(s) URL")
    try:
        port = parts.port
    except ValueError:
        raise HttpUrlError("path is not an http(s) URL") from None
    if settings.http_operator_allow_private_networks:
        return PinnedTarget(url, None, None)
    names, networks = _allow_rules(settings.http_operator_allowed_hosts)
    host_allowed = host.lower() in names
    literal = _literal_address(host)
    if literal is not None:
        if not (
            _is_public(literal)
            or _in_networks(literal, networks)
            or host_allowed
        ):
            raise HttpUrlError("target address is not allowed")
        return PinnedTarget(url, None, None)
    try:
        addresses = _resolve(host, port)
    except HttpUrlError:
        # A hostname the operator explicitly trusted may live on a resolver
        # this process cannot reach (for example a compose network name while
        # running the suite). There is no address to pin, so keep the name.
        if host_allowed:
            return PinnedTarget(url, None, None)
        raise
    address = next(
        (
            candidate
            for candidate in addresses
            if host_allowed
            or _is_public(candidate)
            or _in_networks(candidate, networks)
        ),
        None,
    )
    if address is None:
        raise HttpUrlError("target address is not allowed")
    scheme = parts.scheme.lower()
    default_port = _DEFAULT_PORTS[scheme]
    authority = f"[{address}]" if address.version == 6 else str(address)
    netloc = authority if port in (None, default_port) else f"{authority}:{port}"
    pinned = urlunsplit(
        (scheme, netloc, parts.path or "/", parts.query, parts.fragment)
    )
    original = f"[{host}]" if ":" in host else host
    host_header = original if port in (None, default_port) else f"{original}:{port}"
    return PinnedTarget(
        pinned,
        host_header,
        host if scheme == "https" else None,
    )


def ensure_public_target(url: str) -> None:
    """Refuse a URL whose host is not a public address.

    Kept as the check-only entry point for callers and tests; the http
    operator uses ``pin_target`` so the validated address is the one it
    connects to.
    """
    pin_target(url)


def _in_networks(
    address: _IPAddress,
    networks: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...],
) -> bool:
    return any(address in network for network in networks)


def _literal_address(host: str) -> _IPAddress | None:
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        return None


def _allow_rules(
    spec: str,
) -> tuple[frozenset[str], tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]]:
    """Split the allowlist into hostnames and IP networks."""
    names: set[str] = set()
    networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    for token in spec.split(","):
        item = token.strip()
        if not item:
            continue
        try:
            networks.append(ipaddress.ip_network(item, strict=False))
        except ValueError:
            names.add(item.lower())
    return frozenset(names), tuple(networks)


def _resolve(host: str, port: int | None) -> tuple[_IPAddress, ...]:
    """Every address the host resolves to, or a refused URL."""
    try:
        infos = socket.getaddrinfo(
            host,
            port if port is not None else 80,
            type=socket.SOCK_STREAM,
            proto=socket.IPPROTO_TCP,
        )
    except (OSError, UnicodeError):
        raise HttpUrlError(f"host {host} could not be resolved") from None
    found: set[_IPAddress] = set()
    for _family, _kind, _proto, _name, sockaddr in infos:
        raw = str(sockaddr[0]).split("%", 1)[0]
        try:
            found.add(ipaddress.ip_address(raw))
        except ValueError:
            continue
    if not found:
        raise HttpUrlError(f"host {host} could not be resolved")
    # Stable order so a host with several addresses always pins the same one.
    return tuple(sorted(found, key=lambda address: (address.version, address.packed)))


def _is_public(address: _IPAddress) -> bool:
    """True only for a globally routable address.

    An IPv4-mapped IPv6 address is judged by the IPv4 address it carries, so
    ``::ffff:127.0.0.1`` cannot slip past as a "public" IPv6 literal.
    """
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        address = address.ipv4_mapped
    return bool(address.is_global) and not (
        address.is_private
        or address.is_loopback
        or address.is_link_local
        or address.is_multicast
        or address.is_reserved
        or address.is_unspecified
    )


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
