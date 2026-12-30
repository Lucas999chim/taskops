"""Active version selection on publish, switch/rollback, and runner locks."""

from __future__ import annotations

from datetime import datetime

from app.database import get_session_factory
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.services.access import can_select_run_version
from app.services.rbac import Actor
from tests.rbac_helpers import (
    create_folder,
    create_local_user,
    grant_folder_acl,
    grant_task_acl,
    login,
    role_id,
)

LOCK_KEY = "activate-while-locked-0123456789"


def _bash(command: str = "true") -> dict:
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


def _dag(client, name: str, *, concurrency: int = 20) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": concurrency})
    assert created.status_code == 201, created.text
    return int(created.json()["id"])


def _publish(client, dag_id: int, command: str = "true", **extra) -> dict:
    response = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": _bash(command), **extra},
    )
    assert response.status_code == 201, response.text
    return response.json()


def _versions(client, dag_id: int, headers: dict | None = None) -> list[dict]:
    response = client.get(f"/dags/{dag_id}/versions", headers=headers or {})
    assert response.status_code == 200, response.text
    return response.json()


def _activate(client, dag_id: int, version_id: int, headers: dict | None = None):
    return client.post(
        f"/dags/{dag_id}/versions/{version_id}/activate", headers=headers or {}
    )


def _archive(client, dag_id: int, version_id: int, headers: dict | None = None):
    return client.post(
        f"/dags/{dag_id}/versions/{version_id}/archive", headers=headers or {}
    )


def _clock(monkeypatch, moment: datetime) -> dict[str, datetime]:
    state = {"now": moment}
    monkeypatch.setattr("app.services.schedule.utcnow", lambda: state["now"])
    return state


def test_publish_preview_next_version_counts_unpublished_snapshots(client):
    dag_id = _dag(client, "next-version-preview")
    assert client.get(f"/dags/{dag_id}").json()["next_version"] == 1

    first = _publish(client, dag_id, "echo v1")
    detail = client.get(f"/dags/{dag_id}").json()
    assert detail["next_version"] == 2

    debugged = client.post(
        f"/dags/{dag_id}/debug", json={"definition": _bash("echo draft")}
    )
    assert debugged.status_code == 201, debugged.text
    assert debugged.json()["dag_version_id"] != first["id"]
    detail = client.get(f"/dags/{dag_id}").json()
    assert detail["active_version"] == 1
    assert detail["next_version"] == 3

    published = _publish(client, dag_id, "echo v2")
    assert published["version"] == detail["next_version"]
    assert client.get(f"/dags/{dag_id}").json()["next_version"] == 4


def test_first_publish_is_active_and_later_publish_respects_set_active(client):
    dag_id = _dag(client, "active-publish")

    first = _publish(client, dag_id, "echo v1", set_active=False)
    assert first["is_active"] is True
    listed = _versions(client, dag_id)
    assert [row["is_active"] for row in listed] == [True]
    detail = client.get(f"/dags/{dag_id}").json()
    assert detail["active_version_id"] == first["id"]
    assert detail["active_version"] == 1
    assert detail["can_select_version"] is True

    second = _publish(client, dag_id, "echo v2", set_active=False)
    assert second["is_active"] is False
    listed = _versions(client, dag_id)
    assert [(row["version"], row["is_active"]) for row in listed] == [(2, False), (1, True)]
    detail = client.get(f"/dags/{dag_id}").json()
    assert detail["active_version_id"] == first["id"]
    assert detail["active_version"] == 1
    rows = {row["id"]: row for row in client.get("/dags").json()}
    assert rows[dag_id]["active_version_id"] == first["id"]
    assert rows[dag_id]["active_version"] == 1
    assert rows[dag_id]["can_select_version"] is True

    third = _publish(client, dag_id, "echo v3")
    assert third["is_active"] is True
    listed = _versions(client, dag_id)
    assert [(row["version"], row["is_active"]) for row in listed] == [
        (3, True),
        (2, False),
        (1, False),
    ]
    detail = client.get(f"/dags/{dag_id}").json()
    assert detail["active_version_id"] == third["id"]
    assert detail["active_version"] == 3


