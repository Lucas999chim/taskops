"""API clients bind to roles per account and role usage is inspectable."""

from __future__ import annotations

from sqlalchemy import select

from app.database import get_session_factory
from app.models.access import Team
from app.services.access import RunnerPermissions, SYSTEM_ROLES, bootstrap_rbac
from tests.rbac_helpers import (
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    grant_task_acl,
    login,
    publish_task,
    role_id,
)


def _create_account(
    client, name: str, dag_ids: list[int], *, role_id_value: int | None = None
) -> dict:
    body: dict = {"name": name, "dag_ids": dag_ids}
    if role_id_value is not None:
        body["role_id"] = role_id_value
    created = client.post("/service-accounts", json=body)
    assert created.status_code == 201, created.text
    return created.json()


def _service_token(client, account: dict) -> dict[str, str]:
    exchanged = client.post(
        "/auth/token",
        json={
            "client_id": account["client_id"],
            "client_secret": account["client_secret"],
        },
    )
    assert exchanged.status_code == 200, exchanged.text
    return {"Authorization": f"Bearer {exchanged.json()['access_token']}"}


def _active_version_id(client, dag_id: int) -> int:
    rows = client.get(f"/dags/{dag_id}/versions").json()
    return int(rows[0]["id"])


def _create_role(client, name: str, permissions: list[str]) -> dict:
    created = client.post("/roles", json={"name": name, "permissions": permissions})
    assert created.status_code == 201, created.text
    return created.json()


def test_bootstrap_seeds_only_the_four_human_system_roles(client) -> None:
    roles = client.get("/roles")
    assert roles.status_code == 200, roles.text
    rows = roles.json()
    by_name = {row["name"]: row for row in rows}
    assert set(SYSTEM_ROLES) == {"Viewer", "Runner", "Operator", "Editor"}
    assert "Service Account" not in by_name
    assert sorted(row["name"] for row in rows if row["is_system"]) == [
        "Editor",
        "Operator",
        "Runner",
        "Viewer",
    ]
    for name, expected in SYSTEM_ROLES.items():
        row = by_name[name]
        assert row["permissions"] == sorted(expected)
        assert row["default_permissions"] == sorted(expected)
        assert row["is_customized"] is False
        assert row["in_use"] == 0
        assert row["usage_counts"] == {
            "tasks": 0,
            "folders": 0,
            "service_accounts": 0,
        }

    # Repeated bootstrap on an existing database never recreates the removed
    # Service Account system role.
    bootstrap_rbac()
    names = {row["name"] for row in client.get("/roles").json()}
    assert "Service Account" not in names
    assert {"Viewer", "Runner", "Operator", "Editor"} <= names


def test_api_client_defaults_to_runner_and_accepts_explicit_role(client) -> None:
    dag_id = publish_task(client, "client-role-task")
    version_id = _active_version_id(client, dag_id)
    runner_id = role_id(client, "Runner")

    default_account = _create_account(client, "default-client", [dag_id])
    assert default_account["role_id"] == runner_id
    assert default_account["role_name"] == "Runner"
    assert default_account["role_permissions"] == sorted(RunnerPermissions)
    default_headers = _service_token(client, default_account)
    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        headers=default_headers,
        json={"dag_version_id": version_id},
    )
    assert triggered.status_code == 201, triggered.text

    view_only = _create_role(client, "View Only Client", ["task.view"])
    bounded = _create_account(
        client, "view-only-client", [dag_id], role_id_value=view_only["id"]
    )
    assert bounded["role_id"] == view_only["id"]
    assert bounded["role_name"] == "View Only Client"
    assert bounded["role_permissions"] == ["task.view"]
    headers = _service_token(client, bounded)
    assert client.get(f"/dags/{dag_id}/versions", headers=headers).status_code == 200
    denied = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": version_id},
    )
    assert denied.status_code == 403

    # Nonexistent roles are rejected explicitly and never surface as a 500.
    missing_create = client.post(
        "/service-accounts",
        json={"name": "bad-role-client", "dag_ids": [dag_id], "role_id": 999999},
    )
    assert missing_create.status_code == 404
    assert missing_create.json()["detail"] == "role not found"
    missing_patch = client.patch(
        f"/service-accounts/{bounded['id']}", json={"role_id": 999999}
    )
    assert missing_patch.status_code == 404
    assert missing_patch.json()["detail"] == "role not found"
    assert all(
        row["name"] != "bad-role-client" for row in client.get("/service-accounts").json()
    )

    # Reassigning the role changes permissions for the existing token on the
    # very next request; no re-login or token re-issue is required.
    operator_id = role_id(client, "Operator")
    updated = client.patch(
        f"/service-accounts/{bounded['id']}", json={"role_id": operator_id}
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["role_id"] == operator_id
    assert updated.json()["role_name"] == "Operator"
    assert "task.trigger" in updated.json()["role_permissions"]
    assert "task.clear" in updated.json()["role_permissions"]
    allowed = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": version_id},
    )
    assert allowed.status_code == 201, allowed.text

    narrowed = client.patch(
        f"/service-accounts/{bounded['id']}", json={"role_id": view_only["id"]}
    )
    assert narrowed.status_code == 200, narrowed.text
    blocked = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": version_id},
    )
    assert blocked.status_code == 403

    listed = {row["id"]: row for row in client.get("/service-accounts").json()}
    assert listed[bounded["id"]]["role_id"] == view_only["id"]
    assert listed[bounded["id"]]["role_name"] == "View Only Client"
    assert listed[bounded["id"]]["role_permissions"] == ["task.view"]

    audits = client.get("/audits", params={"action": "service_account_updated"}).json()["items"]
    assert any(
        row["resource_id"] == str(bounded["id"])
        and row["detail"].get("role_id") == view_only["id"]
        and "role_id" in row["detail"].get("changed_fields", [])
        for row in audits
    )


