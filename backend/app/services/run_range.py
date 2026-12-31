"""Time-window guards for the run, node-run, and audit list endpoints.

The console only offers bounded presets plus Custom, and Custom is capped at
90 days. A preset sends ``started_from`` (or ``from`` for audits) alone, so that
lookback is accepted as long as it is not older than 90 days. Custom sends both
bounds, and a span over 90 days is refused. A ``to``-only window is refused
because it has no lower bound.

Runs keep both bounds absent as the existing unbounded default used by internal
callers (task history paging and the run-detail header). Audits have no such
internal caller: omitting both bounds resolves to the bounded last 7 days so a
direct request cannot scan the whole audit table.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

MAX_RANGE_DAYS = 90
MAX_RANGE = timedelta(days=MAX_RANGE_DAYS)
DEFAULT_AUDIT_RANGE_DAYS = 7
DEFAULT_AUDIT_RANGE = timedelta(days=DEFAULT_AUDIT_RANGE_DAYS)


class RangeError(ValueError):
    """The requested ``started_from`` / ``started_to`` window is invalid."""


def naive_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    try:
        return value.astimezone(timezone.utc).replace(tzinfo=None)
    except OverflowError:
        raise RangeError("time range is out of bounds") from None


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


def resolve_audit_range(
    date_from: datetime | None,
    date_to: datetime | None,
    *,
    now: datetime | None = None,
) -> tuple[datetime, datetime | None]:
    """Resolve and validate ``GET /audits`` bounds in naive UTC.

    Both bounds absent defaults to the last 7 days. A ``from``-only preset is
    accepted when the lookback is at most 90 days, and a ``to``-only request is
    refused. Explicit bounds allow an exact 90-day span and reject anything
    longer, matching ``validate_started_range``.
    """
    reference = (
        naive_utc(now)
        if now is not None
        else datetime.now(timezone.utc).replace(tzinfo=None)
    )
    if date_from is None:
        if date_to is None:
            return reference - DEFAULT_AUDIT_RANGE, None
        raise RangeError("from and to must be provided together")
    start = naive_utc(date_from)
    if date_to is None:
        if reference - start > MAX_RANGE:
            raise RangeError(f"time range is limited to {MAX_RANGE_DAYS} days")
        return start, None
    end = naive_utc(date_to)
    if end < start:
        raise RangeError("to must be on or after from")
    if end - start > MAX_RANGE:
        raise RangeError(f"time range is limited to {MAX_RANGE_DAYS} days")
    return start, end
