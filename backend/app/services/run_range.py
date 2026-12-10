"""Time-window guard for the global run and node-run list endpoints.

The console only offers bounded presets plus Custom, and Custom is capped at
90 days. A preset sends ``started_from`` alone, so that lookback is accepted as
long as it is not older than 90 days. Custom sends both bounds, and a span over
90 days is refused. A ``started_to`` alone is refused because it has no lower
bound. Both bounds absent is the existing unbounded default used by internal
callers (task history paging and the run-detail header), so it stays valid.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

MAX_RANGE_DAYS = 90
MAX_RANGE = timedelta(days=MAX_RANGE_DAYS)


class RangeError(ValueError):
    """The requested ``started_from`` / ``started_to`` window is invalid."""


def naive_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def validate_started_range(
    started_from: datetime | None,
    started_to: datetime | None,
    *,
    now: datetime | None = None,
) -> None:
    """Reject a reversed or over-90-day window, and a ``to``-only window.

    A ``from``-only window is the bounded preset shape. It is accepted only
    within the last 90 days so a caller cannot turn the preset into an
    unbounded history scan.
    """
    if started_from is None:
        if started_to is None:
            return
        raise RangeError("started_from and started_to must be provided together")
    if started_to is None:
        start = naive_utc(started_from)
        reference = (
            naive_utc(now)
            if now is not None
            else datetime.now(timezone.utc).replace(tzinfo=None)
        )
        if reference - start > MAX_RANGE:
            raise RangeError(f"time range is limited to {MAX_RANGE_DAYS} days")
        return
    start = naive_utc(started_from)
    end = naive_utc(started_to)
    if end < start:
        raise RangeError("started_to must be after started_from")
    if end - start > MAX_RANGE:
        raise RangeError(f"time range is limited to {MAX_RANGE_DAYS} days")
