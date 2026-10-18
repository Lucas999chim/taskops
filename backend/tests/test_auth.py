"""Login, logout, and the locked role matrix."""

from __future__ import annotations

from sqlalchemy import func, select

from app.database import get_session_factory
from app.models.local_admin import LocalAdmin
from app.services.auth import bootstrap_local_admin
from app.services.ldap_auth import set_directory
from app.services.rbac import choose_role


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


def test_choose_role_denies_unmapped_groups():
    assert choose_role(["strangers"], {"ops": "operator"}) is None
    assert choose_role([], {"ops": "operator"}) is None
    assert choose_role(["ops", "admins"], {"ops": "operator", "admins": "admin"}) == "admin"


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
    token = body["token"]
    client.headers["Authorization"] = f"Bearer {token}"
    assert client.get("/auth/me").json()["role"] == "admin"
    assert client.get("/health").json() == {"status": "ok"}

    assert client.post("/auth/logout").status_code == 204
    assert client.get("/dags").status_code == 401
    assert client.get("/auth/me").status_code == 401


def test_bootstrap_does_not_create_a_second_local_admin(client):
    bootstrap_local_admin()
    with get_session_factory()() as session:
        assert session.scalar(select(func.count()).select_from(LocalAdmin)) == 1
    assert client.post("/local-admins", json={"username": "other", "password": "x"}).status_code == 404


