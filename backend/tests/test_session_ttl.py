"""Session absolute and idle expiry, revocation, and the last-used throttle."""

from __future__ import annotations

from datetime import datetime, timedelta

from sqlalchemy import select

from app.config import get_settings
from app.database import get_session_factory
from app.models.auth_session import AuthSession
from app.services.auth import _token_hash
from app.services.lifecycle import utcnow


def _token(client) -> str:
    header = client.headers["Authorization"]
    assert header.startswith("Bearer ")
    return header.removeprefix("Bearer ")


def _row(token: str) -> AuthSession:
    with get_session_factory()() as session:
        row = session.scalar(
            select(AuthSession).where(AuthSession.token_hash == _token_hash(token))
        )
        assert row is not None
        session.expunge(row)
        return row


def _set_columns(token: str, **values) -> None:
    with get_session_factory()() as session:
        row = session.scalar(
            select(AuthSession).where(AuthSession.token_hash == _token_hash(token))
        )
        assert row is not None
        for name, value in values.items():
            setattr(row, name, value)
        session.commit()


def test_new_session_gets_absolute_expiry_and_last_used(client):
    token = _token(client)
    row = _row(token)
    assert row.expires_at is not None
    assert row.last_used_at is not None
    assert row.expires_at - row.created_at == timedelta(hours=12)
    assert row.last_used_at == row.created_at
    assert client.get("/auth/me").status_code == 200


def test_absolute_expiry_is_rejected(client):
    token = _token(client)
    _set_columns(
        token,
        expires_at=utcnow() - timedelta(seconds=1),
        last_used_at=utcnow(),
    )
    response = client.get("/auth/me")
    assert response.status_code == 401
    assert response.json()["detail"] == "session expired"
    assert token not in response.text


def test_idle_timeout_is_rejected(client):
    token = _token(client)
    _set_columns(
        token,
        expires_at=utcnow() + timedelta(hours=12),
        last_used_at=utcnow() - timedelta(minutes=61),
    )
    response = client.get("/auth/me")
    assert response.status_code == 401
    assert response.json()["detail"] == "session idle timeout"
    assert token not in response.text


def test_revoked_session_is_rejected(client):
    token = _token(client)
    _set_columns(token, revoked_at=utcnow())
    response = client.get("/auth/me")
    assert response.status_code == 401
    assert response.json()["detail"] == "session revoked"
    assert token not in response.text


def test_legacy_rows_without_lifetime_columns_are_rejected(client):
    token = _token(client)
    for values in (
        {"expires_at": None, "last_used_at": None},
        {"expires_at": None, "last_used_at": utcnow()},
        {"expires_at": utcnow() + timedelta(hours=1), "last_used_at": None},
    ):
        _set_columns(token, **values)
        response = client.get("/auth/me")
        assert response.status_code == 401
        assert response.json()["detail"] == "session expired"


def test_activity_updates_last_used_at_at_most_once_a_minute(client, monkeypatch):
    token = _token(client)
    base = datetime(2026, 1, 1, 12, 0, 0)
    _set_columns(
        token,
        expires_at=base + timedelta(hours=1),
        last_used_at=base - timedelta(minutes=5),
    )

    monkeypatch.setattr("app.services.auth.utcnow", lambda: base)
    assert client.get("/auth/me").status_code == 200
    assert _row(token).last_used_at == base

    # 30 seconds later: still inside the one-minute throttle window.
    monkeypatch.setattr("app.services.auth.utcnow", lambda: base + timedelta(seconds=30))
    assert client.get("/auth/me").status_code == 200
    assert _row(token).last_used_at == base

    # Beyond one minute: the accepted request records the new activity time.
    monkeypatch.setattr("app.services.auth.utcnow", lambda: base + timedelta(seconds=61))
    assert client.get("/auth/me").status_code == 200
    assert _row(token).last_used_at == base + timedelta(seconds=61)


def test_session_ttl_defaults():
    settings = get_settings()
    assert settings.session_absolute_ttl_hours == 12
    assert settings.session_idle_timeout_minutes == 60


_LEGACY_AUTH_SESSIONS_DDL = """
CREATE TABLE auth_sessions (
    id INTEGER NOT NULL PRIMARY KEY,
    token_hash VARCHAR(64) NOT NULL UNIQUE,
    username VARCHAR(255) NOT NULL,
    role VARCHAR(32) NOT NULL,
    auth_source VARCHAR(16) NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    revoked_at DATETIME
)
"""


def test_legacy_database_gains_lifetime_columns_without_data_loss(tmp_path, monkeypatch):
    from sqlalchemy import text

    from app.database import get_engine, init_db, reset_engine

    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'legacy.db'}")
    monkeypatch.setenv("LOG_DIR", str(tmp_path / "logs"))
    get_settings.cache_clear()
    reset_engine()
    try:
        with get_engine().begin() as connection:
            connection.execute(text(_LEGACY_AUTH_SESSIONS_DDL))
            connection.execute(
                text(
                    "INSERT INTO auth_sessions "
                    "(token_hash, username, role, auth_source) "
                    "VALUES ('legacy-hash', 'old-user', 'admin', 'local')"
                )
            )

        init_db()
        init_db()  # idempotent: a second start must not fail or lose data

        with get_engine().begin() as connection:
            columns = {
                row[1] for row in connection.execute(text("PRAGMA table_info(auth_sessions)"))
            }
            rows = connection.execute(
                text("SELECT username, expires_at, last_used_at FROM auth_sessions")
            ).all()
        assert {"expires_at", "last_used_at"} <= columns
        assert rows == [("old-user", None, None)]
    finally:
        reset_engine()
        get_settings.cache_clear()
