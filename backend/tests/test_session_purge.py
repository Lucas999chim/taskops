"""Session purge: grace period, batching, and the 24-hour throttle."""

from __future__ import annotations

import secrets
from datetime import datetime, timedelta

from cryptography.fernet import Fernet
from sqlalchemy import select

from app.config import get_settings
from app.database import get_session_factory
from app.models.auth_session import AuthSession
from app.services.lifecycle import utcnow
from app.services.session_retention import (
    maybe_purge_expired_sessions,
    purge_expired_sessions,
    reset_purge_throttle,
)


def _add_session(**values) -> int:
    now = utcnow()
    data = {
        "token_hash": secrets.token_hex(32),
        "username": "purge-user",
        "role": "viewer",
        "auth_source": "local",
        "created_at": now,
        "expires_at": now + timedelta(hours=12),
        "last_used_at": now,
        "revoked_at": None,
    }
    data.update(values)
    with get_session_factory()() as session:
        row = AuthSession(**data)
        session.add(row)
        session.commit()
        session.refresh(row)
        return row.id


def _ids() -> set[int]:
    with get_session_factory()() as session:
        return set(session.scalars(select(AuthSession.id)).all())


def test_purge_deletes_only_invalid_rows_past_the_grace_period(client):
    now = utcnow()
    due = [
        # Absolute expiry 8 days ago.
        _add_session(expires_at=now - timedelta(days=8), last_used_at=now),
        # Revoked 8 days ago, expiry still ahead.
        _add_session(
            expires_at=now + timedelta(hours=12),
            last_used_at=now,
            revoked_at=now - timedelta(days=8),
        ),
        # Legacy row with no lifetime data, created 8 days ago.
        _add_session(
            created_at=now - timedelta(days=8),
            expires_at=None,
            last_used_at=None,
        ),
        # Idle since 8 days ago, absolute expiry still ahead.
        _add_session(
            expires_at=now + timedelta(hours=12),
            last_used_at=now - timedelta(days=8),
        ),
    ]
    kept = [
        # Expired 1 day ago, still inside the 7-day grace period.
        _add_session(expires_at=now - timedelta(days=1), last_used_at=now),
        # Revoked 1 day ago.
        _add_session(
            expires_at=now + timedelta(hours=12),
            last_used_at=now,
            revoked_at=now - timedelta(days=1),
        ),
        # Legacy row created 1 day ago.
        _add_session(
            created_at=now - timedelta(days=1),
            expires_at=None,
            last_used_at=None,
        ),
        # Idle for 1 day, still inside the grace period.
        _add_session(
            expires_at=now + timedelta(hours=12),
            last_used_at=now - timedelta(days=1),
        ),
        # Fully valid session.
        _add_session(),
    ]

    deleted = purge_expired_sessions(now=now)

    remaining = _ids()
    assert deleted == 4
    assert all(row_id not in remaining for row_id in due)
    assert all(row_id in remaining for row_id in kept)


def test_second_purge_is_a_no_op(client):
    now = utcnow()
    _add_session(expires_at=now - timedelta(days=8), last_used_at=now)
    assert purge_expired_sessions(now=now) == 1
    assert purge_expired_sessions(now=now) == 0


def test_purge_deletes_more_than_one_batch(client):
    now = utcnow()
    with get_session_factory()() as session:
        for _ in range(520):
            session.add(
                AuthSession(
                    token_hash=secrets.token_hex(32),
                    username="batch-user",
                    role="viewer",
                    auth_source="local",
                    created_at=now - timedelta(days=10),
                    expires_at=now - timedelta(days=9),
                    last_used_at=now - timedelta(days=9),
                    revoked_at=None,
                )
            )
        session.commit()

    assert purge_expired_sessions(now=now) == 520
    assert purge_expired_sessions(now=now) == 0


def test_grace_zero_deletes_as_soon_as_the_session_is_invalid(client, monkeypatch):
    monkeypatch.setenv("SESSION_PURGE_GRACE_DAYS", "0")
    get_settings.cache_clear()
    now = utcnow()
    just_expired = _add_session(expires_at=now - timedelta(seconds=1), last_used_at=now)
    valid = _add_session()

    assert purge_expired_sessions(now=now) == 1
    remaining = _ids()
    assert just_expired not in remaining
    assert valid in remaining


def test_sweep_runs_at_most_once_per_24_hours(client, monkeypatch):
    import app.services.session_retention as retention

    calls: list[datetime | None] = []

    def fake_purge(*, now=None):
        calls.append(now)
        return 0

    monkeypatch.setattr(retention, "purge_expired_sessions", fake_purge)
    reset_purge_throttle()
    start = datetime(2026, 1, 1, 12, 0, 0)

    assert maybe_purge_expired_sessions(now=start) == 0
    assert maybe_purge_expired_sessions(now=start + timedelta(hours=23)) == 0
    assert len(calls) == 1

    assert maybe_purge_expired_sessions(now=start + timedelta(hours=25)) == 0
    assert len(calls) == 2
    reset_purge_throttle()


def test_api_startup_runs_one_sweep(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from app.database import reset_engine

    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'startup.db'}")
    monkeypatch.setenv("LOG_DIR", str(tmp_path / "logs"))
    monkeypatch.setenv("CREDENTIAL_KEY", Fernet.generate_key().decode())
    monkeypatch.setenv("LOCAL_ADMIN_USERNAME", "local-admin")
    monkeypatch.setenv("LOCAL_ADMIN_PASSWORD", "test-password")
    monkeypatch.setenv("SECRET_KEY", "test-secret")
    monkeypatch.setenv("LDAP_URL", "")
    get_settings.cache_clear()
    reset_engine()

    import app.main as main_module
    from app.services.secrets import _key_material

    _key_material.cache_clear()
    calls: list[int] = []
    monkeypatch.setattr(
        main_module,
        "maybe_purge_expired_sessions",
        lambda: calls.append(1) or 0,
    )
    try:
        with TestClient(main_module.app):
            pass
        assert calls == [1]
    finally:
        reset_engine()
        get_settings.cache_clear()
        _key_material.cache_clear()
