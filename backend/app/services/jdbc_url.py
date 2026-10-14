"""JDBC URL shape check.

A legal URL is ``jdbc:<subprotocol>:<subname>``. This does not add drivers.
Only ``jdbc:sqlite:`` is executed in this slice.
"""

from __future__ import annotations

import re

_JDBC_URL = re.compile(r"jdbc:[A-Za-z][A-Za-z0-9+.-]*:.+")


class JdbcUrlError(ValueError):
    """The value is not a JDBC URL."""


def require_jdbc_url(value: str) -> str:
    stripped = value.strip()
    if _JDBC_URL.fullmatch(stripped) is None:
        raise JdbcUrlError("jdbc url must look like jdbc:<subprotocol>:<subname>")
    return stripped
