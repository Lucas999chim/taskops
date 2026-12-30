"""Admin Users/LDAP merge, name conflicts, and API client role authorization."""

from __future__ import annotations

from sqlalchemy import select

from app.database import get_session_factory
from app.models.access import RbacRole
from app.models.attempt import Attempt
from app.services.access import SYSTEM_ROLES, ensure_system_roles
from app.services.job_claim import claim_queued_run
from app.services.ldap_auth import set_directory
from app.services.run_files import run_directory
from app.services.run_logs import attempt_log_file
from app.services.xcom_store import store_attempt_xcom
from tests.rbac_helpers import login, publish_task


class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


def _bash_definition(command: str = "true") -> dict:
    return {
        "nodes": [
            {
                "id": "write",
                "display_name": "write",
                "operator": "bash",
                "config": {"command": command},
            }
        ],
        "edges": [],
    }


def _service_headers(
    client, name: str, dag_ids: list[int], *, role_id: int | None = None
) -> tuple[dict, dict[str, str]]:
    body: dict = {"name": name, "dag_ids": dag_ids}
    if role_id is not None:
        body["role_id"] = role_id
    created = client.post("/service-accounts", json=body)
    assert created.status_code == 201, created.text
    account = created.json()
    token = client.post(
        "/auth/token",
        json={
            "client_id": account["client_id"],
            "client_secret": account["client_secret"],
        },
    )
    assert token.status_code == 200, token.text
    return account, {"Authorization": f"Bearer {token.json()['access_token']}"}


def _seed_failed_run(client, dag_id: int, headers: dict[str, str]) -> tuple[int, int]:
    versions = client.get(f"/dags/{dag_id}/versions", headers=headers)
    assert versions.status_code == 200, versions.text
    version_id = versions.json()[0]["id"]
    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": version_id},
    )
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    assert claim_queued_run(run_id) is not None
    completed = client.post(f"/runs/{run_id}/complete", json={"status": "failed"})
    assert completed.status_code == 200, completed.text

    session = get_session_factory()()
    try:
        attempt = session.scalar(
            select(Attempt).where(Attempt.run_id == run_id).order_by(Attempt.id.asc())
        )
        assert attempt is not None
        attempt_id = attempt.id
        node_id = attempt.node_id or "write"
    finally:
        session.close()

    store_attempt_xcom(
        run_id=run_id,
        node_id=node_id,
        attempt_id=attempt_id,
        values={"secret_key": "service_role_xcom"},
        typed={"secret_key": "service_role_xcom"},
    )
    log_path = attempt_log_file(dag_id, run_id, attempt_id)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_text(
        "[2026-12-30T00:00:00.000Z] INFO [USER] - SERVICE_VISIBLE_LINE\n"
        "[2026-12-30T00:00:01.000Z] ERROR - SERVICE_TECH_TRACEBACK\n",
        encoding="utf-8",
    )
    directory = run_directory(dag_id, run_id)
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "report.csv").write_text("col1,col2\n1,2\n", encoding="utf-8")
    return run_id, attempt_id


def test_pending_ldap_allowlist_appears_in_users_dedupes_and_removes(client) -> None:
    set_directory(FakeDirectory({"ldap-pending": ("secret", [])}))
    created = client.post("/login-whitelist", json={"username": "ldap-pending"})
    assert created.status_code == 201, created.text
    entry_id = created.json()["id"]

    rows = client.get("/users").json()
    pending = [row for row in rows if row["username"] == "ldap-pending"]
    assert len(pending) == 1
    assert pending[0]["auth_source"] == "ldap"
    assert pending[0]["first_login_at"] is None
    assert pending[0]["pending_allowlist"] is True
    assert pending[0]["whitelist_entry_id"] == entry_id

    duplicate = client.post("/login-whitelist", json={"username": "ldap-pending"})
    assert duplicate.status_code == 409

    logged_in = login(client, "ldap-pending", "secret")
    assert "Authorization" in logged_in
    after_login = [row for row in client.get("/users").json() if row["username"] == "ldap-pending"]
    assert len(after_login) == 1
    assert after_login[0]["pending_allowlist"] is False
    assert after_login[0]["first_login_at"] is not None
    assert after_login[0]["whitelist_entry_id"] == entry_id

    removed = client.delete(f"/login-whitelist/{entry_id}")
    assert removed.status_code == 204
    after_remove = [row for row in client.get("/users").json() if row["username"] == "ldap-pending"]
    assert len(after_remove) == 1
    assert after_remove[0]["whitelist_entry_id"] is None

    pending_only = client.post("/login-whitelist", json={"username": "ldap-pending-two"})
    assert pending_only.status_code == 201
    second_id = pending_only.json()["id"]
    assert client.delete(f"/login-whitelist/{second_id}").status_code == 204
    assert all(
        row["username"] != "ldap-pending-two" for row in client.get("/users").json()
    )


