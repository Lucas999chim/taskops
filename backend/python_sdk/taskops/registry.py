"""Friendly aliases for the four stored connection kinds."""

from __future__ import annotations

from .errors import ConnectionKindError

CONNECTION_KINDS = (
    "data_source",
    "host",
    "http_connection",
    "smtp_connection",
)

KIND_ALIASES: dict[str, str] = {
    "ssh": "host",
    "sftp": "host",
    "http": "http_connection",
    "smtp": "smtp_connection",
    "email": "smtp_connection",
}


def canonical_kind(value: str) -> str:
    text = value.strip().lower()
    if text in CONNECTION_KINDS:
        return text
    if text in KIND_ALIASES:
        return KIND_ALIASES[text]
    allowed = sorted([*CONNECTION_KINDS, *KIND_ALIASES])
    raise ConnectionKindError(
        f"unknown connection kind {value!r}; use one of {', '.join(allowed)}"
    )
