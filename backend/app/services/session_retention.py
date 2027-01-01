"""Purge invalid login sessions plus expired tokens and stale login failures.

A session is invalid when it is revoked, when its absolute expiry has passed,
when it has been idle past the timeout, or when it predates the lifetime
columns (NULL). A valid session is never deleted.

Deletes go in batches of about 500 so one sweep cannot hold the database write
lock for the whole table. The API sweeps once at startup and then at most once
every 24 hours per process, triggered by a login; ``SESSION_PURGE_GRACE_DAYS``
defaults to 7 and 0 deletes as soon as a session is invalid.

Grace is measured from the moment the session became invalid: the latest of
``expires_at`` (once reached) and ``revoked_at``, ``last_used_at`` plus the idle
timeout for an idle session, or ``created_at`` for a row that predates the
lifetime columns. A second sweep with the same cutoff finds nothing left.

Within each batch the candidate ids are re-read inside the delete transaction
and the DELETE repeats the "still due" predicate itself. A request can refresh
``last_used_at`` and commit between the re-read and the DELETE; under
PostgreSQL READ COMMITTED the re-read alone cannot see that commit, but the
DELETE re-checks its predicate against the updated row and leaves it alone.
"""

from __future__ import annotations

import logging
import threading
from datetime import datetime, timedelta

from sqlalchemy import and_, delete, or_, select, tuple_
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import immediate_transaction
from app.models.auth_session import AuthSession
from app.models.login_failure import LoginFailure
from app.models.service_account import ServiceToken
from app.services.lifecycle import utcnow
from app.services.login_limits import login_failure_window

logger = logging.getLogger("task_orchestrator.session_retention")

# Rows deleted per batch, so one transaction stays short.
BATCH_ROWS = 500
# The runtime sweep runs at most this often after the startup sweep.
SWEEP_INTERVAL = timedelta(hours=24)

_sweep_lock = threading.Lock()
_last_sweep_at: datetime | None = None


def purge_expired_sessions(*, now: datetime | None = None) -> int:
    """Purge invalid sessions, expired service tokens, and stale login failures.

    Returns the total number of rows deleted. Each category is removed in
    short transactions; active sessions, unexpired tokens, and counters still
    inside the active lockout window are never touched.
    """
    settings = get_settings()
    moment = utcnow() if now is None else now
    grace = timedelta(days=settings.session_purge_grace_days)
    idle = timedelta(minutes=settings.session_idle_timeout_minutes)
    deleted = 0
    last_id = 0
    while True:
        with immediate_transaction() as tx:
            rows = tx.session.execute(
                select(
                    AuthSession.id,
                    AuthSession.created_at,
                    AuthSession.expires_at,
                    AuthSession.last_used_at,
                    AuthSession.revoked_at,
                )
                .where(
                    AuthSession.id > last_id,
                    or_(
                        AuthSession.revoked_at.is_not(None),
                        AuthSession.expires_at.is_(None),
                        AuthSession.last_used_at.is_(None),
                        AuthSession.expires_at <= moment,
                        AuthSession.last_used_at < moment - idle,
                    ),
                )
                .order_by(AuthSession.id.asc())
                .limit(BATCH_ROWS)
            ).all()
            if not rows:
                tx.commit()
                break
            candidates = [
                row.id for row in rows if _due_for_purge(row, moment, grace, idle)
            ]
            ids = _select_still_due(tx.session, candidates, moment, grace, idle)
            if ids:
                result = tx.session.execute(
                    delete(AuthSession).where(
                        AuthSession.id.in_(ids),
                        _due_predicate(moment, grace, idle),
                    )
                )
                deleted += max(result.rowcount or 0, 0)
            tx.commit()
        last_id = rows[-1].id

    deleted_sessions = deleted
    deleted_tokens = _purge_expired_service_tokens(moment)
    deleted_failures = _purge_stale_login_failures(moment)
    total = deleted_sessions + deleted_tokens + deleted_failures
    if total:
        logger.info(
            "retention sweep deleted %d sessions, %d service tokens, %d login failures",
            deleted_sessions,
            deleted_tokens,
            deleted_failures,
        )
    return total


def _purge_expired_service_tokens(now: datetime) -> int:
    """Delete service tokens whose expiry is strictly before ``now``.

    Ids advance monotonically so each row is read at most once even without an
    index on ``expires_at``. The DELETE repeats the expiry predicate so a token
    refreshed to a later expiry between the read and the delete survives.
    """
    deleted = 0
    last_id = 0
    while True:
        with immediate_transaction() as tx:
            ids = tx.session.scalars(
                select(ServiceToken.id)
                .where(ServiceToken.id > last_id, ServiceToken.expires_at < now)
                .order_by(ServiceToken.id.asc())
                .limit(BATCH_ROWS)
            ).all()
            if not ids:
                tx.commit()
                break
            result = tx.session.execute(
                delete(ServiceToken).where(
                    ServiceToken.id.in_(ids),
                    ServiceToken.expires_at < now,
                )
            )
            deleted += max(result.rowcount or 0, 0)
            tx.commit()
        last_id = ids[-1]
    return deleted