def test_api_client_role_edits_are_live_and_grants_still_cap_scope(client) -> None:
    granted = publish_task(client, "role-live-granted")
    ungranted = publish_task(client, "role-live-ungranted")
    role = _create_role(client, "Billing Live Role", ["task.view", "task.trigger"])
    account = _create_account(
        client, "billing-live", [granted], role_id_value=role["id"]
    )
    headers = _service_token(client, account)
    granted_version = _active_version_id(client, granted)
    other_version = _active_version_id(client, ungranted)

    # Editing the role row takes effect immediately for the live token.
    assert client.patch(
        f"/roles/{role['id']}", json={"permissions": ["task.view"]}
    ).status_code == 200
    assert client.post(
        f"/dags/{granted}/trigger",
        headers=headers,
        json={"dag_version_id": granted_version},
    ).status_code == 403
    assert client.patch(
        f"/roles/{role['id']}",
        json={"permissions": ["task.view", "task.trigger", "task.view_logs"]},
    ).status_code == 200
    assert client.post(
        f"/dags/{granted}/trigger",
        headers=headers,
        json={"dag_version_id": granted_version},
    ).status_code == 201

    # The role never widens access beyond the tasks granted to the account.
    assert client.post(
        f"/dags/{ungranted}/trigger",
        headers=headers,
        json={"dag_version_id": other_version},
    ).status_code == 403
    assert client.get(f"/dags/{ungranted}/versions", headers=headers).status_code == 403
    assert client.get("/dags", headers=headers).status_code == 403
    assert client.get("/roles", headers=headers).status_code == 403


def test_delete_role_conflict_lists_bound_api_clients(client) -> None:
    dag_id = publish_task(client, "delete-role-task")
    role = _create_role(client, "Billing Role", ["task.view", "task.trigger"])
    first = _create_account(client, "billing-sync", [dag_id], role_id_value=role["id"])
    second = _create_account(client, "etl-bot", [dag_id], role_id_value=role["id"])

    conflict = client.delete(f"/roles/{role['id']}")
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["detail"] == (
        "role is in use by 2 API client(s): billing-sync, etl-bot"
    )

    assert client.delete(f"/service-accounts/{second['id']}").status_code == 204
    single = client.delete(f"/roles/{role['id']}")
    assert single.status_code == 409, single.text
    assert single.json()["detail"] == "role is in use by 1 API client(s): billing-sync"

    runner_id = role_id(client, "Runner")
    assert client.patch(
        f"/service-accounts/{first['id']}", json={"role_id": runner_id}
    ).status_code == 200
    assert client.delete(f"/roles/{role['id']}").status_code == 204
    assert all(row["id"] != role["id"] for row in client.get("/roles").json())
    assert client.get(f"/roles/{role['id']}/usage").status_code == 404
    audits = client.get("/audits", params={"action": "role_deleted"}).json()["items"]
    assert any(row["resource_id"] == str(role["id"]) for row in audits)

    # Human ACL holders keep the existing generic 409 conflict protection.
    acl_role = _create_role(client, "ACL Bound Role", ["task.view"])
    grant_task_acl(client, dag_id, "carol", "ACL Bound Role")
    acl_conflict = client.delete(f"/roles/{acl_role['id']}")
    assert acl_conflict.status_code == 409
    assert acl_conflict.json()["detail"] == "role is in use"

    # System roles remain protected before any usage lookup.
    system_role_id = role_id(client, "Runner")
    protected = client.delete(f"/roles/{system_role_id}")
    assert protected.status_code == 409
    assert protected.json()["detail"] == "system role is protected"


