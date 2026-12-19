"""Self-service password change for local accounts.

Local admins and local users change their own password after proving the
current one. LDAP identities and service accounts are rejected. A successful
change keeps the caller's session, revokes every other session for the account
and appends a ``password_changed`` audit row without any secret material.
"""

from __future__ import annotations

import pytest
from sqlalchemy import func, select

from app.database import get_session_factory
from app.models.access import LocalUser
from app.models.auth_session import AuthSession
from app.models.local_admin import LocalAdmin
from app.services.auth import SessionDenial, authenticate_token
from app.services.ldap_auth import set_directory
from tests.rbac_helpers import create_local_user, login

ADMIN_USERNAME = "local-admin"
ADMIN_PASSWORD = "test-password"


class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


def _login(client, username: str, password: str, ip: str = "10.9.0.1"):
    return client.post(
        "/auth/login",
        json={"username": username, "password": password},
        headers={"X-Real-IP": ip},
    )


def _bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _admin_headers(client) -> dict[str, str]:
    response = client.post(
        "/auth/login",
        json={"username": ADMIN_USERNAME, "password": ADMIN_PASSWORD},
    )
    assert response.status_code == 200, response.text
    return _bearer(response.json()["token"])


def _change(client, headers: dict[str, str], current: str, new: str, ip: str = "10.9.0.1"):
    return client.post(
        "/auth/change-password",
        json={"current_password": current, "new_password": new},
        headers={**headers, "X-Real-IP": ip},
    )


def _active_sessions(username: str) -> int:
    with get_session_factory()() as session:
        return (
            session.scalar(
                select(func.count())
                .select_from(AuthSession)
                .where(
                    AuthSession.username == username,
                    AuthSession.revoked_at.is_(None),
                )
            )
            or 0
        )


def test_local_admin_changes_password_and_old_password_stops_working(client):
    current = _login(client, ADMIN_USERNAME, ADMIN_PASSWORD)
    assert current.status_code == 200, current.text
    current_token = current.json()["token"]
    me_before = client.get("/auth/me", headers=_bearer(current_token)).json()
    assert me_before["auth_source"] == "local"

    other = _login(client, ADMIN_USERNAME, ADMIN_PASSWORD)
    assert other.status_code == 200, other.text
    other_token = other.json()["token"]

    # The fixture's admin session plus ``other`` are both active before the
    # change, so both are revoked while ``current_token`` stays valid.
    assert _active_sessions(ADMIN_USERNAME) == 3
    changed = _change(
        client,
        _bearer(current_token),
        ADMIN_PASSWORD,
        "new-admin-password",
    )
    assert changed.status_code == 200, changed.text
    assert changed.json() == {"status": "ok", "revoked_other_sessions": 2}
    assert _active_sessions(ADMIN_USERNAME) == 1

    # The caller's session stays signed in; the other session is revoked.
    assert client.get("/auth/me", headers=_bearer(current_token)).status_code == 200
    revoked = client.get("/auth/me", headers=_bearer(other_token))
    assert revoked.status_code == 401
    assert revoked.json()["detail"] == SessionDenial.REVOKED.value

    # Old password no longer signs in; the new password does.
    old = _login(client, ADMIN_USERNAME, ADMIN_PASSWORD, ip="10.9.0.2")
    assert old.status_code == 401
    fresh = _login(client, ADMIN_USERNAME, "new-admin-password", ip="10.9.0.3")
    assert fresh.status_code == 200, fresh.text
    assert fresh.json()["auth_source"] == "local"

    with get_session_factory()() as session:
        admin = session.scalar(select(LocalAdmin).where(LocalAdmin.username == ADMIN_USERNAME))
        assert admin is not None


def test_local_user_changes_password_and_me_reports_local(client):
    create_local_user(client, "dev-user", "secret1", is_global_admin=False)
    first = _login(client, "dev-user", "secret1", ip="10.9.1.1")
    second = _login(client, "dev-user", "secret1", ip="10.9.1.2")
    assert first.status_code == 200 and second.status_code == 200
    token = first.json()["token"]

    me = client.get("/auth/me", headers=_bearer(token))
    assert me.status_code == 200, me.text
    assert me.json()["auth_source"] == "local"

    changed = _change(client, _bearer(token), "secret1", "new-secret-2", ip="10.9.1.3")
    assert changed.status_code == 200, changed.text
    assert changed.json() == {"status": "ok", "revoked_other_sessions": 1}

    assert client.get("/auth/me", headers=_bearer(token)).status_code == 200
    assert client.get("/auth/me", headers=_bearer(second.json()["token"])).status_code == 401

    assert _login(client, "dev-user", "secret1", ip="10.9.1.4").status_code == 401
    fresh = _login(client, "dev-user", "new-secret-2", ip="10.9.1.5")
    assert fresh.status_code == 200, fresh.text
    assert fresh.json()["auth_source"] == "local_user"
    with get_session_factory()() as session:
        row = session.scalar(select(LocalUser).where(LocalUser.username == "dev-user"))
        assert row is not None