def test_activate_switches_older_and_newer_versions_and_writes_audit(client):
    dag_id = _dag(client, "activate-switch")
    v1 = _publish(client, dag_id, "echo v1")
    v2 = _publish(client, dag_id, "echo v2", set_active=False)
    v3 = _publish(client, dag_id, "echo v3", set_active=False)

    activated = _activate(client, dag_id, v3["id"])
    assert activated.status_code == 200, activated.text
    body = activated.json()
    assert body["id"] == v3["id"]
    assert body["version"] == 3
    assert body["is_active"] is True
    assert client.get(f"/dags/{dag_id}").json()["active_version_id"] == v3["id"]

    rolled_back = _activate(client, dag_id, v1["id"])
    assert rolled_back.status_code == 200, rolled_back.text
    assert rolled_back.json()["is_active"] is True
    listed = _versions(client, dag_id)
    assert [(row["id"], row["is_active"]) for row in listed] == [
        (v3["id"], False),
        (v2["id"], False),
        (v1["id"], True),
    ]

    audits = [
        row
        for row in client.get("/audits").json()["items"]
        if row["action"] == "version_activated" and row["resource_id"] == str(dag_id)
    ]
    assert len(audits) == 2
    newest = audits[0]
    assert newest["actor"] == "local-admin"
    assert newest["detail"]["dag_id"] == dag_id
    assert newest["detail"]["dag_version_id"] == v1["id"]
    assert newest["detail"]["version"] == 1
    assert newest["detail"]["previous_active_version_id"] == v3["id"]


def test_activate_does_not_need_the_design_lease(client):
    dag_id = _dag(client, "activate-locked")
    v1 = _publish(client, dag_id, "echo v1")
    v2 = _publish(client, dag_id, "echo v2")

    create_local_user(client, "rollback-editor")
    grant_task_acl(client, dag_id, "rollback-editor", "Editor")
    editor = login(client, "rollback-editor")

    # The admin owns the draft lease while the editor rolls the active version
    # back to v1 without presenting any lease header.
    claimed = client.post(
        f"/dags/{dag_id}/design-lock", headers={"X-Design-Lease": LOCK_KEY}
    )
    assert claimed.status_code == 200, claimed.text
    assert claimed.json()["state"] == "holding"
    blocked = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": _bash("echo blocked")},
        headers={"X-Design-Lease": "someone-else-0123456789"},
    )
    assert blocked.status_code == 409, blocked.text

    switched = _activate(client, dag_id, v1["id"], headers=editor)
    assert switched.status_code == 200, switched.text
    assert switched.json()["is_active"] is True
    assert client.get(f"/dags/{dag_id}").json()["active_version_id"] == v1["id"]
    assert v2["id"] != v1["id"]


def test_archive_refuses_active_version_and_allows_it_after_switch(client):
    dag_id = _dag(client, "archive-active")
    v1 = _publish(client, dag_id, "echo v1")
    v2 = _publish(client, dag_id, "echo v2")

    refused = _archive(client, dag_id, v2["id"])
    assert refused.status_code == 400, refused.text
    assert refused.json()["detail"] == "The active version cannot be archived."

    switched = _activate(client, dag_id, v1["id"])
    assert switched.status_code == 200, switched.text
    archived = _archive(client, dag_id, v2["id"])
    assert archived.status_code == 200, archived.text
    assert archived.json()["archived"] is True
    assert archived.json()["is_active"] is False
    listed = _versions(client, dag_id)
    assert [(row["id"], row["archived"], row["is_active"]) for row in listed] == [
        (v2["id"], True, False),
        (v1["id"], False, True),
    ]
    # The active version stays protected even when it is not the newest row.
    still_active = _archive(client, dag_id, v1["id"])
    assert still_active.status_code == 400, still_active.text
    assert still_active.json()["detail"] == "The active version cannot be archived."


