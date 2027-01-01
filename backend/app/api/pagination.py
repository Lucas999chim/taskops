"""Shared limit/offset paging for list endpoints.

Every paged list uses the same query parameters:

- ``limit``: page size. Default 50. Minimum 1. Maximum 200.
- ``offset``: number of matching rows to skip. Default 0. Minimum 0,
  maximum PostgreSQL INT4 ``2_147_483_647``.

The JSON body is ``items``, ``total``, ``limit``, ``offset``, and ``has_more``.
``items`` keeps the fields that list returned before paging. ``total`` counts
every row that matches the caller's filters, including rows outside this page.
``has_more`` is true when ``offset + len(items) < total``. An offset past the
end returns an empty ``items`` list with that ``total``.

On these routes ``offset`` is a row skip. The attempt-log route uses ``offset``
as a byte index into one log file.
"""

from __future__ import annotations

from dataclasses import dataclass

from fastapi import Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import INT4_MAX

DEFAULT_PAGE_LIMIT = 50
MAX_PAGE_LIMIT = 200


@dataclass(frozen=True)
class PageParams:
    limit: int
    offset: int


def get_page_params(
    limit: int = Query(
        DEFAULT_PAGE_LIMIT,
        ge=1,
        le=MAX_PAGE_LIMIT,
        description="Page size. Defaults to 50. Must be from 1 to 200.",
    ),
    offset: int = Query(
        0,
        ge=0,
        le=INT4_MAX,
        description=(
            "Number of matching rows to skip. Defaults to 0. "
            "Must not exceed 2147483647."
        ),
    ),
) -> PageParams:
    return PageParams(limit=limit, offset=offset)


def count_rows(session: Session, statement) -> int:
    """Count rows of ``statement`` without its ORDER BY clause."""
    counted = statement.order_by(None).subquery()
    total = session.scalar(select(func.count()).select_from(counted))
    return int(total or 0)


def page_payload(items: list, *, total: int, limit: int, offset: int) -> dict:
    return {
        "items": items,
        "total": total,
        "limit": limit,
        "offset": offset,
        "has_more": offset + len(items) < total,
    }
