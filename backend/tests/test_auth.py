"""Login flows and identity provisioning for the strict allow-list model.

A local admin is the only built-in global admin. A local password user is an
ordinary identity unless flagged. An LDAP identity may sign in when it is on
the legacy whitelist or when a team/ACL pre-provisioned it before its first
login. Authorization itself is covered by ``test_rbac_access.py``.
"""

from __future__ import annotations

import logging

from sqlalchemy import delete, func, select

from app.config import get_settings
from app.database import get_session_factory
from app.models.local_admin import LocalAdmin
from app.services.auth import bootstrap_local_admin
from app.services.ldap_auth import set_directory
from tests.rbac_helpers import (
    add_team_member,
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    grant_task_acl,
    login,
    publish_task,
)


class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


def _login(client, username: str, password: str) -> dict:
    response = client.post("/auth/login", json={"username": username, "password": password})
    return response


def test_local_admin_login_and_logout(client):
    client.headers.pop("Authorization", None)
    wrong = _login(client, "local-admin", "nope")
    assert wrong.status_code == 401
    assert wrong.json()["detail"] == "invalid credentials"
    assert client.get("/dags").status_code == 401

    logged_in = _login(client, "local-admin", "test-password")
    assert logged_in.status_code == 200, logged_in.text
    body = logged_in.json()
    assert body["username"] == "local-admin"
    assert body["role"] == "admin"
    assert body["auth_source"] == "local"
    assert body["is_global_admin"] is True
    token = body["token"]
    client.headers["Authorization"] = f"Bearer {token}"
    me = client.get("/auth/me").json()
    assert me["role"] == "admin"
    assert me["is_global_admin"] is True
    assert "task.manage_access" in me["global_permissions"]
    assert client.get("/health").json() == {"status": "ok"}

    assert client.post("/auth/logout").status_code == 204
    assert client.get("/dags").status_code == 401
    assert client.get("/auth/me").status_code == 401


def test_bootstrap_does_not_create_a_second_local_admin(client):
    bootstrap_local_admin()
    with get_session_factory()() as session:
        assert session.scalar(select(func.count()).select_from(LocalAdmin)) == 1
    assert client.post("/local-admins", json={"username": "other", "password": "x"}).status_code == 404


def test_bootstrap_logs_a_clear_error_when_nobody_can_sign_in(client, monkeypatch, caplog):
    from app.models.access import LocalUser

    with get_session_factory()() as session:
        for model in (LocalAdmin, LocalUser):
            session.execute(delete(model))
        session.commit()
    monkeypatch.setenv("LOCAL_ADMIN_PASSWORD", "")
    monkeypatch.setenv("LDAP_URL", "")
    get_settings.cache_clear()
    with caplog.at_level(logging.ERROR, logger="task_orchestrator.auth"):
        bootstrap_local_admin()
    assert "Nobody can sign in" in caplog.text
    assert "LOCAL_ADMIN_PASSWORD" in caplog.text


def test_ldap_team_member_can_sign_in_before_whitelist_and_is_default_denied(client):
    set_directory(FakeDirectory({"bob": ("secret", ["strangers"])}))
    team_id = create_team(client, "Platform")
    add_team_member(client, team_id, "bob")
    folder_id = create_folder(client, "Platform tasks")
    grant_folder_acl(client, folder_id, str(team_id), "Runner", subject_type="team")
    visible_task = publish_task(client, "platform-run", folder_id=folder_id)
    hidden_task = publish_task(client, "finance-only")

    logged_in = _login(client, "bob", "secret")
    assert logged_in.status_code == 200, logged_in.text
    assert logged_in.json()["role"] == "user"
    assert logged_in.json()["is_global_admin"] is False
    headers = {"Authorization": f"Bearer {logged_in.json()['token']}"}

    listed = client.get("/dags", headers=headers)
    assert listed.status_code == 200, listed.text
    assert [row["id"] for row in listed.json()] == [visible_task]
    assert client.get(f"/dags/{hidden_task}", headers=headers).status_code == 403
    triggered = client.post(f"/dags/{visible_task}/trigger", headers=headers, json={})
    assert triggered.status_code == 201, triggered.text
    # Runner cannot cancel; there is no cancel permission in that role.
    assert client.post(
        f"/runs/{triggered.json()['id']}/cancel", headers=headers
    ).status_code == 403


def test_unprovisioned_ldap_user_is_denied_and_allowlisted_signs_in_without_mapping(client):
    set_directory(FakeDirectory({"bob": ("secret", ["strangers"])}))
    denied = _login(client, "bob", "secret")
    assert denied.status_code == 403
    assert denied.json()["detail"] == "ldap user is not whitelisted"

    assert client.post("/login-whitelist", json={"username": "bob"}).status_code == 201
    allowed = _login(client, "bob", "secret")
    assert allowed.status_code == 200, allowed.text
    assert allowed.json()["role"] == "user"
    assert allowed.json()["is_global_admin"] is False
    # Removed role-mappings endpoints return 404.
    assert client.get("/role-mappings").status_code == 404