def test_local_and_ldap_allowlist_name_conflicts_return_conflict(client) -> None:
    set_directory(FakeDirectory({"ldap-taken": ("secret", [])}))
    assert client.post("/login-whitelist", json={"username": "ldap-taken"}).status_code == 201
    local_against_allowlist = client.post(
        "/local-users",
        json={"username": "ldap-taken", "password": "secret123"},
    )
    assert local_against_allowlist.status_code == 409
    assert "LDAP" in local_against_allowlist.json()["detail"]

    logged_in = login(client, "ldap-taken", "secret")
    assert "Authorization" in logged_in
    local_against_ldap = client.post(
        "/local-users",
        json={"username": "ldap-taken", "password": "secret123"},
    )
    assert local_against_ldap.status_code == 409
    assert "LDAP" in local_against_ldap.json()["detail"]

    local_created = client.post(
        "/local-users",
        json={"username": "local-taken", "password": "secret123"},
    )
    assert local_created.status_code == 201, local_created.text
    whitelist_against_local = client.post(
        "/login-whitelist", json={"username": "local-taken"}
    )
    assert whitelist_against_local.status_code == 409
    assert "local" in whitelist_against_local.json()["detail"]

    whitelist_against_builtin = client.post(
        "/login-whitelist", json={"username": "local-admin"}
    )
    assert whitelist_against_builtin.status_code == 409
    assert "local" in whitelist_against_builtin.json()["detail"]


