"""Every order of the Design lease transition, on the real function.

Two tab keys. Time passing turns a live hold into a lapsed one. The checks are
the product rules: nobody takes a live lease from someone else, a publish on a
free lease does not become the holder, and a keyed save while free is refused.
"""

from datetime import datetime, timedelta

import pytest

from app.services.design_lock import (
    _Blocked,
    _Claim,
    _Clear,
    _Decision,
    _Free,
    _Granted,
    _Guard,
    _Held,
    _Keep,
    _Lapsed,
    _Lost,
    _Release,
    _Renew,
    _decide,
)

_NOW = datetime(2026, 11, 10, 12, 0, 0)
_KEYS = ("a", "b")
_USERS = {"a": "alice", "b": "bob"}


def _held(key: str) -> _Held:
    return _Held(key=key, holder=_USERS[key], expires_at=_NOW + timedelta(seconds=45))


def _lapsed(key: str) -> _Lapsed:
    return _Lapsed(key=key, holder=_USERS[key])


def _states() -> list[object]:
    return [_Free(), _held("a"), _held("b"), _lapsed("a"), _lapsed("b")]


def _intents() -> list[object]:
    intents: list[object] = []
    for key in _KEYS:
        intents.append(_Claim(key=key, username=_USERS[key]))
        intents.append(_Release(key=key))
        for action in ("save", "publish", "archive"):
            intents.append(_Guard(key=key, username=_USERS[key], action=action))
    for action in ("save", "publish", "archive"):
        intents.append(_Guard(key=None, username="script", action=action))
    return intents


def _holder(state: object) -> str | None:
    match state:
        case _Held(key=key) | _Lapsed(key=key):
            return key
        case _Free():
            return None
        case _:
            raise AssertionError(state)


def _apply(state: object, decision: _Decision) -> object:
    match decision.write:
        case _Keep():
            return state
        case _Clear():
            return _Free()
        case _Renew(key=key, username=username):
            return _Held(key=key, holder=username, expires_at=_NOW + timedelta(seconds=45))
        case _:
            raise AssertionError(decision.write)


def _expire(state: object) -> object:
    match state:
        case _Held(key=key, holder=holder):
            return _Lapsed(key=key, holder=holder)
        case _:
            return state


def test_every_lease_step_obeys_the_product_rules():
    seen = 0
    for state in _states():
        for intent in _intents():
            seen += 1
            decision = _decide(state, intent)
            after = _apply(state, decision)
            _assert_step(state, intent, decision, after)
        expired = _expire(state)
        if not isinstance(state, _Held):
            assert expired == state
        else:
            assert isinstance(expired, _Lapsed)
            assert _holder(expired) == _holder(state)
    assert seen == len(_states()) * len(_intents())


def _assert_step(before: object, intent: object, decision: _Decision, after: object) -> None:
    before_key = _holder(before)
    after_key = _holder(after)
    if isinstance(before, _Held) and after_key not in (before_key, None):
        pytest.fail(f"live lease moved from {before_key} to {after_key} on {intent}")
    match intent:
        case _Claim(key=key) if isinstance(before, _Held) and before.key != key:
            assert isinstance(decision.outcome, _Blocked)
            assert isinstance(decision.write, _Keep)
            assert after == before
        case _Guard(key=None, action=action) if action in ("publish", "archive") and not isinstance(before, _Held):
            assert isinstance(decision.outcome, _Granted)
            assert isinstance(decision.write, _Keep)
            assert after_key == before_key
        case _Guard(key=key, action=action) if (
            action in ("publish", "archive") and not isinstance(before, _Held) and before_key != key
        ):
            assert isinstance(decision.outcome, _Granted)
            assert isinstance(decision.write, _Keep)
            assert after_key == before_key
        case _Guard(key=key, action="save") if key is not None and not isinstance(before, _Held) and before_key != key:
            assert isinstance(decision.outcome, _Lost)
            assert isinstance(decision.write, _Keep)
        case _Guard(action="save", key=None) if isinstance(before, _Held):
            assert isinstance(decision.outcome, _Blocked)
        case _:
            return
