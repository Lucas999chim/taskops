"""The single registry of connection kinds a task-node script may ask for.

Four persisted connection kinds exist today. Each one maps to a lightweight
``taskops`` SDK hook, and friendly aliases let a script write ``kind="http"``
instead of the storage name ``http_connection``. ``tests/test_taskops_sdk.py``
asserts that the SDK's hook set is exactly this set, so adding a fifth kind
without a hook fails the suite.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class ConnectionKind:
    """One stored connection kind and the SDK hook that exposes it."""

    name: str
    hook: str
    table: str
    aliases: tuple[str, ...] = ()


CONNECTION_KINDS: dict[str, ConnectionKind] = {
    "data_source": ConnectionKind(
        name="data_source",
        hook="DataSourceHook",
        table="data_sources",
    ),
    "host": ConnectionKind(
        name="host",
        hook="HostHook",
        table="hosts",
        aliases=("ssh", "sftp"),
    ),
    "http_connection": ConnectionKind(
        name="http_connection",
        hook="HttpHook",
        table="http_connections",
        aliases=("http",),
    ),
    "smtp_connection": ConnectionKind(
        name="smtp_connection",
        hook="SmtpHook",
        table="smtp_connections",
        aliases=("smtp", "email"),
    ),
}

KIND_ALIASES: dict[str, str] = {
    alias: name
    for name, kind in CONNECTION_KINDS.items()
    for alias in kind.aliases
}


def canonical_kind(value: object) -> str:
    """Return the storage name for a kind or alias.

    ``None`` is not accepted here: the caller decides whether a missing kind
    is allowed (it is, when the name is unique across kinds).
    """
    if not isinstance(value, str) or value.strip() == "":
        raise ValueError("connection kind must be a non-empty string")
    text = value.strip().lower()
    if text in CONNECTION_KINDS:
        return text
    if text in KIND_ALIASES:
        return KIND_ALIASES[text]
    allowed = sorted([*CONNECTION_KINDS, *KIND_ALIASES])
    raise ValueError(f"unknown connection kind {value!r}; use one of {', '.join(allowed)}")
