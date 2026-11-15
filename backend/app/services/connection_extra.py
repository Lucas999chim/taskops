"""Airflow-style ``extra`` JSON for JDBC data sources and SSH hosts.

``extra`` sits beside the fixed fields (name, URL, host, port, credentials).
It does not replace them. A missing value (NULL) behaves like ``{}``.
Unknown keys are stored and returned unchanged.

Passwords and private keys stay in the encrypted columns. ``extra`` is not
encrypted and is returned by the API, so it must not hold secrets.

Wired keys are read when a worker or connectivity test opens the connection.
Every other key is only persisted.

SSH host (``open_ssh_launch``, ``open_sftp_session``, and ``probe_host``)
    ``connect_timeout``  Integer seconds, 1–3600. ``ssh -o ConnectTimeout``.
                         When it is absent, ``timeout`` is used the same way.
                         When both are absent, a connectivity test uses 5
                         seconds and a task run leaves ConnectTimeout unset
                         (the OpenSSH default).
    ``proxy_jump``       OpenSSH jump host: ``host``, ``user@host``, or
                         ``host:port``. Passed as ``ssh -J``. Absent means a
                         direct connection.
    ``proxy``            Used as ``proxy_jump`` only when ``proxy_jump`` is
                         absent and the value is a jump host string. Any other
                         shape is stored and not applied.
    ``ssl``              Boolean. ``true`` or absent keeps
                         ``StrictHostKeyChecking=accept-new``. ``false`` sets
                         ``StrictHostKeyChecking=no``. SSH has no TLS; this
                         flag is host-key checking.

JDBC data source (``open_sql_connection``)
    ``connect_timeout``  Integer seconds, 1–3600. When it is absent, ``timeout``
                         is used the same way. When both are absent, 30 seconds.
                         sqlite: ``sqlite3.connect(timeout=)`` busy timeout.
                         MySQL: PyMySQL ``connect_timeout``.
                         PostgreSQL: psycopg ``connect_timeout``. Values below
                         2 seconds are raised to 2 by that driver.
                         Oracle: python-oracledb ``tcp_connect_timeout``.
    ``ssl``              Boolean, or stored and not applied when it is not a
                         boolean.
                         sqlite: stored only. SQLite has no TLS.
                         MySQL: true requires TLS and does not verify a certificate.
                         false sets ``ssl_disabled``. Absent leaves preferred
                         mode. Certificate paths in other keys are stored only.
                         PostgreSQL: true sets ``sslmode=require``. false sets
                         ``sslmode=disable``. Absent leaves the driver default.
                         Oracle: true passes a default SSL context. false and
                         absent use plain TCP. Wallet paths are stored only.
    ``proxy``            Stored only for every SQL driver.
    ``proxy_jump``       Stored only for every SQL driver.
    JDBC query parameters on the URL are not applied. Unknown keys are stored.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any, Literal

ConnectionKind = Literal["data_source", "host"]

DEFAULT_SQL_CONNECT_TIMEOUT_SECONDS = 30
DEFAULT_SSH_PROBE_CONNECT_TIMEOUT_SECONDS = 5
DEFAULT_SSH_PROBE_COMMAND_TIMEOUT_SECONDS = 8

_MAX_EXTRA_BYTES = 16 * 1024
_MAX_DEPTH = 12
_MAX_KEY_LENGTH = 128
_USER = re.compile(r"[A-Za-z0-9._~-]{1,64}")
_HOST = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9._-]{0,253}[A-Za-z0-9])?")
_IPV4 = re.compile(r"(?:\d{1,3}\.){3}\d{1,3}")
_IPV6 = re.compile(r"\[[0-9A-Fa-f:.]{2,64}\]")


class ConnectionExtraError(ValueError):
    """``extra`` is not a JSON object this API can store."""


@dataclass(frozen=True)
class SshOptions:
    """SSH settings resolved from ``extra`` plus the caller's defaults."""

    connect_timeout: int | None
    proxy_jump: str | None
    verify_host_key: bool


def validate_connection_extra(value: object, *, kind: ConnectionKind) -> dict[str, Any]:
    """Return a JSON object safe to store. Reject anything that is not one."""
    if not isinstance(value, dict):
        raise ConnectionExtraError("extra must be a JSON object")
    _walk(value, 1)
    try:
        encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise ConnectionExtraError("extra must be a JSON object") from exc
    if len(encoded.encode("utf-8")) > _MAX_EXTRA_BYTES:
        raise ConnectionExtraError("extra is larger than 16 KB")
    normalized = json.loads(encoded)
    if not isinstance(normalized, dict):
        raise ConnectionExtraError("extra must be a JSON object")
    _check_wired(normalized, kind)
    return normalized


def sql_connect_timeout(extra: object) -> int:
    """Connect or sqlite busy timeout in seconds. Missing keys use 30."""
    parsed = _first_timeout(as_mapping(extra))
    if parsed is None:
        return DEFAULT_SQL_CONNECT_TIMEOUT_SECONDS
    return parsed


def sql_ssl_enabled(extra: object) -> bool | None:
    """Boolean ``ssl``, or None when it is absent or not a boolean.

    None means the driver default. A non-boolean value is stored and not applied.
    """
    data = as_mapping(extra)
    if "ssl" not in data:
        return None
    value = data["ssl"]
    if isinstance(value, bool):
        return value
    return None


def ssh_connect_timeout(extra: object, *, probe: bool) -> int | None:
    """ConnectTimeout seconds, or None when a task run should leave it unset."""
    parsed = _first_timeout(as_mapping(extra))
    if parsed is not None:
        return parsed
    if probe:
        return DEFAULT_SSH_PROBE_CONNECT_TIMEOUT_SECONDS
    return None