def test_newer_non_active_version_can_be_archived_and_older_non_active_too(client):
    dag_id = _dag(client, "archive-non-active")
    v1 = _publish(client, dag_id, "echo v1")
    v2 = _publish(client, dag_id, "echo newer", set_active=False)
    assert v2["is_active"] is False
    newer = _archive(client, dag_id, v2["id"])
    assert newer.status_code == 200, newer.text
    assert newer.json()["archived"] is True

    v3 = _publish(client, dag_id, "echo v3")
    assert v3["is_active"] is True
    older = _archive(client, dag_id, v1["id"])
    assert older.status_code == 200, older.text
    assert older.json()["archived"] is True
    listed = _versions(client, dag_id)
    assert [(row["id"], row["archived"], row["is_active"]) for row in listed] == [
        (v3["id"], False, True),
        (v2["id"], True, False),
        (v1["id"], True, False),
    ]


def test_activate_rejects_missing_foreign_unpublished_archived_and_empty(client):
    dag_id = _dag(client, "activate-guards")
    other = _dag(client, "activate-other")
    v1 = _publish(client, dag_id, "echo v1")
    v2 = _publish(client, dag_id, "echo v2")
    foreign = _publish(client, other, "echo other")

    assert _activate(client, dag_id, 999999).status_code == 404
    assert _activate(client, dag_id, 999999).json()["detail"] == "version not found"
    wrong_dag = _activate(client, dag_id, foreign["id"])
    assert wrong_dag.status_code == 404, wrong_dag.text
    assert wrong_dag.json()["detail"] == "version not found"
    assert _activate(client, 999999, v1["id"]).status_code == 404

    debugged = client.post(
        f"/dags/{dag_id}/debug", json={"definition": _bash("echo draft")}
    )
    assert debugged.status_code == 201, debugged.text
    snapshot_id = debugged.json()["dag_version_id"]
    unpublished = _activate(client, dag_id, snapshot_id)
    assert unpublished.status_code == 400, unpublished.text
    assert "not published" in unpublished.json()["detail"]

    archived_ok = _archive(client, dag_id, v1["id"])
    assert archived_ok.status_code == 200, archived_ok.text
    archived = _activate(client, dag_id, v1["id"])
    assert archived.status_code == 400, archived.text
    assert archived.json()["detail"] == "version is archived"

    with get_session_factory()() as session:
        empty = DagVersion(
            dag_id=dag_id,
            version=90,
            definition={"nodes": [], "edges": []},
            published=True,
            archived=False,
        )
        session.add(empty)
        session.commit()
        empty_id = empty.id
    refused_empty = _activate(client, dag_id, empty_id)
    assert refused_empty.status_code == 400, refused_empty.text
    assert refused_empty.json()["detail"] == "empty graph cannot be activated"
    # The active pointer did not move.
    assert client.get(f"/dags/{dag_id}").json()["active_version_id"] == v2["id"]