def test_role_list_in_use_counts_tasks_folders_and_api_clients(client) -> None:
    folder_id = create_folder(client, "Finance Count")
    first_task = publish_task(client, "finance-count-1", folder_id=folder_id)
    publish_task(client, "finance-count-2", folder_id=folder_id)
    role = _create_role(client, "Mixed Usage Role", ["task.view"])
    grant_task_acl(client, first_task, "alice", "Mixed Usage Role")
    grant_folder_acl(client, folder_id, "bob", "Mixed Usage Role")
    _create_account(client, "count-client-a", [], role_id_value=role["id"])
    _create_account(client, "count-client-b", [], role_id_value=role["id"])

    listed = {row["id"]: row for row in client.get("/roles").json()}
    row = listed[role["id"]]
    assert row["usage_counts"] == {"tasks": 1, "folders": 1, "service_accounts": 2}
    assert row["in_use"] == 4

    runner = listed[role_id(client, "Runner")]
    assert runner["usage_counts"]["service_accounts"] == 0
    assert runner["in_use"] == 0


def test_role_usage_endpoint_returns_readable_task_folder_and_client_details(client) -> None:
    team_id = create_team(client, "Data Platform")
    folder_id = create_folder(client, "Finance Usage")
    nightly = publish_task(client, "Nightly Billing", folder_id=folder_id)
    standalone = publish_task(client, "Standalone Task")
    role = _create_role(client, "Usage Inspector", ["task.view", "task.trigger"])

    grant_task_acl(client, nightly, "alice", "Usage Inspector", effect="allow")
    grant_task_acl(
        client,
        nightly,
        str(team_id),
        "Usage Inspector",
        subject_type="team",
        effect="deny",
    )
    grant_task_acl(client, standalone, "bob", "Usage Inspector", effect="allow")
    grant_folder_acl(client, folder_id, "carol", "Usage Inspector", effect="allow")
    grant_folder_acl(
        client,
        folder_id,
        str(team_id),
        "Usage Inspector",
        subject_type="team",
        effect="deny",
    )
    billing = _create_account(client, "billing-sync", [], role_id_value=role["id"])
    etl = _create_account(client, "etl-bot", [], role_id_value=role["id"])
    assert client.patch(
        f"/service-accounts/{etl['id']}", json={"enabled": False}
    ).status_code == 200

    response = client.get(f"/roles/{role['id']}/usage")
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"tasks", "folders", "service_accounts"}

    tasks = body["tasks"]
    assert len(tasks) == 3
    alice = next(
        row
        for row in tasks
        if row["subject_type"] == "user" and row["subject_id"] == "alice"
    )
    assert alice == {
        "dag_id": nightly,
        "dag_name": "Nightly Billing",
        "folder_name": "Finance Usage",
        "subject_type": "user",
        "subject_id": "alice",
        "subject_label": "alice",
        "effect": "allow",
    }
    team_task = next(row for row in tasks if row["subject_type"] == "team")
    assert team_task["dag_id"] == nightly
    assert team_task["subject_id"] == str(team_id)
    assert team_task["subject_label"] == "Data Platform"
    assert team_task["effect"] == "deny"
    standalone_row = next(row for row in tasks if row["dag_id"] == standalone)
    assert standalone_row["folder_name"] is None
    assert standalone_row["subject_label"] == "bob"
    assert standalone_row["effect"] == "allow"

    folders = body["folders"]
    assert len(folders) == 2
    carol = next(row for row in folders if row["subject_type"] == "user")
    assert carol == {
        "folder_id": folder_id,
        "folder_name": "Finance Usage",
        "subject_type": "user",
        "subject_id": "carol",
        "subject_label": "carol",
        "effect": "allow",
    }
    team_folder = next(row for row in folders if row["subject_type"] == "team")
    assert team_folder["subject_id"] == str(team_id)
    assert team_folder["subject_label"] == "Data Platform"
    assert team_folder["effect"] == "deny"

    assert body["service_accounts"] == [
        {
            "id": billing["id"],
            "name": "billing-sync",
            "client_id": billing["client_id"],
            "enabled": True,
        },
        {
            "id": etl["id"],
            "name": "etl-bot",
            "client_id": etl["client_id"],
            "enabled": False,
        },
    ]
    assert "client_secret" not in response.text
    assert "secret_hash" not in response.text

    # A missing team row falls back to the raw subject id instead of crashing.
    with get_session_factory()() as session:
        team = session.scalar(select(Team).where(Team.id == team_id))
        assert team is not None
        session.delete(team)
        session.commit()
    fallback = client.get(f"/roles/{role['id']}/usage")
    assert fallback.status_code == 200, fallback.text
    labels = {
        row["subject_label"]
        for row in fallback.json()["tasks"] + fallback.json()["folders"]
        if row["subject_type"] == "team"
    }
    assert labels == {str(team_id)}


