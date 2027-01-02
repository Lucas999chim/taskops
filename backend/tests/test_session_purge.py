"""Session purge: grace period, batching, and the 24-hour throttle."""

from __future__ import annotations

import secrets
from datetime import datetime, timedelta

import pytest
from cryptography.fernet import Fernet
from sqlalchemy import select, update

from app.config import get_settings
from app.database import get_session_factory
from app.models.auth_session import AuthSession
from app.services.lifecycle import utcnow
from app.services.session_retention import (
    _due_for_purge,
    _select_still_due,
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
    from sqlalchemy import event

    from app.database import get_engine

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

    delete_batches = 0

    def count_delete(
        connection, cursor, statement, parameters, context, executemany
    ):
        nonlocal delete_batches
        if statement.lstrip().upper().startswith("DELETE FROM AUTH_SESSIONS"):
            delete_batches += 1

    engine = get_engine()
    event.listen(engine, "before_cursor_execute", count_delete)
    try:
        assert purge_expired_sessions(now=now) == 520
    finally:
        event.remove(engine, "before_cursor_execute", count_delete)

    assert delete_batches >= 2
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


def test_recheck_keeps_a_row_updated_after_selection(client):
    now = utcnow()
    session_id = _add_session(expires_at=now - timedelta(days=8), last_used_at=now)
    idle = timedelta(minutes=60)
    with get_session_factory()() as session:
        row = session.execute(
            select(
                AuthSession.id,
                AuthSession.created_at,
                AuthSession.expires_at,
                AuthSession.last_used_at,
                AuthSession.revoked_at,
            ).where(AuthSession.id == session_id)
        ).one()
        assert _due_for_purge(row, now, timedelta(days=7), idle)
        assert _due_for_purge(row, now, timedelta(0), idle)

        # The session is refreshed after the scan selected it, before the DELETE.
        session.execute(
            update(AuthSession)
            .where(AuthSession.id == session_id)
            .values(
                expires_at=now + timedelta(hours=12),
                last_used_at=now,
            )
        )
        session.commit()

        for grace in (timedelta(days=7), timedelta(0)):
            assert _select_still_due(session, [session_id], now, grace, idle) == []
    assert session_id in _ids()


def test_purge_keeps_a_row_that_turns_active_after_the_scan(client, monkeypatch):
    import app.services.session_retention as retention

    now = utcnow()
    session_id = _add_session(expires_at=now - timedelta(days=8), last_used_at=now)
    real_recheck = retention._select_still_due

    def becoming_active(session, ids, moment, grace, idle):
        # Simulate the request that refreshes the session between SELECT and
        # DELETE. It happens in the same transaction here so the recheck sees
        # the refreshed row.
        if ids:
            session.execute(
                update(AuthSession)
                .where(AuthSession.id.in_(ids))
                .values(
                    expires_at=now + timedelta(hours=12),
                    last_used_at=now,
                )
            )
        return real_recheck(session, ids, moment, grace, idle)

    monkeypatch.setattr(retention, "_select_still_due", becoming_active)
    assert purge_expired_sessions(now=now) == 0
    assert session_id in _ids()


@pytest.mark.parametrize("grace_days", [7, 0], ids=["default-grace", "zero-grace"])
def test_delete_keeps_a_row_refreshed_between_reread_and_delete(
    client, monkeypatch, grace_days
):
    """The DELETE's own predicate must re-decide after a concurrent refresh.

    The update is injected deterministically right before the DELETE executes.
    It commits from a second connection, which is the real PostgreSQL READ
    COMMITTED race; the DELETE predicate must re-decide and keep the row.
    """
    from sqlalchemy import event

    from app.database import get_engine, get_session_factory

    monkeypatch.setenv("SESSION_PURGE_GRACE_DAYS", str(grace_days))
    get_settings.cache_clear()
    now = utcnow()
    refreshed = _add_session(expires_at=now - timedelta(days=8), last_used_at=now)
    control = _add_session(expires_at=now - timedelta(days=8), last_used_at=now)

    fired: list[str] = []

    def refresh_before_delete(
        connection, cursor, statement, parameters, context, executemany
    ):
        if fired or not statement.lstrip().upper().startswith(
            "DELETE FROM AUTH_SESSIONS"
        ):
            return
        fired.append(connection.dialect.name)
        values = {
            "expires_at": now + timedelta(hours=12),
            "last_used_at": now,
        }
        with get_session_factory()() as other:
            other.execute(
                update(AuthSession)
                .where(AuthSession.id == refreshed)
                .values(**values)
            )
            other.commit()

    engine = get_engine()
    event.listen(engine, "before_cursor_execute", refresh_before_delete)
    try:
        assert purge_expired_sessions(now=now) == 1
    finally:
        event.remove(engine, "before_cursor_execute", refresh_before_delete)

    remaining = _ids()
    assert fired, "the race hook never saw the DELETE"
    assert refreshed in remaining
    assert control not in remaining


def test_api_startup_runs_one_sweep(tmp_path, monkeypatch, pg_schema_engine):
    from fastapi.testclient import TestClient

    from app.database import reset_engine

    monkeypatch.setenv("DATABASE_URL", pg_schema_engine.url.render_as_string(hide_password=False))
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


def _create_service_account(client, name: str) -> tuple[int, int]:
    created = client.post("/service-accounts", json={"name": name, "dag_ids": []})
    assert created.status_code == 201, created.text
    body = created.json()
    return body["id"], body["secrets"][0]["id"]


def test_purge_removes_only_expired_service_tokens_and_stale_login_failures(client):
    from app.models.login_failure import LoginFailure
    from app.models.service_account import ServiceToken
    from app.services.login_limits import login_failure_window

    now = utcnow()
    account_id, secret_id = _create_service_account(client, "retention-bot")
    window = login_failure_window()
    with get_session_factory()() as session:
        expired_token = ServiceToken(
            service_account_id=account_id,
            secret_id=secret_id,
            token_hash=secrets.token_hex(32),
            expires_at=now - timedelta(seconds=1),
            created_at=now - timedelta(hours=2),
        )
        active_token = ServiceToken(
            service_account_id=account_id,
            secret_id=secret_id,
            token_hash=secrets.token_hex(32),
            expires_at=now + timedelta(hours=1),
            created_at=now,
        )
        boundary_token = ServiceToken(
            service_account_id=account_id,
            secret_id=secret_id,
            token_hash=secrets.token_hex(32),
            expires_at=now,
            created_at=now - timedelta(hours=1),
        )
        stale_failure = LoginFailure(
            scope="username",
            key="stale-user",
            window_start=now - window - timedelta(seconds=1),
            count=5,
        )
        active_failure = LoginFailure(
            scope="ip",
            key="192.0.2.10",
            window_start=now - window + timedelta(seconds=1),
            count=5,
        )
        boundary_failure = LoginFailure(
            scope="username",
            key="boundary-user",
            window_start=now - window,
            count=3,
        )
        session.add_all(
            [
                expired_token,
                active_token,
                boundary_token,
                stale_failure,
                active_failure,
                boundary_failure,
            ]
        )
        session.commit()
        expired_id = expired_token.id
        active_id = active_token.id
        boundary_id = boundary_token.id

    reset_purge_throttle()
    try:
        deleted = maybe_purge_expired_sessions(now=now)
    finally:
        reset_purge_throttle()
    assert deleted == 2

    with get_session_factory()() as session:
        token_ids = set(session.scalars(select(ServiceToken.id)).all())
        assert expired_id not in token_ids
        assert active_id in token_ids
        assert boundary_id in token_ids
        failures = {
            (row.scope, row.key)
            for row in session.scalars(select(LoginFailure)).all()
        }
        assert ("username", "stale-user") not in failures
        assert ("ip", "192.0.2.10") in failures
        assert ("username", "boundary-user") in failures

    # A second sweep keeps the active rows and deletes nothing else.
    assert purge_expired_sessions(now=now) == 0
    with get_session_factory()() as session:
        assert set(session.scalars(select(ServiceToken.id)).all()) == {
            active_id,
            boundary_id,
        }


def test_login_failure_retention_uses_the_live_lockout_window(client, monkeypatch):
    from app.models.login_failure import LoginFailure

    monkeypatch.setenv("LOGIN_FAILURE_WINDOW_MINUTES", "5")
    get_settings.cache_clear()
    now = utcnow()
    with get_session_factory()() as session:
        session.add_all(
            [
                LoginFailure(
                    scope="username",
                    key="outside-five-minute-window",
                    window_start=now - timedelta(minutes=10),
                    count=5,
                ),
                LoginFailure(
                    scope="ip",
                    key="inside-five-minute-window",
                    window_start=now - timedelta(minutes=4),
                    count=5,
                ),
            ]
        )
        session.commit()

    try:
        assert purge_expired_sessions(now=now) == 1
        with get_session_factory()() as session:
            keys = set(session.scalars(select(LoginFailure.key)).all())
        assert keys == {"inside-five-minute-window"}
    finally:
        get_settings.cache_clear()


@pytest.mark.parametrize("count", [0, 500, 520])
def test_purge_batches_stale_login_failures_and_service_tokens(client, count):
    from app.models.login_failure import LoginFailure
    from app.models.service_account import ServiceToken
    from app.services.login_limits import login_failure_window

    now = utcnow()
    cutoff = now - login_failure_window()
    account_id, secret_id = _create_service_account(client, f"batch-bot-{count}")
    with get_session_factory()() as session:
        for index in range(count):
            session.add(
                LoginFailure(
                    scope="username",
                    key=f"stale-login-{index:04d}",
                    window_start=cutoff - timedelta(seconds=1),
                    count=5,
                )
            )
            session.add(
                ServiceToken(
                    service_account_id=account_id,
                    secret_id=secret_id,
                    token_hash=secrets.token_hex(32),
                    expires_at=now - timedelta(seconds=1),
                    created_at=now - timedelta(hours=2),
                )
            )
        session.add_all(
            [
                LoginFailure(
                    scope="username",
                    key="active-login",
                    window_start=cutoff + timedelta(seconds=1),
                    count=5,
                ),
                LoginFailure(
                    scope="ip",
                    key="boundary-login",
                    window_start=cutoff,
                    count=5,
                ),
                ServiceToken(
                    service_account_id=account_id,
                    secret_id=secret_id,
                    token_hash=secrets.token_hex(32),
                    expires_at=now + timedelta(hours=1),
                    created_at=now,
                ),
                ServiceToken(
                    service_account_id=account_id,
                    secret_id=secret_id,
                    token_hash=secrets.token_hex(32),
                    expires_at=now,
                    created_at=now - timedelta(hours=1),
                ),
            ]
        )
        session.commit()

    assert purge_expired_sessions(now=now) == count * 2
    with get_session_factory()() as session:
        keys = set(session.scalars(select(LoginFailure.key)).all())
        assert keys == {"active-login", "boundary-login"}
        tokens = session.scalars(select(ServiceToken)).all()
        assert len(tokens) == 2
        assert all(token.expires_at >= now for token in tokens)
    assert purge_expired_sessions(now=now) == 0


def test_login_failure_delete_keeps_row_refreshed_between_scan_and_delete(
    client,
):
    """The DELETE predicate re-checks window_start after a concurrent refresh."""
    from sqlalchemy import event

    from app.database import get_engine
    from app.models.login_failure import LoginFailure
    from app.services.login_limits import login_failure_window

    now = utcnow()
    cutoff = now - login_failure_window()
    with get_session_factory()() as session:
        session.add_all(
            [
                LoginFailure(
                    scope="username",
                    key="a-refreshed",
                    window_start=cutoff - timedelta(seconds=1),
                    count=5,
                ),
                LoginFailure(
                    scope="username",
                    key="b-control",
                    window_start=cutoff - timedelta(seconds=1),
                    count=5,
                ),
            ]
        )
        session.commit()

    fired: list[str] = []

    def refresh_before_delete(
        connection, cursor, statement, parameters, context, executemany
    ):
        if fired or not statement.lstrip().upper().startswith(
            "DELETE FROM LOGIN_FAILURES"
        ):
            return
        fired.append(connection.dialect.name)
        with get_session_factory()() as other:
            other.execute(
                update(LoginFailure)
                .where(LoginFailure.key == "a-refreshed")
                .values(window_start=now)
            )
            other.commit()

    engine = get_engine()
    event.listen(engine, "before_cursor_execute", refresh_before_delete)
    try:
        assert purge_expired_sessions(now=now) == 1
    finally:
        event.remove(engine, "before_cursor_execute", refresh_before_delete)

    assert fired, "the race hook never saw the DELETE"
    with get_session_factory()() as session:
        keys = set(session.scalars(select(LoginFailure.key)).all())
    assert keys == {"a-refreshed"}