def test_runner_and_operator_cannot_run_non_active_but_editor_and_admin_can(client):
    dag_id = _dag(client, "version-access")
    v1 = _publish(client, dag_id, "echo v1")
    v2 = _publish(client, dag_id, "echo v2")
    v3 = _publish(client, dag_id, "echo v3", set_active=False)

    for username, role in (
        ("runner", "Runner"),
        ("operator", "Operator"),
        ("viewer", "Viewer"),
    ):
        create_local_user(client, username)
        grant_task_acl(client, dag_id, username, role)
    runner = login(client, "runner")
    operator = login(client, "operator")
    viewer = login(client, "viewer")

    for headers in (runner, operator):
        detail = client.get(f"/dags/{dag_id}", headers=headers)
        assert detail.status_code == 200, detail.text
        assert detail.json()["can_select_version"] is False
        assert detail.json()["active_version_id"] == v2["id"]
        assert detail.json()["active_version"] == 2
        denied = client.post(
            f"/dags/{dag_id}/trigger", headers=headers, json={"dag_version_id": v1["id"]}
        )
        assert denied.status_code == 403, denied.text
        assert denied.json()["detail"] == (
            "Only admins and editors can run a non-active version."
        )
        denied_newer = client.post(
            f"/dags/{dag_id}/trigger", headers=headers, json={"dag_version_id": v3["id"]}
        )
        assert denied_newer.status_code == 403, denied_newer.text
        active = client.post(
            f"/dags/{dag_id}/trigger", headers=headers, json={"dag_version_id": v2["id"]}
        )
        assert active.status_code == 201, active.text
        assert active.json()["dag_version_id"] == v2["id"]
        default = client.post(f"/dags/{dag_id}/trigger", headers=headers, json={})
        assert default.status_code == 201, default.text
        assert default.json()["dag_version_id"] == v2["id"]
        # Canonical active marker in the version list for non-selectors too.
        listed = _versions(client, dag_id, headers)
        assert [row["is_active"] for row in listed] == [False, True, False]

    viewer_detail = client.get(f"/dags/{dag_id}", headers=viewer)
    assert viewer_detail.status_code == 200, viewer_detail.text
    assert viewer_detail.json()["can_select_version"] is False
    assert client.post(f"/dags/{dag_id}/trigger", headers=viewer, json={}).status_code == 403

    create_local_user(client, "editor")
    grant_task_acl(client, dag_id, "editor", "Editor")
    editor = login(client, "editor")
    editor_detail = client.get(f"/dags/{dag_id}", headers=editor).json()
    assert editor_detail["can_select_version"] is True
    for version in (v1, v2, v3):
        triggered = client.post(
            f"/dags/{dag_id}/trigger",
            headers=editor,
            json={"dag_version_id": version["id"]},
        )
        assert triggered.status_code == 201, triggered.text
        assert triggered.json()["dag_version_id"] == version["id"]

    admin_detail = client.get(f"/dags/{dag_id}").json()
    assert admin_detail["can_select_version"] is True


def test_custom_roles_require_task_select_version_to_select_versions(client):
    folder_id = create_folder(client, "Version roles")
    created = client.post(
        "/dags",
        json={"name": "custom-role-task", "concurrency": 2, "folder_id": folder_id},
    )
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    v1 = _publish(client, dag_id, "echo v1")
    v2 = _publish(client, dag_id, "echo v2")
    assert v1["id"] != v2["id"]

    for role_name, permissions in (
        ("select-only", ["task.view", "task.trigger", "task.select_version"]),
        ("edit-only", ["task.view", "task.trigger", "task.edit"]),
        ("publish-only", ["task.view", "task.trigger", "task.publish"]),
        ("trigger-only", ["task.view", "task.trigger"]),
    ):
        role = client.post(
            "/roles", json={"name": role_name, "permissions": permissions}
        )
        assert role.status_code == 201, role.text
        # Granting the custom role through folder ACL.
        username = f"user-{role_name}"
        create_local_user(client, username)
        grant_folder_acl(
            client,
            folder_id,
            username,
            role_name=role.json()["name"],
        )
        headers = login(client, username)
        detail = client.get(f"/dags/{dag_id}", headers=headers)
        assert detail.status_code == 200, detail.text
        expected = role_name == "select-only"
        assert detail.json()["can_select_version"] is expected, detail.text
        response = client.post(
            f"/dags/{dag_id}/trigger", headers=headers, json={"dag_version_id": v1["id"]}
        )
        if expected:
            assert response.status_code == 201, response.text
            assert response.json()["dag_version_id"] == v1["id"]
        else:
            assert response.status_code == 403, response.text
            assert response.json()["detail"] == (
                "Only admins and editors can run a non-active version."
            )


