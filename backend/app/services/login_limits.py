"""Database-backed login failure counters for every API worker.

The API may run with several workers, so the counters cannot live in process
memory. A configurable window (default 15 minutes) allows a configurable number
of failures (default five) per username and per client IP; the next attempt
gets 429 until the window ends. A successful login clears the username counter,
and expired rows are deleted lazily when a new failure is recorded so the table
does not grow without bound.

Both values are read from settings at call time. Changing the window applies
the new length to every existing counter row immediately; no migration runs.
"""

from __future__ import annotations

import ipaddress
import math
from datetime import datetime, timedelta

from fastapi import Request
from sqlalchemy import case, delete, or_, select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models.login_failure import LoginFailure
from app.services.lifecycle import utcnow

_MAX_KEY_LENGTH = 255


def login_failure_window() -> timedelta:
    """The lockout window shared by rate limiting and retention cleanup."""
    return timedelta(minutes=get_settings().login_failure_window_minutes)


def _limits() -> tuple[int, timedelta]:
    settings = get_settings()
    return settings.login_failure_limit, login_failure_window()


def client_ip(request: Request | None) -> str:
    """Return a normalised client IP, preferring the reverse proxy's header.

    ``docs/nginx.example.conf`` sets ``X-Real-IP`` from ``$remote_addr``. A
    deployment that exposes the API directly must not trust client-supplied
    forwarding headers; this helper is meant for the documented proxy setup.
    """
    if request is None:
        return "unknown"
    candidate = request.headers.get("x-real-ip", "").strip()
    if not candidate:
        candidate = request.headers.get("x-forwarded-for", "").split(",")[0].strip()
    if not candidate and request.client is not None:
        candidate = request.client.host
    try:
        return str(ipaddress.ip_address(candidate))
    except ValueError:
        return "unknown"


def login_retry_after(session: Session, username: str, ip: str) -> int | None:
    """Return the Retry-After seconds when this login is locked, else None."""
    limit, window = _limits()
    now = utcnow()
    cutoff = now - window
    rows = session.scalars(
        select(LoginFailure).where(
            LoginFailure.window_start >= cutoff,
            (
                (LoginFailure.scope == "username")
                & (LoginFailure.key == _key(username))
            )
            | ((LoginFailure.scope == "ip") & (LoginFailure.key == _key(ip))),
        )
    ).all()
    remaining = [
        row.window_start + window - now
        for row in rows
        if row.count >= limit
    ]
    if not remaining:
        return None
    return max(1, math.ceil(max(remaining).total_seconds()))


def record_login_failure(session: Session, username: str, ip: str) -> None:
    """Increment both counters atomically and clean up expired rows."""
    _, window = _limits()
    now = utcnow()
    cutoff = now - window
    session.execute(delete(LoginFailure).where(LoginFailure.window_start < cutoff))
    _increment(session, "username", _key(username), now, cutoff)
    _increment(session, "ip", _key(ip), now, cutoff)
    session.flush()


def clear_login_failures(session: Session, username: str, ip: str | None = None) -> None:
    """Clear the username counter after a successful login.

    The client IP counter is cleared too when ``ip`` is given: a busy NAT can
    accumulate failures from unrelated people, and a successful sign-in from
    that address is proof it should not stay locked.
    """
    conditions = [
        (LoginFailure.scope == "username") & (LoginFailure.key == _key(username))
    ]
    if ip is not None:
        conditions.append((LoginFailure.scope == "ip") & (LoginFailure.key == _key(ip)))
    session.execute(delete(LoginFailure).where(or_(*conditions)))
    session.flush()


def _key(value: str) -> str:
    return value[:_MAX_KEY_LENGTH]


def _increment(
    session: Session,
    scope: str,
    key: str,
    now: datetime,
    cutoff: datetime,
) -> None:
    table = LoginFailure.__table__
    from sqlalchemy.dialects.postgresql import insert
    statement = insert(table).values(
        scope=scope,
        key=key,
        window_start=now,
        count=1,
    )
    statement = statement.on_conflict_do_update(
        index_elements=[table.c.scope, table.c.key],
        set_={
            "count": case(
                (table.c.window_start < cutoff, 1),
                else_=table.c.count + 1,
            ),
            "window_start": case(
                (table.c.window_start < cutoff, now),
                else_=table.c.window_start,
            ),
        },
    )
    session.execute(statement)
