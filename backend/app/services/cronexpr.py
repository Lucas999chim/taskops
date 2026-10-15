"""Five-field cron matching.

Fields are minute, hour, day-of-month, month, and day-of-week.
A star is unrestricted. When both day fields are restricted, a date matches
if either field matches (standard cron). Sunday is 0 or 7.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime


class CronError(ValueError):
    """The expression is not a 5-field cron."""


_MONTHS = {
    "jan": 1,
    "feb": 2,
    "mar": 3,
    "apr": 4,
    "may": 5,
    "jun": 6,
    "jul": 7,
    "aug": 8,
    "sep": 9,
    "oct": 10,
    "nov": 11,
    "dec": 12,
}
_DOW = {
    "sun": 0,
    "mon": 1,
    "tue": 2,
    "wed": 3,
    "thu": 4,
    "fri": 5,
    "sat": 6,
}


@dataclass(frozen=True)
class CompiledCron:
    minutes: frozenset[int]
    hours: frozenset[int]
    doms: frozenset[int]
    months: frozenset[int]
    dows: frozenset[int]
    dom_star: bool
    dow_star: bool


def normalize_cron(expression: str) -> str:
    """Return a single-spaced 5-field expression, or raise ``CronError``."""
    parts = expression.strip().split()
    if len(parts) != 5:
        raise CronError("cron must have 5 fields")
    compile_cron(" ".join(parts))
    return " ".join(parts)


def compile_cron(expression: str) -> CompiledCron:
    parts = expression.strip().split()
    if len(parts) != 5:
        raise CronError("cron must have 5 fields")
    minutes, _minute_star = _field(parts[0], 0, 59, None)
    hours, _hour_star = _field(parts[1], 0, 23, None)
    doms, dom_star = _field(parts[2], 1, 31, None)
    months, _month_star = _field(parts[3], 1, 12, _MONTHS)
    dows, dow_star = _field(parts[4], 0, 7, _DOW, dow=True)
    if not minutes or not hours or not doms or not months or not dows:
        raise CronError("cron field is empty")
    return CompiledCron(
        minutes=minutes,
        hours=hours,
        doms=doms,
        months=months,
        dows=dows,
        dom_star=dom_star,
        dow_star=dow_star,
    )


def cron_matches(compiled: CompiledCron, local: datetime) -> bool:
    """True when ``local`` wall time matches. The timezone is the caller's."""
    if local.minute not in compiled.minutes or local.hour not in compiled.hours:
        return False
    if local.month not in compiled.months:
        return False
    return date_matches(compiled, local.date())


def date_matches(compiled: CompiledCron, day: date) -> bool:
    if day.month not in compiled.months:
        return False
    dom_ok = day.day in compiled.doms
    dow_ok = _cron_dow(day) in compiled.dows
    if compiled.dom_star and compiled.dow_star:
        return True
    if compiled.dom_star:
        return dow_ok
    if compiled.dow_star:
        return dom_ok
    return dom_ok or dow_ok


def _cron_dow(day: date) -> int:
    # datetime.weekday: Monday 0 … Sunday 6. Cron: Sunday 0 … Saturday 6.
    return (day.weekday() + 1) % 7


def _field(
    raw: str,
    low: int,
    high: int,
    names: dict[str, int] | None,
    *,
    dow: bool = False,
) -> tuple[frozenset[int], bool]:
    text = raw.strip().lower()
    if not text:
        raise CronError("empty cron field")
    values: set[int] = set()
    for part in text.split(","):
        piece = part.strip()
        if not piece:
            raise CronError("empty cron list item")
        step = 1
        base = piece
        if "/" in piece:
            base, step_text = piece.split("/", 1)
            if not step_text.isdigit() or int(step_text) < 1:
                raise CronError("invalid cron step")
            step = int(step_text)
            if not base:
                raise CronError("invalid cron step")
        if base == "*":
            start, end = low, high
        elif "-" in base:
            left, right = base.split("-", 1)
            if not left or not right or "-" in right:
                raise CronError("invalid cron range")
            start = _token(left, low, high, names)
            end = _token(right, low, high, names)
            if start > end:
                raise CronError("cron range is reversed")
        else:
            start = _token(base, low, high, names)
            end = high if "/" in piece else start
        for value in range(start, end + 1, step):
            if dow and value == 7:
                values.add(0)
            else:
                values.add(value)
    return frozenset(values), text == "*"


def _token(raw: str, low: int, high: int, names: dict[str, int] | None) -> int:
    key = raw.strip().lower()
    if names is not None and key in names:
        return names[key]
    if not key.isdigit():
        raise CronError("invalid cron token")
    value = int(key)
    if value < low or value > high:
        raise CronError("cron value is out of range")
    return value