def test_wrong_current_password_returns_400_and_locks_after_repeated_failures(client):
    create_local_user(client, "guess-target", "secret1")
    headers = login(client, "guess-target", "secret1")

    for index in range(5):
        wrong = _change(
            client,
            headers,
            "not-the-password",
            "brand-new-secret",
            ip=f"10.9.2.{index + 1}",
        )
        assert wrong.status_code == 400, wrong.text
        assert wrong.json()["detail"] == "Current password is incorrect."

    locked = _change(
        client, headers, "secret1", "brand-new-secret", ip="10.9.2.50"
    )
    assert locked.status_code == 429, locked.text
    assert locked.json()["detail"] == "too many failed login attempts"
    assert int(locked.headers["Retry-After"]) > 0

    # The account was never changed by the failed attempts.
    fresh_client_login = _login(client, "guess-target", "secret1", ip="10.9.2.51")
    assert fresh_client_login.status_code == 429
    with get_session_factory()() as session:
        token = headers["Authorization"].split(" ", 1)[1]
        actor = authenticate_token(session, token)
        assert actor.username == "guess-target"


def test_same_password_and_short_password_are_rejected(client):
    create_local_user(client, "policy-user", "secret1")
    headers = login(client, "policy-user", "secret1")

    same = _change(client, headers, "secret1", "secret1")
    assert same.status_code == 400
    assert same.json()["detail"] == "New password must be different from the current password."

    short = _change(client, headers, "secret1", "12345")
    assert short.status_code == 422

    long = _change(client, headers, "secret1", "x" * 257)
    assert long.status_code == 422

    extra = client.post(
        "/auth/change-password",
        json={
            "current_password": "secret1",
            "new_password": "another-secret",
            "username": "someone-else",
        },
        headers=headers,
    )
    assert extra.status_code == 422

    # The rejected requests left the original password working.
    assert _login(client, "policy-user", "secret1", ip="10.9.3.9").status_code == 200
    assert _change(client, headers, "secret1", "another-secret").status_code == 200


def test_successful_change_clears_failed_attempt_counter(client):
    create_local_user(client, "recover-user", "secret1")
    headers = login(client, "recover-user", "secret1")
    for index in range(4):
        assert _change(
            client, headers, "wrong", "brand-new-secret", ip=f"10.9.4.{index + 1}"
        ).status_code == 400
    changed = _change(client, headers, "secret1", "brand-new-secret", ip="10.9.4.10")
    assert changed.status_code == 200, changed.text
    allowed = _login(client, "recover-user", "brand-new-secret", ip="10.9.4.11")
    assert allowed.status_code == 200, allowed.text


def test_ldap_user_is_rejected_without_touching_directory_password(client):
    set_directory(FakeDirectory({"ldap-bob": ("ldap-secret", ["admins"])}))
    assert client.post(
        "/role-mappings", json={"ldap_group": "admins", "role": "admin"}
    ).status_code == 201
    assert client.post("/login-whitelist", json={"username": "ldap-bob"}).status_code == 201
    logged_in = _login(client, "ldap-bob", "ldap-secret")
    assert logged_in.status_code == 200, logged_in.text
    headers = _bearer(logged_in.json()["token"])
    me = client.get("/auth/me", headers=headers)
    assert me.status_code == 200
    assert me.json()["auth_source"] == "ldap"

    rejected = _change(client, headers, "ldap-secret", "new-ldap-secret")
    assert rejected.status_code == 403
    assert rejected.json()["detail"] == (
        "Password changes for LDAP accounts must be performed in your identity provider."
    )
    assert client.get("/auth/me", headers=headers).status_code == 200
    assert _login(client, "ldap-bob", "ldap-secret", ip="10.9.5.2").status_code == 200
    assert (
        client.get("/audits", params={"action": "password_changed"}).json()["total"] == 0
    )


def test_service_account_is_rejected(client):
    created = client.post("/service-accounts", json={"name": "pw-bot", "dag_ids": []})
    assert created.status_code == 201, created.text
    account = created.json()
    exchanged = client.post(
        "/auth/token",
        json={
            "client_id": account["client_id"],
            "client_secret": account["client_secret"],
        },
    )
    assert exchanged.status_code == 200, exchanged.text
    headers = _bearer(exchanged.json()["access_token"])

    rejected = _change(client, headers, "anything", "brand-new-secret")
    assert rejected.status_code == 403
    assert rejected.json()["detail"] == "Service accounts cannot change passwords here."


def test_change_password_requires_a_session(client):
    client.headers.pop("Authorization", None)
    response = client.post(
        "/auth/change-password",
        json={"current_password": "a", "new_password": "brand-new-secret"},
    )
    assert response.status_code == 401
    assert response.json()["detail"] == "not authenticated"


def test_change_password_writes_audit_without_secret_leakage(client):
    create_local_user(client, "audit-user", "secret1")
    headers = login(client, "audit-user", "secret1")
    current = "secret1"
    new = "very-private-new-secret"
    changed = _change(client, headers, current, new)
    assert changed.status_code == 200, changed.text

    listed = client.get("/audits", params={"action": "password_changed"})
    assert listed.status_code == 200, listed.text
    body = listed.json()
    assert body["total"] == 1
    row = body["items"][0]
    assert row["action"] == "password_changed"
    assert row["actor"] == "audit-user"
    assert row["resource_type"] == "user"
    assert row["resource_id"] == "audit-user"
    serialized = listed.text + changed.text
    assert current not in serialized
    assert new not in serialized
    assert "password_hash" not in serialized


@pytest.mark.parametrize("field", ["current_password", "new_password"])
def test_change_password_requires_both_fields(client, field):
    create_local_user(client, "missing-field", "secret1")
    headers = login(client, "missing-field", "secret1")
    payload = {"current_password": "secret1", "new_password": "brand-new-secret"}
    payload.pop(field)
    response = client.post("/auth/change-password", json=payload, headers=headers)
    assert response.status_code == 422