def test_service_account_is_locked_to_active_and_cannot_activate(client):
    dag_id = _dag(client, "service-version-lock")
    v1 = _publish(client, dag_id, "echo v1")
    v2 = _publish(client, dag_id, "echo v2")
    created = client.post("/service-accounts", json={"name": "locked-bot", "dag_ids": [dag_id]})
    assert created.status_code == 201, created.text
    account = created.json()
    token = client.post(
        "/auth/token",
        json={"client_id": account["client_id"], "client_secret": account["client_secret"]},
    )
    assert token.status_code == 200, token.text
    headers = {"Authorization": f"Bearer {token.json()['access_token']}"}

    detail = client.get(f"/dags/{dag_id}", headers=headers)
    assert detail.status_code == 200, detail.text
    assert detail.json()["can_select_version"] is False
    assert detail.json()["active_version_id"] == v2["id"]
    listed = _versions(client, dag_id, headers)
    assert [(row["version"], row["is_active"]) for row in listed] == [(2, True), (1, False)]
    assert all("definition" not in row for row in listed)

    denied = client.post(
        f"/dags/{dag_id}/trigger", headers=headers, json={"dag_version_id": v1["id"]}
    )
    assert denied.status_code == 403, denied.text
    assert denied.json()["detail"] == "Only admins and editors can run a non-active version."
    active = client.post(
        f"/dags/{dag_id}/trigger", headers=headers, json={"dag_version_id": v2["id"]}
    )
    assert active.status_code == 201, active.text
    assert active.json()["dag_version_id"] == v2["id"]
    missing = client.post(f"/dags/{dag_id}/trigger", headers=headers, json={})
    assert missing.status_code == 400
    assert missing.json()["detail"] == "dag_version_id is required"

    activate = _activate(client, dag_id, v1["id"], headers=headers)
    assert activate.status_code == 403, activate.text
    assert activate.json()["detail"] == "forbidden"


def test_activate_requires_task_publish_permission(client):
    dag_id = _dag(client, "activate-perm")
    v1 = _publish(client, dag_id, "echo v1")
    v2 = _publish(client, dag_id, "echo v2")
    for username, role in (("runner", "Runner"), ("editor", "Editor")):
        create_local_user(client, username)
        grant_task_acl(client, dag_id, username, role)
    runner = login(client, "runner")
    editor = login(client, "editor")

    denied_runner = _activate(client, dag_id, v1["id"], headers=runner)
    assert denied_runner.status_code == 403, denied_runner.text
    # The built-in Editor role includes task.publish and can activate.
    allowed_editor = _activate(client, dag_id, v1["id"], headers=editor)
    assert allowed_editor.status_code == 200, allowed_editor.text
    assert client.get(f"/dags/{dag_id}").json()["active_version_id"] == v1["id"]
    restored = _activate(client, dag_id, v2["id"])
    assert restored.status_code == 200, restored.text

    # A custom edit-only role lacks task.publish and cannot activate.
    edit_role = client.post(
        "/roles",
        json={"name": "edit-no-publish", "permissions": ["task.view", "task.edit"]},
    )
    assert edit_role.status_code == 201, edit_role.text
    create_local_user(client, "edit-only-publisher")
    grant_task_acl(client, dag_id, "edit-only-publisher", "Editor")
    # Replace with the custom role to drop task.publish.
    client.put(
        f"/dags/{dag_id}/acls",
        json={
            "entries": [
                {
                    "subject_type": "user",
                    "subject_id": "edit-only-publisher",
                    "role_id": edit_role.json()["id"],
                    "effect": "allow",
                }
            ]
        },
    )
    custom = login(client, "edit-only-publisher")
    denied_custom = _activate(client, dag_id, v1["id"], headers=custom)
    assert denied_custom.status_code == 403, denied_custom.text
    assert client.get(f"/dags/{dag_id}").json()["active_version_id"] == v2["id"]


def test_scheduler_always_runs_the_active_version(client, monkeypatch):
    dag_id = _dag(client, "schedule-active")
    v1 = _publish(client, dag_id, "echo v1")
    v2 = _publish(client, dag_id, "echo v2", set_active=False)
    assert client.get(f"/dags/{dag_id}").json()["active_version_id"] == v1["id"]

    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    saved = client.put(
        f"/dags/{dag_id}/schedule",
        json={"enabled": True, "daily_time": "09:00", "timezone": "UTC"},
    )
    assert saved.status_code == 200, saved.text

    clock["now"] = datetime(2026, 10, 15, 9, 0, 5)
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    run_id = fired.json()["created_run_ids"][0]
    run = client.get(f"/runs/{run_id}").json()
    assert run["scheduled"] is True
    assert run["dag_version_id"] == v1["id"]

    # After switching active, the next scheduled fire follows the new active.
    switched = _activate(client, dag_id, v2["id"])
    assert switched.status_code == 200, switched.text
    clock["now"] = datetime(2026, 10, 16, 9, 0, 5)
    next_fire = client.post("/scheduler/tick")
    assert next_fire.status_code == 200, next_fire.text
    next_run_id = next_fire.json()["created_run_ids"][0]
    next_run = client.get(f"/runs/{next_run_id}").json()
    assert next_run["dag_version_id"] == v2["id"]