def test_ldap_global_admin_toggle_applies_live(client):
    set_directory(FakeDirectory({"boss": ("secret", [])}))
    assert client.post("/login-whitelist", json={"username": "boss"}).status_code == 201
    boss = _login(client, "boss", "secret")
    assert boss.status_code == 200, boss.text
    assert boss.json()["role"] == "user"
    assert boss.json()["is_global_admin"] is False
    headers = {"Authorization": f"Bearer {boss.json()['token']}"}
    task = publish_task(client, "boss-task")
    assert client.get(f"/dags/{task}", headers=headers).status_code == 403

    # Promoting the LDAP identity takes effect on the next request.
    promoted = client.patch("/users/boss", json={"is_global_admin": True})
    assert promoted.status_code == 200, promoted.text
    assert promoted.json()["is_global_admin"] is True
    assert client.get(f"/dags/{task}", headers=headers).status_code == 200

    # Demoting takes effect live as well.
    demoted = client.patch("/users/boss", json={"is_global_admin": False})
    assert demoted.status_code == 200, demoted.text
    assert demoted.json()["is_global_admin"] is False
    assert client.get(f"/dags/{task}", headers=headers).status_code == 403


def test_existing_active_ldap_identity_signs_in_after_allowlist_removal(client):
    set_directory(FakeDirectory({"returning": ("secret", [])}))
    entry = client.post("/login-whitelist", json={"username": "returning"})
    assert entry.status_code == 201
    first = _login(client, "returning", "secret")
    assert first.status_code == 200, first.text

    assert client.delete(f"/login-whitelist/{entry.json()['id']}").status_code == 204
    second = _login(client, "returning", "secret")
    assert second.status_code == 200, second.text


def test_local_users_are_created_by_admin_and_default_denied(client):
    create_local_user(client, "dev1")
    created = client.get("/local-users").json()
    assert {row["username"] for row in created} >= {"dev1"}
    assert client.post(
        "/local-users",
        json={"username": "dev1", "password": "secret", "is_global_admin": False},
    ).status_code == 409

    task = publish_task(client, "owned-by-admin")
    headers = login(client, "dev1")
    me = client.get("/auth/me", headers=headers).json()
    assert me["username"] == "dev1"
    assert me["is_global_admin"] is False
    assert me["global_permissions"] == []
    assert client.get("/dags", headers=headers).json() == []
    assert client.get(f"/dags/{task}", headers=headers).status_code == 403
    assert client.get("/roles", headers=headers).status_code == 403
    assert client.get("/local-users", headers=headers).status_code == 403


def test_local_user_can_be_a_global_admin(client):
    create_local_user(client, "root2", is_global_admin=True)
    task = publish_task(client, "root2-task")
    headers = login(client, "root2")
    assert client.get(f"/dags/{task}", headers=headers).status_code == 200
    assert client.get("/teams", headers=headers).status_code == 200


def test_whitelist_match_is_exact_and_case_sensitive(client):
    set_directory(
        FakeDirectory(
            {
                "alice": ("secret", ["readers"]),
                "Alice": ("secret", ["readers"]),
            }
        )
    )
    created = client.post("/login-whitelist", json={"username": "Alice"})
    assert created.status_code == 201
    assert created.json()["username"] == "Alice"

    denied = _login(client, "alice", "secret")
    assert denied.status_code == 403
    assert denied.json()["detail"] == "ldap user is not whitelisted"

    allowed = _login(client, "Alice", "secret")
    assert allowed.status_code == 200, allowed.text

    distinct = client.post("/login-whitelist", json={"username": "alice"})
    assert distinct.status_code == 201
    duplicate = client.post("/login-whitelist", json={"username": "Alice"})
    assert duplicate.status_code == 409
    assert duplicate.json()["detail"] == "username already whitelisted"

    spaced = client.post("/login-whitelist", json={"username": " bob "})
    assert spaced.status_code == 201
    assert spaced.json()["username"] == " bob "


def test_admin_manages_whitelist_and_non_admin_cannot(client):
    set_directory(FakeDirectory({"view": ("secret", ["readers"])}))
    assert client.post("/login-whitelist", json={"username": "view"}).status_code == 201

    created = client.post("/login-whitelist", json={"username": "view2"})
    assert created.status_code == 201
    body = created.json()
    assert isinstance(body["id"], int)
    assert body["username"] == "view2"

    viewer = _login(client, "view", "secret")
    assert viewer.status_code == 200, viewer.text
    headers = {"Authorization": f"Bearer {viewer.json()['token']}"}
    assert client.get("/login-whitelist", headers=headers).status_code == 403
    assert client.post("/login-whitelist", headers=headers, json={"username": "x"}).status_code == 403


def test_whitelist_does_not_enable_directory_login_without_ldap_url(client):
    set_directory(None)
    assert client.post("/login-whitelist", json={"username": "nobody"}).status_code == 201
    denied = _login(client, "nobody", "secret")
    assert denied.status_code == 401
    assert denied.json()["detail"] == "invalid credentials"


def test_task_acl_grants_one_role_per_subject(client):
    task = publish_task(client, "acl-task")
    create_local_user(client, "reader")
    grant_task_acl(client, task, "reader", "Editor")

    headers = login(client, "reader")
    payload = client.get(f"/dags/{task}", headers=headers)
    assert payload.status_code == 200, payload.text
    assert "task.view" in payload.json()["permissions"]
    assert "task.trigger" in payload.json()["permissions"]
    assert client.post(f"/dags/{task}/trigger", headers=headers, json={}).status_code == 201

    # Granting the same subject again replaces its role instead of adding one.
    grant_task_acl(client, task, "reader", "Viewer")
    payload = client.get(f"/dags/{task}", headers=headers)
    assert payload.status_code == 200, payload.text
    assert "task.view" in payload.json()["permissions"]
    assert "task.trigger" not in payload.json()["permissions"]
    assert client.post(f"/dags/{task}/trigger", headers=headers, json={}).status_code == 403
