"""Soft edit lease on a Dag's Design draft.

Every lease rule lives in ``_decide``, a pure transition over Free, Held, and
Lapsed. Lapsed means ``expires_at <= now``. ``claim``, ``release``, and
``holding`` each run one ``BEGIN IMMEDIATE`` transaction that observes the row,
decides, and writes. ``holding`` yields that transaction's session to the
guarded write, so the lease cannot change between the check and the write.

- Claim on free, or on this key's own row (even lapsed), holds the lease.
  ``fresh`` is true only when this key was not already the recorded holder.
- Claim while another key is live changes nothing. There is no steal.
- Release by the holder frees the lease. Release by anyone else is a no-op.
- A keyed save needs this key's own row and renews it. Free, or another key's
  lapsed row, is ``DesignLeaseLost`` so the tab claims and reloads first.
- A keyless save needs no live holder and clears a lapsed row.
- Publish and archive renew this key's own row, or borrow a lease no one
  holds live without becoming the holder.
- Another key's live lease refuses every guarded write with ``DesignLocked``.

Debug, dry-run, and try-run do not call this module.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Never

from sqlalchemy.orm import Session

from app.database import immediate_transaction
from app.errors import DagNotFound, DesignLeaseLost, DesignLocked, GuardedAction, InvalidLeaseKey
from app.models.dag import Dag
from app.models.design_lock import DesignLock
from app.services.lifecycle import utcnow

LEASE_TTL_SECONDS = 45
HEARTBEAT_SECONDS = 10

_KEY_PATTERN = re.compile(r"[A-Za-z0-9_-]{16,128}")


@dataclass(frozen=True)
class LeaseKey:
    """A tab's lease key, parsed at the HTTP boundary. Only its hash is kept."""

    digest: str

    @classmethod
    def parse(cls, raw: str | None) -> LeaseKey | None:
        if raw is None:
            return None
        if not _KEY_PATTERN.fullmatch(raw):
            raise InvalidLeaseKey()
        return cls(hashlib.sha256(raw.encode()).hexdigest())


@dataclass(frozen=True)
class Holding:
    holder: str
    expires_at: datetime
    # A new tenure. The tab reloads the draft before it becomes editable.
    fresh: bool


@dataclass(frozen=True)
class Watching:
    holder: str
    expires_at: datetime


ClaimResult = Holding | Watching


@dataclass(frozen=True)
class _Free:
    pass


@dataclass(frozen=True)
class _Held:
    key: str
    holder: str
    expires_at: datetime


@dataclass(frozen=True)
class _Lapsed:
    key: str
    holder: str


_State = _Free | _Held | _Lapsed


@dataclass(frozen=True)
class _Claim:
    key: str
    username: str


@dataclass(frozen=True)
class _Release:
    key: str


@dataclass(frozen=True)
class _Guard:
    key: str | None
    username: str
    action: GuardedAction


_Intent = _Claim | _Release | _Guard


@dataclass(frozen=True)
class _Keep:
    pass


@dataclass(frozen=True)
class _Clear:
    pass


@dataclass(frozen=True)
class _Renew:
    key: str
    username: str
    fresh: bool


_Write = _Keep | _Clear | _Renew


@dataclass(frozen=True)
class _Granted:
    fresh: bool


@dataclass(frozen=True)
class _Blocked:
    holder: str
    expires_at: datetime


@dataclass(frozen=True)
class _Lost:
    pass


_Outcome = _Granted | _Blocked | _Lost


@dataclass(frozen=True)
class _Decision:
    write: _Write
    outcome: _Outcome


def claim(dag_id: int, key: LeaseKey, username: str) -> ClaimResult:
    """Acquire, renew, or watch. Holder heartbeat and spectator poll are this call."""
    with immediate_transaction() as tx:
        now = utcnow()
        row = _load(tx.session, dag_id)
        decision = _decide(_observe(row, now), _Claim(key.digest, username))
        _apply(tx.session, dag_id, row, decision.write, now)
        tx.commit()
    match decision.outcome:
        case _Granted(fresh=fresh):
            return Holding(holder=username, expires_at=_expiry(now), fresh=fresh)
        case _Blocked(holder=holder, expires_at=expires_at):
            return Watching(holder=holder, expires_at=expires_at)
        case _Lost():
            raise AssertionError("a claim is never lost")
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


def release(dag_id: int, key: LeaseKey) -> None:
    """Free the lease when this key holds it. Otherwise a no-op."""
    with immediate_transaction() as tx:
        now = utcnow()
        row = _load(tx.session, dag_id)
        decision = _decide(_observe(row, now), _Release(key.digest))
        _apply(tx.session, dag_id, row, decision.write, now)
        tx.commit()


