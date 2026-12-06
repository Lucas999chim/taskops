"""The five anti-bug rules for the strict allow-list RBAC model.

Rule 1  global admin > task ACL > folder ACL > default deny; deny wins.
Rule 2  a team admin manages members only; ACL, roles, folders, and teams stay
        with a global admin.
Rule 3  every task-scoped read goes through one visibility check (no IDOR).
Rule 4  roles in use, system roles, non-empty folders, and tasks with runs
        refuse deletion with 409.
Rule 5  permissions are recomputed from PostgreSQL on each request.
"""

from __future__ import annotations

import pytest

from tests.rbac_helpers import (
    add_team_member,
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    grant_task_acl,
    login,
    publish_task,
    role_id,
)


def test_task_acl_beats_folder_acl_and_deny_beats_allow(client):
    folder_id = create_folder(client, "Data")
    task = publish_task(client, "folder-task", folder_id=folder_id)
    create_local_user(client, "alice")
    # Folder grants Editor, but the task ACL names alice as Viewer.
    grant_folder_acl(client, folder_id, "alice", "Editor")
    grant_task_acl(client, task, "alice", "Viewer")

    headers = login(client, "alice")
    payload = client.get(f"/dags/{task}", headers=headers).json()
    assert payload["permissions"] == ["task.view"]
    assert client.post(f"/dags/{task}/trigger", headers=headers, json={}).status_code == 403

    # An explicit deny on the same layer removes a permission from the union.
    grant_task_acl(client, task, "alice", "Viewer", effect="deny")
    denied = client.get(f"/dags/{task}", headers=headers)
    assert denied.status_code == 403


def test_person_and_team_allow_entries_are_a_union(client):
    team_id = create_team(client, "Ops")
    add_team_member(client, team_id, "bob")
    folder_id = create_folder(client, "Ops folder")
    task = publish_task(client, "ops-task", folder_id=folder_id)
    create_local_user(client, "bob")
    grant_folder_acl(client, folder_id, "bob", "Viewer")
    grant_folder_acl(client, folder_id, str(team_id), "Runner", subject_type="team")

    headers = login(client, "bob")
    payload = client.get(f"/dags/{task}", headers=headers).json()
    assert payload["permissions"] == ["task.trigger", "task.view"]
    assert client.post(f"/dags/{task}/trigger", headers=headers, json={}).status_code == 201


def test_folder_acl_does_not_leak_to_another_folder(client):
    first = create_folder(client, "First")
    second = create_folder(client, "Second")
    visible = publish_task(client, "in-first", folder_id=first)
    hidden = publish_task(client, "in-second", folder_id=second)
    create_local_user(client, "carol")
    grant_folder_acl(client, first, "carol", "Viewer")

    headers = login(client, "carol")
    listed = client.get("/dags", headers=headers)
    assert [row["id"] for row in listed.json()] == [visible]
    assert client.get(f"/dags/{hidden}", headers=headers).status_code == 403


def test_team_admin_manages_members_but_not_access(client):
    team_id = create_team(client, "Platform")
    add_team_member(client, team_id, "teamlead", is_team_admin=True)
    create_local_user(client, "teamlead")
    create_local_user(client, "newbie")
    headers = login(client, "teamlead")

    # Members: allowed, including pre-provisioning an LDAP username.
    added = client.post(
        f"/teams/{team_id}/members",
        headers=headers,
        json={"username": "newbie"},
    )
    assert added.status_code == 201, added.text
    ldap_pre = client.post(
        f"/teams/{team_id}/members",
        headers=headers,
        json={"username": "ldap-not-yet-seen"},
    )
    assert ldap_pre.status_code == 201, ldap_pre.text
    # A team admin cannot mint another team admin.
    assert client.post(
        f"/teams/{team_id}/members",
        headers=headers,
        json={"username": "another", "is_team_admin": True},
    ).status_code == 403

    removed = client.delete(
        f"/teams/{team_id}/members/{added.json()['id']}", headers=headers
    )
    assert removed.status_code == 204

    # Access management stays global-admin only.
    folder_id = create_folder(client, "Locked")
    assert client.put(
        f"/folders/{folder_id}/acls", headers=headers, json={"entries": []}
    ).status_code == 403
    assert client.post("/teams", headers=headers, json={"name": "nope"}).status_code == 403
    assert client.post(
        "/roles",
        headers=headers,
        json={"name": "nope", "permissions": ["task.view"]},
    ).status_code == 403
    task = publish_task(client, "locked-task")
    assert client.put(
        f"/dags/{task}/acls", headers=headers, json={"entries": []}
    ).status_code == 403


def test_global_admin_is_not_blocked_by_a_deny(client):
    task = publish_task(client, "admin-visible")
    grant_task_acl(client, task, "local-admin", "Viewer", effect="deny")
    # Rule 1: the global admin branch is evaluated first.
    assert client.get(f"/dags/{task}").status_code == 200
    assert "task.manage_access" in client.get(f"/dags/{task}").json()["permissions"]