def test_legacy_null_active_pointer_falls_back_and_non_active_publish_pins_it(client):
    dag_id = _dag(client, "legacy-active")
    v1 = _publish(client, dag_id, "echo v1")
    v2 = _publish(client, dag_id, "echo v2")
    with get_session_factory()() as session:
        dag = session.get(Dag, dag_id)
        assert dag is not None
        dag.active_version_id = None
        session.commit()

    # active_version_id IS NULL behaves like the newest published version.
    listed = _versions(client, dag_id)
    assert [(row["id"], row["is_active"]) for row in listed] == [
        (v2["id"], True),
        (v1["id"], False),
    ]
    detail = client.get(f"/dags/{dag_id}").json()
    assert detail["active_version_id"] == v2["id"]
    assert detail["active_version"] == 2
    default = client.post(f"/dags/{dag_id}/trigger", json={})
    assert default.status_code == 201, default.text
    assert default.json()["dag_version_id"] == v2["id"]

    refused = _archive(client, dag_id, v2["id"])
    assert refused.status_code == 400, refused.text
    assert refused.json()["detail"] == "The active version cannot be archived."

    # Publishing a non-active version must not let the legacy fallback move
    # from v2 to the newly published v3; the old fallback is pinned in place.
    v3 = _publish(client, dag_id, "echo v3", set_active=False)
    assert v3["is_active"] is False
    with get_session_factory()() as session:
        dag = session.get(Dag, dag_id)
        assert dag is not None
        assert dag.active_version_id == v2["id"]
    listed = _versions(client, dag_id)
    assert [(row["id"], row["is_active"]) for row in listed] == [
        (v3["id"], False),
        (v2["id"], True),
        (v1["id"], False),
    ]
    default_after = client.post(f"/dags/{dag_id}/trigger", json={})
    assert default_after.status_code == 201, default_after.text
    assert default_after.json()["dag_version_id"] == v2["id"]


def test_stale_active_pointer_falls_back_to_latest_selectable(client):
    dag_id = _dag(client, "stale-active")
    other = _dag(client, "stale-other")
    v1 = _publish(client, dag_id, "echo v1")
    v2 = _publish(client, dag_id, "echo v2", set_active=False)
    foreign = _publish(client, other, "echo other")
    with get_session_factory()() as session:
        dag = session.get(Dag, dag_id)
        assert dag is not None
        dag.active_version_id = foreign["id"]
        session.commit()
    detail = client.get(f"/dags/{dag_id}").json()
    assert detail["active_version_id"] == v2["id"]
    listed = _versions(client, dag_id)
    assert [(row["id"], row["is_active"]) for row in listed] == [
        (v2["id"], True),
        (v1["id"], False),
    ]

    # An archived pointer also falls back to the newest selectable version.
    archived = _archive(client, dag_id, v1["id"])
    assert archived.status_code == 200, archived.text
    with get_session_factory()() as session:
        dag = session.get(Dag, dag_id)
        assert dag is not None
        dag.active_version_id = v1["id"]
        session.commit()
    detail = client.get(f"/dags/{dag_id}").json()
    assert detail["active_version_id"] == v2["id"]


def test_legacy_developer_role_can_select_versions(client):
    dag_id = _dag(client, "developer-role")
    v1 = _publish(client, dag_id, "echo v1")
    v2 = _publish(client, dag_id, "echo v2")
    assert v1["id"] != v2["id"]
    with get_session_factory()() as session:
        developer = Actor(username="legacy-dev", role="developer", auth_source="legacy")
        assert can_select_run_version(session, developer, dag_id) is True
        service = Actor(
            username="service:bot",
            role="service",
            auth_source="service",
            service_account_id=1,
        )
        assert can_select_run_version(session, service, dag_id) is False
        assert can_select_run_version(session, None, dag_id) is False
