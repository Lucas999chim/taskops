"""The five anti-bug rules for the strict allow-list RBAC model.

Rule 1  global admin > task ACL > folder ACL > default deny; one allow role per subject.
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


def test_task_acl_replaces_folder_acl(client):
    folder_id = create_folder(client, "Data")
    task = publish_task(client, "folder-task", folder_id=folder_id)
    create_local_user(client, "alice")
    # Folder grants Editor, but the task ACL names alice as Viewer.
    grant_folder_acl(client, folder_id, "alice", "Editor")
    grant_task_acl(client, task, "alice", "Viewer")

    headers = login(client, "alice")
    payload = client.get(f"/dags/{task}", headers=headers).json()
    assert payload["permissions"] == ["task.download_artifacts", "task.view"]
    assert client.post(f"/dags/{task}/trigger", headers=headers, json={}).status_code == 403

    # Replacing the task entry with Runner grants trigger at the task layer.
    grant_task_acl(client, task, "alice", "Runner")
    allowed = client.post(f"/dags/{task}/trigger", headers=headers, json={})
    assert allowed.status_code == 201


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
    assert payload["permissions"] == [
        "task.download_artifacts",
        "task.trigger",
        "task.view",
    ]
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


def test_global_admin_keeps_full_access_with_acl_entries(client):
    task = publish_task(client, "admin-visible")
    grant_task_acl(client, task, "local-admin", "Viewer")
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
    # System role permissions are editable, but renaming and deleting stay 409.
    assert client.patch(
        f"/roles/{admin_only}", json={"name": "ViewerRenamed"}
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


def test_create_task_requires_task_edit_on_the_target_folder(client):
    editable = create_folder(client, "Editable")
    other = create_folder(client, "Other")
    for username in ("viewer", "runner", "operator", "nobody"):
        create_local_user(client, username)

    grant_folder_acl(client, editable, "viewer", "Viewer")
    grant_folder_acl(client, editable, "runner", "Runner")
    grant_folder_acl(client, editable, "operator", "Operator")

    # Viewer, Runner, Operator, and a user with no ACL cannot create a task,
    # either inside their folder or ungrouped.
    for username in ("viewer", "runner", "operator", "nobody"):
        headers = login(client, username)
        in_folder = client.post(
            "/dags",
            headers=headers,
            json={"name": f"blocked-{username}", "folder_id": editable},
        )
        assert in_folder.status_code == 403, (username, in_folder.text)
        ungrouped = client.post(
            "/dags", headers=headers, json={"name": f"blocked-loose-{username}"}
        )
        assert ungrouped.status_code == 403, (username, ungrouped.text)

    create_local_user(client, "editor")
    grant_folder_acl(client, editable, "editor", "Editor")
    editor = login(client, "editor")
    assert client.post(
        "/dags", headers=editor, json={"name": "editor-other", "folder_id": other}
    ).status_code == 403
    assert client.post(
        "/dags", headers=editor, json={"name": "editor-loose"}
    ).status_code == 403
    created = client.post(
        "/dags", headers=editor, json={"name": "editor-owned", "folder_id": editable}
    )
    assert created.status_code == 201, created.text
    assert created.json()["folder_id"] == editable
    assert "task.edit" in created.json()["permissions"]
    assert client.get(f"/dags/{created.json()['id']}", headers=editor).status_code == 200

    # A custom role that includes task.edit is also enough.
    custom = client.post(
        "/roles",
        json={"name": "Folder Creator", "permissions": ["task.view", "task.edit"]},
    )
    assert custom.status_code == 201, custom.text
    create_local_user(client, "creator")
    client.put(
        f"/folders/{other}/acls",
        json={
            "entries": [
                {
                    "subject_type": "user",
                    "subject_id": "creator",
                    "role_id": custom.json()["id"],
                }
            ]
        },
    )
    creator = login(client, "creator")
    built = client.post(
        "/dags", headers=creator, json={"name": "custom-created", "folder_id": other}
    )
    assert built.status_code == 201, built.text


def test_batch_task_permissions_preserve_acl_precedence(client):
    shared = create_folder(client, "Batch shared")
    private = create_folder(client, "Batch private")
    create_local_user(client, "erin")
    grant_folder_acl(client, shared, "erin", "Runner")

    inherited = publish_task(client, "batch-inherited", folder_id=shared)
    overridden = publish_task(client, "batch-overridden", folder_id=shared)
    grant_task_acl(client, overridden, "erin", "Viewer")
    hidden = publish_task(client, "batch-hidden", folder_id=private)

    headers = login(client, "erin")
    listed = client.get("/dags", headers=headers)
    assert listed.status_code == 200, listed.text
    rows = {row["id"]: row for row in listed.json()}

    assert rows[inherited]["permissions"] == [
        "task.download_artifacts",
        "task.trigger",
        "task.view",
    ]
    assert rows[overridden]["permissions"] == ["task.download_artifacts", "task.view"]
    assert hidden not in rows


def test_folders_are_permission_scoped_and_counts_do_not_leak(client):
    editable = create_folder(client, "Scoped editable")
    hidden = create_folder(client, "Scoped hidden")
    empty_viewer = create_folder(client, "Scoped empty viewer")
    create_local_user(client, "dana")
    grant_folder_acl(client, editable, "dana", "Editor")
    grant_folder_acl(client, empty_viewer, "dana", "Viewer")

    for index in range(2):
        publish_task(client, f"scoped-edit-{index}", folder_id=editable)
    hidden_ids = [
        publish_task(client, f"scoped-hidden-{index}", folder_id=hidden)
        for index in range(3)
    ]
    # One hidden task is shared with dana, so the folder becomes visible but
    # its count must be 1, never 3.
    grant_task_acl(client, hidden_ids[0], "dana", "Viewer")

    headers = login(client, "dana")
    listed = client.get("/folders", headers=headers)
    assert listed.status_code == 200, listed.text
    by_name = {row["name"]: row for row in listed.json()}
    assert set(by_name) == {
        "Scoped editable",
        "Scoped hidden",
        "Scoped empty viewer",
    }
    assert by_name["Scoped editable"]["task_count"] == 2
    assert by_name["Scoped editable"]["can_create_task"] is True
    assert by_name["Scoped hidden"]["task_count"] == 1
    assert by_name["Scoped hidden"]["can_create_task"] is False
    assert by_name["Scoped empty viewer"]["task_count"] == 0
    assert by_name["Scoped empty viewer"]["can_create_task"] is False
    assert "Scoped hidden" in by_name

    admin_rows = {row["name"]: row for row in client.get("/folders").json()}
    assert admin_rows["Scoped editable"]["task_count"] == 2
    assert admin_rows["Scoped hidden"]["task_count"] == 3
    assert admin_rows["Scoped empty viewer"]["task_count"] == 0
    assert all(row["can_create_task"] is True for row in admin_rows.values())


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
                }
            ]
        },
    )
    assert bad.status_code == 422


def test_moving_a_task_requires_task_edit_on_the_target_folder(client):
    """A folder move rewrites ACL inheritance, so the target folder must be editable."""
    source = create_folder(client, "Source")
    target = create_folder(client, "Target")
    hidden = create_folder(client, "Hidden")
    task = publish_task(client, "movable-task", folder_id=source)
    create_local_user(client, "mover")
    grant_folder_acl(client, source, "mover", "Editor")
    grant_folder_acl(client, target, "mover", "Editor")

    headers = login(client, "mover")
    moved = client.patch(
        f"/dags/{task}", headers=headers, json={"concurrency": 2, "folder_id": target}
    )
    assert moved.status_code == 200, moved.text
    assert moved.json()["folder_id"] == target

    # A folder the caller has no ACL on is refused, and the task stays put.
    denied = client.patch(
        f"/dags/{task}", headers=headers, json={"concurrency": 2, "folder_id": hidden}
    )
    assert denied.status_code == 403, denied.text
    assert client.get(f"/dags/{task}", headers=headers).json()["folder_id"] == target

    # A folder that does not exist is still a 404.
    missing = client.patch(
        f"/dags/{task}", headers=headers, json={"concurrency": 2, "folder_id": 999_999}
    )
    assert missing.status_code == 404, missing.text

    # Only a global admin may move a task out of every folder.
    ungrouped = client.patch(f"/dags/{task}", headers=headers, json={"concurrency": 2, "folder_id": None})
    assert ungrouped.status_code == 403, ungrouped.text
    assert client.patch(
        f"/dags/{task}", json={"concurrency": 2, "folder_id": None}
    ).status_code == 200


def test_a_task_move_checks_the_task_before_the_folder(client):
    """Without task.edit the folder is never probed, so its existence cannot leak."""
    folder = create_folder(client, "Locked")
    task = publish_task(client, "locked-task")
    create_local_user(client, "stranger")
    headers = login(client, "stranger")
    response = client.patch(f"/dags/{task}", headers=headers, json={"concurrency": 2, "folder_id": folder})
    assert response.status_code == 403, response.text
    assert response.json()["detail"] == "forbidden"


def test_team_admin_cannot_manage_connections_or_evade_team_delete_guard(client):
    team_id = create_team(client, "Scoped Team")
    add_team_member(client, team_id, "teamlead", is_team_admin=True)
    create_local_user(client, "teamlead")
    headers = login(client, "teamlead")

    # Connection administration stays with global admins only.
    for path, body in (
        (
            "/data-sources",
            {"name": "teamlead-db", "jdbc_url": "jdbc:postgresql://db:5432/app"},
        ),
        ("/hosts", {"name": "teamlead-host", "hostname": "10.0.0.9"}),
        ("/http-connections", {"name": "teamlead-http", "base_url": "https://example.test"}),
        (
            "/smtp-connections",
            {
                "name": "teamlead-smtp",
                "host": "smtp.example.test",
                "from_address": "ops@example.test",
            },
        ),
    ):
        assert client.post(path, headers=headers, json=body).status_code == 403
        assert client.get(path, headers=headers).status_code == 403

    created = client.post(
        "/data-sources",
        json={
            "name": "team-db",
            "jdbc_url": "jdbc:postgresql://db:5432/app",
            "team_id": team_id,
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()["team_name"] == "Scoped Team"

    # A team admin cannot delete the team, and the global admin is blocked by
    # the connection guard while the connection is scoped to that team.
    assert client.delete(f"/teams/{team_id}", headers=headers).status_code == 403
    refused = client.delete(f"/teams/{team_id}")
    assert refused.status_code == 409, refused.text
    assert [row["name"] for row in refused.json()["detail"]["connections"]] == ["team-db"]


def test_can_select_version_follows_task_select_version_permission(client):
    task = publish_task(client, "select-version-rbac")
    created = client.post(
        f"/dags/{task}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "n",
                        "display_name": "n",
                        "operator": "bash",
                        "config": {"command": "true"},
                    }
                ],
                "edges": [],
            },
            "set_active": False,
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()["is_active"] is False

    expectations = {
        "Viewer": False,
        "Runner": False,
        "Operator": False,
        "Editor": True,
    }
    for role, expected in expectations.items():
        username = f"select-{role.lower()}"
        create_local_user(client, username)
        grant_task_acl(client, task, username, role)
        headers = login(client, username)
        detail = client.get(f"/dags/{task}", headers=headers)
        assert detail.status_code == 200, detail.text
        assert detail.json()["can_select_version"] is expected, (role, detail.text)
    assert client.get(f"/dags/{task}").json()["can_select_version"] is True

    # A custom role with only task.trigger stays locked to the active version;
    # only task.select_version opens version selection.
    role = client.post(
        "/roles",
        json={"name": "Trigger Only", "permissions": ["task.view", "task.trigger"]},
    )
    assert role.status_code == 201, role.text
    create_local_user(client, "select-custom")
    grant_task_acl(client, task, "select-custom", "Trigger Only")
    headers = login(client, "select-custom")
    assert client.get(f"/dags/{task}", headers=headers).json()["can_select_version"] is False
    for permission in ("task.edit", "task.publish"):
        patched = client.patch(
            f"/roles/{role.json()['id']}",
            json={"permissions": ["task.view", "task.trigger", permission]},
        )
        assert patched.status_code == 200, patched.text
        assert (
            client.get(f"/dags/{task}", headers=headers).json()["can_select_version"] is False
        )
    patched = client.patch(
        f"/roles/{role.json()['id']}",
        json={"permissions": ["task.view", "task.trigger", "task.select_version"]},
    )
    assert patched.status_code == 200, patched.text
    assert (
        client.get(f"/dags/{task}", headers=headers).json()["can_select_version"] is True
    )


@pytest.mark.parametrize("target", ["folder", "task"])
@pytest.mark.parametrize(
    "entries",
    [
        [
            {"subject_type": "user", "subject_id": "alice", "role_id": 1},
            {"subject_type": "user", "subject_id": " alice ", "role_id": 1},
        ],
        [
            {"subject_type": "team", "subject_id": "42", "role_id": 1},
            {"subject_type": "team", "subject_id": "42", "role_id": 1},
        ],
        [{"subject_type": "team", "subject_id": "0", "role_id": 1}],
        [{"subject_type": "team", "subject_id": "-1", "role_id": 1}],
        [{"subject_type": "team", "subject_id": "2147483648", "role_id": 1}],
        [{"subject_type": "team", "subject_id": "9999999999999999999", "role_id": 1}],
        [{"subject_type": "team", "subject_id": "not-a-team", "role_id": 1}],
    ],
)
def test_acl_write_rejects_duplicate_subjects_and_bad_team_ids(client, target, entries):
    viewer = role_id(client, "Viewer")
    payload = {
        "entries": [{**entry, "role_id": viewer} for entry in entries],
    }
    if target == "folder":
        target_id = create_folder(client, "Validation folder")
        path = f"/folders/{target_id}/acls"
    else:
        target_id = publish_task(client, "validation-task")
        path = f"/dags/{target_id}/acls"
    response = client.put(path, json=payload)
    assert response.status_code == 422, response.text


@pytest.mark.parametrize("target", ["folder", "task"])
def test_acl_write_rejects_removed_effect_field(client, target):
    viewer = role_id(client, "Viewer")
    if target == "folder":
        target_id = create_folder(client, "Effect folder")
        path = f"/folders/{target_id}/acls"
    else:
        target_id = publish_task(client, "effect-task")
        path = f"/dags/{target_id}/acls"
    denied = client.put(
        path,
        json={
            "entries": [
                {
                    "subject_type": "user",
                    "subject_id": "alice",
                    "role_id": viewer,
                    "effect": "deny",
                }
            ]
        },
    )
    assert denied.status_code == 422
    assert client.get(path).json()["entries"] == []


def test_acl_payload_returns_team_name_label(client):
    team_id = create_team(client, "Label Team")
    folder_id = create_folder(client, "Label folder")
    task = publish_task(client, "label-task", folder_id=folder_id)
    grant_folder_acl(client, folder_id, str(team_id), "Viewer", subject_type="team")
    grant_task_acl(client, task, str(team_id), "Viewer", subject_type="team")
    for path in (f"/folders/{folder_id}/acls", f"/dags/{task}/acls"):
        entries = client.get(path).json()["entries"]
        assert entries == [
            {
                "id": entries[0]["id"],
                "subject_type": "team",
                "subject_id": str(team_id),
                "subject_label": "Label Team",
                "role_id": entries[0]["role_id"],
                "role_name": "Viewer",
            }
        ]
