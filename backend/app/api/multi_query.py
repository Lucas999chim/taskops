"""Helpers for multi-value query filters shared by the list routes.

Clients may send a filter repeatedly (``?status=failed&status=running``) or as
a comma-separated value (``?status=failed,running``). Both shapes normalize to
one ordered, de-duplicated list and single values stay backwards compatible.
"""

from __future__ import annotations

from fastapi import HTTPException

from app.schemas import INT4_MAX


def split_multi(values: list[str] | None) -> list[str]:
    """Split repeated and comma-separated values into one clean list."""
    if not values:
        return []
    result: list[str] = []
    seen: set[str] = set()
    for raw in values:
        if raw is None:
            continue
        for part in str(raw).split(","):
            item = part.strip()
            if item and item not in seen:
                seen.add(item)
                result.append(item)
    return result


def parse_int_list(values: list[str], *, name: str) -> list[int]:
    """Parse positive integer identifiers, raising 422 on malformed input."""
    parsed: list[int] = []
    seen: set[int] = set()
    for item in values:
        try:
            number = int(item)
        except (TypeError, ValueError):
            raise HTTPException(status_code=422, detail=f"{name} must be an integer") from None
        if number < 1 or number > INT4_MAX:
            raise HTTPException(status_code=422, detail=f"{name} must be an integer")
        if number not in seen:
            seen.add(number)
            parsed.append(number)
    return parsed