def test_role_usage_endpoint_guards_admin_role_and_missing_ids(client) -> None:
    role = _create_role(client, "Guarded Usage Role", ["task.view"])
    dag_id = publish_task(client, "guarded-role-task")
    account = _create_account(client, "guarded-client", [])

    assert client.get("/roles/999999/usage").status_code == 404

    create_local_user(client, "plain-viewer-user")
    grant_task_acl(client, dag_id, "plain-viewer-user", "Viewer")
    human_headers = login(client, "plain-viewer-user")
    assert client.get(f"/roles/{role['id']}/usage", headers=human_headers).status_code == 403
    assert client.get(f"/roles/{role['id']}/usage", headers=human_headers).json()["detail"] == "forbidden"
    assert client.get("/roles", headers=human_headers).status_code == 403

    service_headers = _service_token(client, account)
    assert client.get(f"/roles/{role['id']}/usage", headers=service_headers).status_code == 403

    # A non-admin who manages task access can list roles but still cannot read
    # the admin-only usage report.
    _create_role(client, "Task Access Manager", ["task.view", "task.manage_access"])
    create_local_user(client, "access-manager")
    grant_task_acl(client, dag_id, "access-manager", "Task Access Manager")
    manager_headers = login(client, "access-manager")
    assert client.get("/roles", headers=manager_headers).status_code == 200
    assert client.get(f"/roles/{role['id']}/usage", headers=manager_headers).status_code == 403

    # Unauthenticated callers are rejected before any work happens.
    anonymous = client.get(f"/roles/{role['id']}/usage", headers={"Authorization": ""})
    assert anonymous.status_code in {401, 403}


def test_role_id_int4_boundaries_are_rejected_without_server_errors(client) -> None:
    max_int4 = 2_147_483_647
    over_int4 = 2_147_483_648
    huge = 9_999_999_999_999_999_999
    account = _create_account(client, "bounds-client", [])

    # Service account create/update schema fields refuse out-of-range role ids.
    for bad in (0, -1, over_int4, huge):
        created = client.post(
            "/service-accounts",
            json={"name": f"bad-role-{bad}", "dag_ids": [], "role_id": bad},
        )
        assert created.status_code == 422, (bad, created.status_code, created.text)
        patched = client.patch(
            f"/service-accounts/{account['id']}", json={"role_id": bad}
        )
        assert patched.status_code == 422, (bad, patched.status_code, patched.text)

    # The largest valid INT4 is a legal id, so it reaches the lookup and is 404.
    missing_create = client.post(
        "/service-accounts",
        json={"name": "max-int4-role", "dag_ids": [], "role_id": max_int4},
    )
    assert missing_create.status_code == 404, missing_create.text
    missing_patch = client.patch(
        f"/service-accounts/{account['id']}", json={"role_id": max_int4}
    )
    assert missing_patch.status_code == 404, missing_patch.text

    # Role routes reject ids beyond PostgreSQL INT4 before querying the row.
    routes = [
        ("patch", "/roles/{role_id}", {"json": {}}),
        ("delete", "/roles/{role_id}", {}),
        ("post", "/roles/{role_id}/reset", {}),
        ("get", "/roles/{role_id}/usage", {}),
    ]
    for method, path, kwargs in routes:
        for bad in (0, -1, over_int4, huge):
            response = getattr(client, method)(
                path.format(role_id=bad), **kwargs
            )
            assert response.status_code == 422, (
                method,
                path,
                bad,
                response.status_code,
                response.text,
            )
        missing = getattr(client, method)(path.format(role_id=max_int4), **kwargs)
        assert missing.status_code == 404, (
            method,
            path,
            missing.status_code,
            missing.text,
        )