@contextmanager
def holding(
    dag_id: int,
    key: LeaseKey | None,
    username: str,
    action: GuardedAction,
) -> Iterator[Session]:
    """Check the lease for ``action`` and yield the session for the guarded write.

    Raises ``DesignLocked`` or ``DesignLeaseLost`` before yielding. Commits on
    normal exit. An exception from the write rolls back the renew as well.
    """
    with immediate_transaction() as tx:
        now = utcnow()
        row = _load(tx.session, dag_id)
        digest = key.digest if key is not None else None
        decision = _decide(_observe(row, now), _Guard(digest, username, action))
        match decision.outcome:
            case _Granted():
                pass
            case _Blocked(holder=holder):
                raise DesignLocked(holder, action)
            case _Lost():
                raise DesignLeaseLost(action)
            case _ as unreachable:
                _never: Never = unreachable
                raise AssertionError(_never)
        _apply(tx.session, dag_id, row, decision.write, now)
        yield tx.session
        tx.commit()


def _decide(state: _State, intent: _Intent) -> _Decision:
    """The lease rules. One case per rule in the module docstring."""
    match intent:
        case _Claim(key=key, username=username):
            match state:
                case _Held(key=holder_key) | _Lapsed(key=holder_key) if holder_key == key:
                    return _Decision(_Renew(key, username, fresh=False), _Granted(fresh=False))
                case _Held(holder=holder, expires_at=expires_at):
                    return _Decision(_Keep(), _Blocked(holder, expires_at))
                case _Free() | _Lapsed():
                    return _Decision(_Renew(key, username, fresh=True), _Granted(fresh=True))
                case _ as unreachable:
                    _never: Never = unreachable
                    raise AssertionError(_never)
        case _Release(key=key):
            match state:
                case _Held(key=holder_key) | _Lapsed(key=holder_key) if holder_key == key:
                    return _Decision(_Clear(), _Granted(fresh=False))
                case _Free() | _Held() | _Lapsed():
                    return _Decision(_Keep(), _Granted(fresh=False))
                case _ as unreachable:
                    _never: Never = unreachable
                    raise AssertionError(_never)
        case _Guard(key=key, username=username, action=action):
            match state:
                case _Held(key=holder_key) | _Lapsed(key=holder_key) if holder_key == key:
                    return _Decision(_Renew(holder_key, username, fresh=False), _Granted(fresh=False))
                case _Held(holder=holder, expires_at=expires_at):
                    return _Decision(_Keep(), _Blocked(holder, expires_at))
                case _Free() | _Lapsed():
                    return _no_live_holder(key, action)
                case _ as unreachable:
                    _never: Never = unreachable
                    raise AssertionError(_never)
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


def _no_live_holder(key: str | None, action: GuardedAction) -> _Decision:
    match action:
        case "save" if key is not None:
            return _Decision(_Keep(), _Lost())
        case "save":
            # Clears a lapsed holder so it cannot resume onto a stale canvas.
            return _Decision(_Clear(), _Granted(fresh=False))
        case "publish" | "archive":
            return _Decision(_Keep(), _Granted(fresh=False))
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


def _observe(row: DesignLock | None, now: datetime) -> _State:
    if row is None or row.holder_key_hash is None or row.holder_username is None or row.expires_at is None:
        return _Free()
    if row.expires_at <= now:
        return _Lapsed(key=row.holder_key_hash, holder=row.holder_username)
    return _Held(key=row.holder_key_hash, holder=row.holder_username, expires_at=row.expires_at)


def _apply(
    session: Session,
    dag_id: int,
    row: DesignLock | None,
    write: _Write,
    now: datetime,
) -> None:
    match write:
        case _Keep():
            return
        case _Clear():
            if row is None:
                return
            row.holder_key_hash = None
            row.holder_username = None
            row.expires_at = None
            row.acquired_at = None
        case _Renew(key=key, username=username, fresh=fresh):
            if row is None:
                row = DesignLock(dag_id=dag_id)
                session.add(row)
            if fresh or row.acquired_at is None:
                row.acquired_at = now
            row.holder_key_hash = key
            row.holder_username = username
            row.expires_at = _expiry(now)
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)
    session.flush()


def _load(session: Session, dag_id: int) -> DesignLock | None:
    if session.get(Dag, dag_id) is None:
        raise DagNotFound(dag_id)
    return session.get(DesignLock, dag_id)


def _expiry(now: datetime) -> datetime:
    return now + timedelta(seconds=LEASE_TTL_SECONDS)