def test_system_roles_are_the_four_human_roles_and_edits_persist(client) -> None:
    roles = client.get("/roles").json()
    by_name = {row["name"]: row for row in roles}
    assert set(SYSTEM_ROLES) == {"Viewer", "Runner", "Operator", "Editor"}
    assert "Service Account" not in by_name
    assert sorted(row["name"] for row in roles if row["is_system"]) == sorted(SYSTEM_ROLES)
    assert all(row["is_customized"] is False for row in roles if row["is_system"])

    runner = by_name["Runner"]
    assert runner["is_system"] is True
    assert runner["permissions"] == sorted(SYSTEM_ROLES["Runner"])
    assert runner["default_permissions"] == runner["permissions"]

    assert client.patch(f"/roles/{runner['id']}", json={"name": "Service"}).status_code == 409
    assert client.delete(f"/roles/{runner['id']}").status_code == 409

    runner_custom = sorted(set(SYSTEM_ROLES["Runner"]) | {"task.view_xcom"})
    patched = client.patch(
        f"/roles/{runner['id']}", json={"permissions": runner_custom}
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["is_customized"] is True

    # Simulate a restart / repeated bootstrap: customizations are never overwritten
    # and the removed Service Account system role is not recreated.
    with get_session_factory()() as session:
        ensure_system_roles(session)
        session.commit()
        role = session.scalar(select(RbacRole).where(RbacRole.name == "Runner"))
        assert role is not None and sorted(role.permissions) == runner_custom
        assert session.scalar(
            select(RbacRole).where(RbacRole.name == "Service Account")
        ) is None

    listed = {row["name"]: row for row in client.get("/roles").json()}
    assert listed["Runner"]["permissions"] == runner_custom
    assert "Service Account" not in listed

    reset = client.post(f"/roles/{runner['id']}/reset")
    assert reset.status_code == 200, reset.text
    assert reset.json()["permissions"] == sorted(SYSTEM_ROLES["Runner"])
    assert reset.json()["is_customized"] is False
    audits = client.get("/audits", params={"action": "role_reset"}).json()["items"]
    assert any(
        row["resource_id"] == str(runner["id"])
        and row["detail"]["name"] == "Runner"
        and "task.view_xcom" in row["detail"]["previous_permissions"]
        and "task.view_xcom" not in row["detail"]["permissions"]
        for row in audits
    )


def test_api_client_permissions_follow_bound_role_live(client) -> None:
    granted = publish_task(client, "service-role-granted")
    ungranted = publish_task(client, "service-role-ungranted")
    created_role = client.post(
        "/roles",
        json={
            "name": "Integration Live Role",
            "permissions": ["task.view", "task.trigger"],
        },
    )
    assert created_role.status_code == 201, created_role.text
    client_role_id = created_role.json()["id"]
    account, headers = _service_headers(
        client, "role-live-client", [granted], role_id=client_role_id
    )
    assert account["role_id"] == client_role_id
    run_id, attempt_id = _seed_failed_run(client, granted, headers)

    # Default binding: view + trigger only.
    default_log = client.get(
        f"/runs/{run_id}/attempts/{attempt_id}/log", headers=headers
    )
    assert default_log.status_code == 200, default_log.text
    assert default_log.json()["can_view_technical_logs"] is False
    assert "SERVICE_TECH_TRACEBACK" not in default_log.json()["content"]
    assert client.get(f"/runs/{run_id}/artifacts", headers=headers).status_code == 403
    assert client.get(f"/runs/{run_id}/xcom", headers=headers).status_code == 403
    granted_version = client.get(f"/dags/{granted}/versions", headers=headers).json()[0]["id"]
    other_version = client.get(f"/dags/{ungranted}/versions").json()[0]["id"]
    assert client.post(
        f"/dags/{ungranted}/trigger",
        headers=headers,
        json={"dag_version_id": other_version},
    ).status_code == 403

    # Remove trigger: existing tokens immediately lose trigger access.
    assert client.patch(
        f"/roles/{client_role_id}", json={"permissions": ["task.view"]}
    ).status_code == 200
    assert client.post(
        f"/dags/{granted}/trigger",
        headers=headers,
        json={"dag_version_id": granted_version},
    ).status_code == 403

    # Grant trigger + run read permissions: same token sees them immediately.
    expanded = [
        "task.view",
        "task.trigger",
        "task.view_logs",
        "task.download_artifacts",
        "task.view_xcom",
    ]
    assert client.patch(
        f"/roles/{client_role_id}", json={"permissions": expanded}
    ).status_code == 200
    tech_log = client.get(
        f"/runs/{run_id}/attempts/{attempt_id}/log", headers=headers
    )
    assert tech_log.status_code == 200, tech_log.text
    assert tech_log.json()["can_view_technical_logs"] is True
    assert "SERVICE_TECH_TRACEBACK" in tech_log.json()["content"]
    artifacts = client.get(f"/runs/{run_id}/artifacts", headers=headers)
    assert artifacts.status_code == 200, artifacts.text
    assert [item["path"] for item in artifacts.json()["artifacts"]] == ["report.csv"]
    download = client.get(
        f"/runs/{run_id}/artifacts/report.csv", headers=headers
    )
    assert download.status_code == 200, download.text
    assert download.text == "col1,col2\n1,2\n"
    xcom = client.get(f"/runs/{run_id}/xcom", headers=headers)
    assert xcom.status_code == 200, xcom.text
    assert xcom.json()["attempts"][0]["xcom"]["values"]["secret_key"] == "service_role_xcom"

    # Ungranted tasks stay strictly forbidden for the expanded role.
    assert client.post(
        f"/dags/{ungranted}/trigger",
        headers=headers,
        json={"dag_version_id": other_version},
    ).status_code == 403
    assert client.get(
        f"/dags/{ungranted}/versions",
        headers=headers,
    ).status_code == 403
    human_run = client.post(
        f"/dags/{ungranted}/trigger", json={"dag_version_id": other_version}
    )
    assert human_run.status_code == 201, human_run.text
    human_run_id = human_run.json()["id"]
    assert client.get(f"/runs/{human_run_id}/artifacts", headers=headers).status_code == 403

    # Narrowing the bound role immediately removes the capabilities again.
    assert client.patch(
        f"/roles/{client_role_id}",
        json={"permissions": ["task.view", "task.trigger"]},
    ).status_code == 200
    narrowed_log = client.get(
        f"/runs/{run_id}/attempts/{attempt_id}/log", headers=headers
    )
    assert narrowed_log.status_code == 200, narrowed_log.text
    assert narrowed_log.json()["can_view_technical_logs"] is False
    assert client.get(f"/runs/{run_id}/artifacts", headers=headers).status_code == 403
    assert client.get(f"/runs/{run_id}/xcom", headers=headers).status_code == 403