def ssh_proxy_jump(extra: object) -> str | None:
    """Jump host for ``ssh -J``, or None for a direct connection."""
    data = as_mapping(extra)
    for key in ("proxy_jump", "proxy"):
        value = data.get(key)
        if isinstance(value, str) and valid_proxy_jump(value):
            return value
    return None


def ssh_verify_host_key(extra: object) -> bool:
    """False only when ``ssl`` is boolean false. SSH still does not use TLS."""
    ssl = as_mapping(extra).get("ssl", True)
    if isinstance(ssl, bool):
        return ssl
    return True


def resolve_ssh_options(extra: object, *, probe: bool) -> SshOptions:
    return SshOptions(
        connect_timeout=ssh_connect_timeout(extra, probe=probe),
        proxy_jump=ssh_proxy_jump(extra),
        verify_host_key=ssh_verify_host_key(extra),
    )


def ssh_extra_note(extra: object, options: SshOptions) -> str | None:
    """One log line for wired keys that were actually set. Defaults stay quiet."""
    data = as_mapping(extra)
    parts: list[str] = []
    if ("connect_timeout" in data or "timeout" in data) and options.connect_timeout is not None:
        parts.append(f"connect_timeout={options.connect_timeout}")
    if options.proxy_jump is not None:
        parts.append(f"proxy_jump={options.proxy_jump}")
    if "ssl" in data and isinstance(data.get("ssl"), bool):
        parts.append("ssl=on" if options.verify_host_key else "ssl=off")
    if not parts:
        return None
    return "ssh extra: " + " ".join(parts)


def probe_command_timeout(connect_timeout: int | None) -> int:
    """How long a connectivity test waits for ``ssh`` to finish.

    The floor is 8 seconds. A longer connect timeout needs a longer wait, or
    the test would report a timeout before ConnectTimeout elapses.
    """
    if connect_timeout is None:
        return DEFAULT_SSH_PROBE_COMMAND_TIMEOUT_SECONDS
    return max(DEFAULT_SSH_PROBE_COMMAND_TIMEOUT_SECONDS, connect_timeout + 3)


def as_mapping(extra: object) -> dict[str, Any]:
    if isinstance(extra, dict):
        return extra
    return {}


def _first_timeout(data: dict[str, Any]) -> int | None:
    """First usable ``connect_timeout`` or ``timeout``. Invalid values are skipped."""
    for key in ("connect_timeout", "timeout"):
        if key not in data:
            continue
        raw = data[key]
        if isinstance(raw, bool) or not isinstance(raw, int):
            continue
        if 1 <= raw <= 3600:
            return raw
    return None


def valid_proxy_jump(value: str) -> bool:
    """True for one OpenSSH ``-J`` destination without spaces or options."""
    if value == "" or value != value.strip() or value.startswith("-") or any(ch.isspace() for ch in value):
        return False
    if "@" in value:
        user, hostport = value.split("@", 1)
        if user == "" or user.startswith("-") or _USER.fullmatch(user) is None:
            return False
    else:
        hostport = value
    if hostport.startswith("["):
        bracket, sep, port = hostport.partition("]")
        host = f"{bracket}]" if sep else ""
        if _IPV6.fullmatch(host) is None:
            return False
        if port == "":
            return True
        if not port.startswith(":"):
            return False
        return _port_ok(port[1:])
    host, sep, port = hostport.partition(":")
    if not _host_ok(host):
        return False
    if sep == "":
        return True
    return _port_ok(port)


def _check_wired(value: dict[str, Any], kind: ConnectionKind) -> None:
    _check_timeout(value, "connect_timeout")
    _check_timeout(value, "timeout")
    if kind == "data_source":
        return
    if kind == "host":
        if "ssl" in value and not isinstance(value["ssl"], bool):
            raise ConnectionExtraError("ssl must be true or false")
        _check_jump(value, "proxy_jump", allow_other_shapes=False)
        _check_jump(value, "proxy", allow_other_shapes=True)
        return
    unexpected: ConnectionKind = kind
    raise AssertionError(unexpected)


def _check_timeout(value: dict[str, Any], key: str) -> None:
    if key not in value:
        return
    raw = value[key]
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 1 or raw > 3600:
        raise ConnectionExtraError(f"{key} must be an integer from 1 to 3600")


def _check_jump(value: dict[str, Any], key: str, *, allow_other_shapes: bool) -> None:
    if key not in value:
        return
    raw = value[key]
    if isinstance(raw, str):
        if not valid_proxy_jump(raw):
            raise ConnectionExtraError(f"{key} must look like host, user@host, or host:port")
        return
    if allow_other_shapes:
        return
    raise ConnectionExtraError(f"{key} must look like host, user@host, or host:port")


def _walk(value: object, depth: int) -> None:
    if depth > _MAX_DEPTH:
        raise ConnectionExtraError("extra is nested too deeply")
    if isinstance(value, dict):
        for key, item in value.items():
            if (
                not isinstance(key, str)
                or key == ""
                or len(key) > _MAX_KEY_LENGTH
                or "\x00" in key
            ):
                raise ConnectionExtraError(
                    "extra keys must be non-empty strings of at most 128 characters"
                )
            _walk(item, depth + 1)
        return
    if isinstance(value, list):
        for item in value:
            _walk(item, depth + 1)
        return
    if value is None or isinstance(value, str | bool | int | float):
        return
    raise ConnectionExtraError("extra must be a JSON object")


def _host_ok(host: str) -> bool:
    if _IPV4.fullmatch(host) is not None:
        return all(0 <= int(part) <= 255 for part in host.split("."))
    return _HOST.fullmatch(host) is not None


def _port_ok(port: str) -> bool:
    if not port.isdigit():
        return False
    number = int(port)
    return 1 <= number <= 65535