def test_idor_detail_run_and_log_endpoints_are_closed(client):
    hidden = publish_task(client, "hidden")
    trigger = client.post(f"/dags/{hidden}/trigger", json={})
    assert trigger.status_code == 201, trigger.text
    run_id = trigger.json()["id"]
    attempt_id = trigger.json()["attempts"][0]["id"]

    create_local_user(client, "stranger")
    headers = login(client, "stranger")
    for path in (
        f"/dags/{hidden}",
        f"/dags/{hidden}/versions",
        f"/dags/{hidden}/runs",
        f"/runs/{run_id}",
        f"/runs/{run_id}/xcom",
        f"/runs/{run_id}/attempts/{attempt_id}/log",
        f"/node-runs?dag_id={hidden}",
    ):
        response = client.get(path, headers=headers)
        assert response.status_code in {403, 404}, (path, response.status_code)
    assert client.post(f"/runs/{run_id}/cancel", headers=headers).status_code == 403
    assert client.post(
        f"/runs/{run_id}/clear",
        headers=headers,
        json={"confirm_text": "clear", "cascade": True},
    ).status_code == 403
    assert client.get("/runs", headers=headers).json()["items"] == []
    assert client.get("/node-runs", headers=headers).json()["items"] == []


def test_permission_changes_apply_on_the_next_request(client):
    task = publish_task(client, "live-perms")
    create_local_user(client, "dave")
    grant_task_acl(client, task, "dave", "Viewer")
    headers = login(client, "dave")
    assert client.post(f"/dags/{task}/trigger", headers=headers, json={}).status_code == 403

    # Replace the whole task ACL with Runner; no new login is needed.
    client.put(
        f"/dags/{task}/acls",
        json={
            "entries": [
                {
                    "subject_type": "user",
                    "subject_id": "dave",
                    "role_id": role_id(client, "Runner"),
                    "effect": "allow",
                }
            ]
        },
    )
    assert client.post(f"/dags/{task}/trigger", headers=headers, json={}).status_code == 201

    # Editing a custom role changes every holder without a new login.
    folder_id = create_folder(client, "Live")
    role = client.post(
        "/roles",
        json={"name": "Toggler", "permissions": ["task.view"]},
    )
    assert role.status_code == 201, role.text
    task2 = publish_task(client, "live-perms-2", folder_id=folder_id)
    client.put(
        f"/folders/{folder_id}/acls",
        json={
            "entries": [
                {
                    "subject_type": "user",
                    "subject_id": "dave",
                    "role_id": role.json()["id"],
                    "effect": "allow",
                }
            ]
        },
    )
    assert client.post(f"/dags/{task2}/trigger", headers=headers, json={}).status_code == 403
    client.patch(
        f"/roles/{role.json()['id']}",
        json={"permissions": ["task.view", "task.trigger"]},
    )
    assert client.post(f"/dags/{task2}/trigger", headers=headers, json={}).status_code == 201


def test_delete_protection_returns_409(client):
    admin_only = role_id(client, "Viewer")
    assert client.patch(
        f"/roles/{admin_only}", json={"permissions": ["task.view"]}
    ).status_code == 409
    assert client.delete(f"/roles/{admin_only}").status_code == 409

    custom = client.post(
        "/roles", json={"name": "Temp", "permissions": ["task.view"]}
    )
    assert custom.status_code == 201, custom.text
    task = publish_task(client, "temp-role-task")
    grant_task_acl(client, task, "someone", "Temp")
    assert client.delete(f"/roles/{custom.json()['id']}").status_code == 409
    client.put(f"/dags/{task}/acls", json={"entries": []})
    assert client.delete(f"/roles/{custom.json()['id']}").status_code == 204

    folder_id = create_folder(client, "Non-empty")
    publish_task(client, "inside-folder", folder_id=folder_id)
    assert client.delete(f"/folders/{folder_id}").status_code == 409

    triggered = publish_task(client, "has-runs")
    assert client.post(f"/dags/{triggered}/trigger", json={}).status_code == 201
    assert client.delete(f"/dags/{triggered}").status_code == 409


def test_service_account_keeps_allowed_dags_behavior(client):
    granted = publish_task(client, "service-granted")
    hidden = publish_task(client, "service-hidden")
    created = client.post(
        "/service-accounts",
        json={"name": "etl", "dag_ids": [granted]},
    )
    assert created.status_code == 201, created.text
    body = created.json()
    token = client.post(
        "/auth/token",
        json={
            "client_id": body["client_id"],
            "client_secret": body["client_secret"],
        },
    )
    assert token.status_code == 200, token.text
    headers = {"Authorization": f"Bearer {token.json()['access_token']}"}

    listed = client.get(f"/dags/{granted}/versions", headers=headers)
    assert listed.status_code == 200, listed.text
    version_id = listed.json()[0]["id"]
    triggered = client.post(
        f"/dags/{granted}/trigger",
        headers=headers,
        json={"dag_version_id": version_id},
    )
    assert triggered.status_code == 201, triggered.text
    assert client.post(
        f"/dags/{hidden}/trigger",
        headers=headers,
        json={"dag_version_id": version_id},
    ).status_code == 403
    assert client.get(f"/dags/{hidden}/versions", headers=headers).status_code == 403
    assert client.get("/runs", headers=headers).status_code == 403


@pytest.mark.parametrize("subject", ["user", "team"])
def test_acl_subject_validation(client, subject):
    task = publish_task(client, f"validate-{subject}")
    bad = client.put(
        f"/dags/{task}/acls",
        json={
            "entries": [
                {
                    "subject_type": subject,
                    "subject_id": "9999" if subject == "team" else "",
                    "role_id": role_id(client, "Viewer"),
                    "effect": "allow",
                }
            ]
        },
    )
    assert bad.status_code == 422