def test_viewer_cannot_trigger_and_unmapped_ldap_is_denied(client):
    created = client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"})
    assert created.status_code == 201, created.text
    assert client.get("/role-mappings").json()[0]["role"] == "viewer"

    dag = client.post("/dags", json={"name": "published"})
    assert dag.status_code == 201, dag.text
    dag_id = dag.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [{"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "true"}}],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text

    set_directory(FakeDirectory({"view": ("secret", ["readers"]), "bob": ("secret", ["strangers"])}))
    for username in ("view", "bob"):
        assert client.post("/login-whitelist", json={"username": username}).status_code == 201
    unmapped = _login(client, "bob", "secret")
    assert unmapped.status_code == 403
    assert unmapped.json()["detail"] == "ldap group is not mapped"
    assert "token" not in unmapped.json()

    viewer = _login(client, "view", "secret")
    assert viewer.status_code == 200, viewer.text
    assert viewer.json()["role"] == "viewer"
    denied = client.post(
        f"/dags/{dag_id}/trigger",
        json={},
        headers={"Authorization": f"Bearer {viewer.json()['token']}"},
    )
    assert denied.status_code == 403
    viewer_headers = {"Authorization": f"Bearer {viewer.json()['token']}"}
    assert client.post("/role-mappings", json={"ldap_group": "x", "role": "admin"}, headers=viewer_headers).status_code == 403
    assert client.get("/hosts", headers=viewer_headers).status_code == 403


def test_admin_mapping_and_developer_cannot_cancel_another_run(client):
    set_directory(
        FakeDirectory(
            {
                "dev": ("secret", ["builders"]),
                "ops": ("secret", ["runners"]),
            }
        )
    )
    assert client.post("/role-mappings", json={"ldap_group": "builders", "role": "developer"}).status_code == 201
    assert client.post("/role-mappings", json={"ldap_group": "runners", "role": "operator"}).status_code == 201
    for username in ("dev", "ops"):
        assert client.post("/login-whitelist", json={"username": username}).status_code == 201

    dag = client.post("/dags", json={"name": "owned", "concurrency": 2})
    dag_id = dag.json()["id"]
    client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [{"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "true"}}],
                "edges": [],
            }
        },
    )
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    assert triggered.json()["triggered_by"] == "local-admin"

    developer = _login(client, "dev", "secret")
    assert developer.status_code == 200, developer.text
    dev_headers = {"Authorization": f"Bearer {developer.json()['token']}"}
    assert client.post(f"/runs/{run_id}/cancel", headers=dev_headers).status_code == 403
    assert client.get(f"/runs/{run_id}", headers=dev_headers).status_code == 403

    operator = _login(client, "ops", "secret")
    ops_headers = {"Authorization": f"Bearer {operator.json()['token']}"}
    own = client.post(f"/dags/{dag_id}/trigger", headers=ops_headers, json={})
    assert own.status_code == 201, own.text
    assert own.json()["triggered_by"] == "ops"
    assert client.post(f"/runs/{own.json()['id']}/cancel", headers=ops_headers).status_code == 200


def test_empty_whitelist_blocks_ldap_users_but_not_local_admin(client):
    set_directory(FakeDirectory({"view": ("secret", ["readers"])}))
    assert client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"}).status_code == 201
    assert client.get("/login-whitelist").json() == []

    denied = _login(client, "view", "secret")
    assert denied.status_code == 403
    assert denied.json()["detail"] == "ldap user is not whitelisted"
    assert "token" not in denied.json()

    logged_in = _login(client, "local-admin", "test-password")
    assert logged_in.status_code == 200, logged_in.text
    assert logged_in.json()["auth_source"] == "local"


def test_whitelist_runs_after_bind_and_before_role_mapping(client):
    set_directory(FakeDirectory({"view": ("secret", ["readers"]), "bob": ("secret", ["strangers"])}))
    assert client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"}).status_code == 201

    wrong = _login(client, "view", "nope")
    assert wrong.status_code == 401
    assert wrong.json()["detail"] == "invalid credentials"

    unknown = _login(client, "nobody", "secret")
    assert unknown.status_code == 401
    assert unknown.json()["detail"] == "invalid credentials"

    unlisted_unmapped = _login(client, "bob", "secret")
    assert unlisted_unmapped.status_code == 403
    assert unlisted_unmapped.json()["detail"] == "ldap user is not whitelisted"

    for username in ("view", "bob"):
        assert client.post("/login-whitelist", json={"username": username}).status_code == 201

    viewer = _login(client, "view", "secret")
    assert viewer.status_code == 200, viewer.text
    assert viewer.json()["role"] == "viewer"
    assert viewer.json()["auth_source"] == "ldap"

    unmapped = _login(client, "bob", "secret")
    assert unmapped.status_code == 403
    assert unmapped.json()["detail"] == "ldap group is not mapped"


def test_whitelist_match_is_exact_and_case_sensitive(client):
    set_directory(
        FakeDirectory(
            {
                "alice": ("secret", ["readers"]),
                "Alice": ("secret", ["readers"]),
            }
        )
    )
    assert client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"}).status_code == 201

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
    assert client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"}).status_code == 201

    created = client.post("/login-whitelist", json={"username": "view"})
    assert created.status_code == 201
    body = created.json()
    assert isinstance(body["id"], int)
    assert body["username"] == "view"
    assert client.get("/login-whitelist").json() == [body]

    viewer = _login(client, "view", "secret")
    assert viewer.status_code == 200, viewer.text
    headers = {"Authorization": f"Bearer {viewer.json()['token']}"}
    assert client.get("/login-whitelist", headers=headers).status_code == 403
    assert client.post("/login-whitelist", json={"username": "other"}, headers=headers).status_code == 403
    assert client.delete(f"/login-whitelist/{body['id']}", headers=headers).status_code == 403

    assert client.delete(f"/login-whitelist/{body['id']}").status_code == 204
    missing = client.delete(f"/login-whitelist/{body['id']}")
    assert missing.status_code == 404
    assert missing.json()["detail"] == "whitelist entry not found"

    again = _login(client, "view", "secret")
    assert again.status_code == 403
    assert again.json()["detail"] == "ldap user is not whitelisted"


def test_whitelist_does_not_enable_directory_login_without_ldap_url(client):
    assert client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"}).status_code == 201
    assert client.post("/login-whitelist", json={"username": "view"}).status_code == 201
    denied = _login(client, "view", "secret")
    assert denied.status_code == 401
    assert denied.json()["detail"] == "invalid credentials"