def _purge_stale_login_failures(now: datetime) -> int:
    """Delete login-failure counters whose lockout window has fully elapsed.

    Rows are deleted in keyset batches over the composite primary key
    ``(scope, key)`` so each transaction stays short and the advisory lock is
    released between batches. The DELETE repeats the stale-window predicate so
    a row reset by a fresh failure after the batch read (``window_start >=
    cutoff``) survives.
    """
    cutoff = now - login_failure_window()
    deleted = 0
    last: tuple[str, str] | None = None
    while True:
        with immediate_transaction() as tx:
            statement = select(LoginFailure.scope, LoginFailure.key).where(
                LoginFailure.window_start < cutoff
            )
            if last is not None:
                last_scope, last_key = last
                statement = statement.where(
                    or_(
                        LoginFailure.scope > last_scope,
                        and_(
                            LoginFailure.scope == last_scope,
                            LoginFailure.key > last_key,
                        ),
                    )
                )
            rows = tx.session.execute(
                statement.order_by(LoginFailure.scope.asc(), LoginFailure.key.asc()).limit(
                    BATCH_ROWS
                )
            ).all()
            if not rows:
                tx.commit()
                break
            result = tx.session.execute(
                delete(LoginFailure).where(
                    tuple_(LoginFailure.scope, LoginFailure.key).in_(
                        [(row[0], row[1]) for row in rows]
                    ),
                    LoginFailure.window_start < cutoff,
                )
            )
            deleted += max(result.rowcount or 0, 0)
            tx.commit()
        last = (rows[-1][0], rows[-1][1])
    return deleted


def _select_still_due(
    session: Session,
    candidate_ids: list[int],
    now: datetime,
    grace: timedelta,
    idle: timedelta,
) -> list[int]:
    """Re-read the candidates inside the delete transaction.

    A request can touch a session after the scan (a login refreshes
    ``last_used_at``, or a row is revoked or updated). Re-reading by id narrows
    the DELETE, but under PostgreSQL READ COMMITTED a commit that lands after
    this read is still invisible here; ``_due_predicate`` is what makes the
    DELETE itself decide again.
    """
    if not candidate_ids:
        return []
    rows = session.execute(
        select(
            AuthSession.id,
            AuthSession.created_at,
            AuthSession.expires_at,
            AuthSession.last_used_at,
            AuthSession.revoked_at,
        ).where(AuthSession.id.in_(candidate_ids))
    ).all()
    return [row.id for row in rows if _due_for_purge(row, now, grace, idle)]


def _due_predicate(
    now: datetime,
    grace: timedelta,
    idle: timedelta,
):
    """SQL form of ``_due_for_purge`` for the DELETE's own WHERE clause.

    PostgreSQL READ COMMITTED re-evaluates a DELETE predicate against a row
    version that another transaction committed while the DELETE waited for its
    lock. Keeping the "still due" test in the DELETE therefore closes the
    window between the re-read and the DELETE: a session refreshed in that
    window no longer matches and is never removed.

    Every applicable age is compared against ``now - grace``. A row is due only
    when at least one invalid condition holds and no applicable timestamp is
    newer than the grace cutoff.
    """
    grace_cutoff = now - grace
    idle_cutoff = now - idle
    legacy = or_(
        AuthSession.expires_at.is_(None),
        AuthSession.last_used_at.is_(None),
    )
    invalid = or_(
        AuthSession.revoked_at.is_not(None),
        legacy,
        AuthSession.expires_at <= now,
        AuthSession.last_used_at < idle_cutoff,
    )
    old_enough = and_(
        # Legacy rows (no lifetime columns) age from created_at.
        or_(
            and_(
                AuthSession.expires_at.is_not(None),
                AuthSession.last_used_at.is_not(None),
            ),
            AuthSession.created_at <= grace_cutoff,
        ),
        # Expired rows age from expires_at.
        or_(
            AuthSession.expires_at.is_(None),
            AuthSession.expires_at > now,
            AuthSession.expires_at <= grace_cutoff,
        ),
        # Idle rows age from last_used_at + idle.
        or_(
            AuthSession.last_used_at.is_(None),
            AuthSession.last_used_at >= idle_cutoff,
            AuthSession.last_used_at <= grace_cutoff - idle,
        ),
        # Revoked rows age from revoked_at.
        or_(
            AuthSession.revoked_at.is_(None),
            AuthSession.revoked_at <= grace_cutoff,
        ),
    )
    return and_(invalid, old_enough)


def maybe_purge_expired_sessions(*, now: datetime | None = None) -> int:
    """Run at most one sweep per 24 hours; the caller runs it at startup too."""
    global _last_sweep_at
    moment = utcnow() if now is None else now
    with _sweep_lock:
        if _last_sweep_at is not None and moment - _last_sweep_at < SWEEP_INTERVAL:
            return 0
        _last_sweep_at = moment
        return purge_expired_sessions(now=moment)


def reset_purge_throttle() -> None:
    """Clear the in-process throttle. Tests use it between controlled clocks."""
    global _last_sweep_at
    with _sweep_lock:
        _last_sweep_at = None


def _due_for_purge(
    row: object,
    now: datetime,
    grace: timedelta,
    idle: timedelta,
) -> bool:
    """True when the row is invalid and has been so for at least ``grace``."""
    invalid_since: list[datetime] = []
    expires_at = getattr(row, "expires_at")
    last_used_at = getattr(row, "last_used_at")
    revoked_at = getattr(row, "revoked_at")

    if expires_at is None or last_used_at is None:
        # A row from before the lifetime columns has no usable expiry data.
        invalid_since.append(getattr(row, "created_at"))
    else:
        if expires_at <= now:
            invalid_since.append(expires_at)
        idle_deadline = last_used_at + idle
        if idle_deadline < now:
            invalid_since.append(idle_deadline)
    if revoked_at is not None:
        invalid_since.append(revoked_at)

    if not invalid_since:
        return False
    return max(invalid_since) + grace <= now
