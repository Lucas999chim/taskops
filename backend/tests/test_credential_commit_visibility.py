"""A token must be visible to another connection before the response returns."""

from __future__ import annotations

from sqlalchemy import func, select
from starlette.requests import Request

from app.api.auth_routes import exchange_token, login
from app.database import get_session_factory
from app.models.auth_session import AuthSession
from app.schemas import LoginCreate, TokenExchange
from app.services.auth import actor_for_token


def _session_count() -> int:
    with get_session_factory()() as session:
        return session.scalar(select(func.count()).select_from(AuthSession)) or 0


def test_login_commits_before_returning(client):
    request = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/auth/login",
            "headers": [],
            "client": ("testclient", 0),
        }
    )
    with get_session_factory()() as session:
        payload = login(
            LoginCreate(username="local-admin", password="test-password"),
            request,
            session,
        )
        # The login session is still open while a second connection reads.
        with get_session_factory()() as other:
            assert actor_for_token(other, payload["token"]) is not None


def test_twenty_immediate_logins_are_authenticated(client):
    for attempt in range(20):
        response = client.post(
            "/auth/login",
            json={"username": "local-admin", "password": "test-password"},
        )
        assert response.status_code == 200, (attempt, response.text)
        token = response.json()["token"]
        me = client.get(
            "/auth/me",
            headers={"Authorization": f"Bearer {token}"},
        )
        assert me.status_code == 200, (attempt, me.text)


def test_failed_login_leaves_no_session_row(client):
    client.headers.pop("Authorization", None)
    before = _session_count()
    response = client.post(
        "/auth/login",
        json={"username": "local-admin", "password": "wrong-password"},
    )
    assert response.status_code == 401
    assert response.json()["detail"] == "invalid credentials"
    assert _session_count() == before


def test_service_token_is_visible_immediately(client):
    created = client.post(
        "/service-accounts",
        json={"name": "immediate-token", "dag_ids": []},
    )
    assert created.status_code == 201, created.text
    account = created.json()

    request = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/auth/token",
            "headers": [],
            "client": ("testclient", 0),
        }
    )
    with get_session_factory()() as session:
        payload = exchange_token(
            TokenExchange(
                client_id=account["client_id"],
                client_secret=account["client_secret"],
            ),
            request,
            session,
        )
        with get_session_factory()() as other:
            assert actor_for_token(other, payload["access_token"]) is not None
