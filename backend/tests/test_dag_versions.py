"""Publishing a DagVersion appends a new row and leaves older rows unchanged."""

from __future__ import annotations

from app.services.ldap_auth import set_directory


class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


def _dag(client, name: str, *, concurrency: int = 1) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": concurrency})
    assert created.status_code == 201, created.text
    return created.json()["id"]


def test_published_versions_stay_immutable(client):
    dag_id = _dag(client, "canvas")
    first_definition = {
        "nodes": [
            {
                "id": "write", "display_name": "write",
                "operator": "bash",
                "pass_output_to_downstream": False,
                "config": {"command": "echo v1"},
                "position": {"x": 40, "y": 80},
            }
        ],
        "edges": [],
    }
    first = client.post(f"/dags/{dag_id}/versions", json={"definition": first_definition})
    assert first.status_code == 201, first.text
    assert first.json()["version"] == 1

    second_definition = {
        "nodes": [
            {
                "id": "write", "display_name": "write",
                "operator": "bash",
                "pass_output_to_downstream": False,
                "config": {"command": "echo v2"},
                "position": {"x": 120, "y": 80},
            },
            {
                "id": "wait", "display_name": "wait",
                "operator": "timedelta",
                "pass_output_to_downstream": False,
                "config": {"seconds": 1},
                "position": {"x": 320, "y": 80},
            },
        ],
        "edges": [{"source": "write", "target": "wait"}],
    }
    second = client.post(f"/dags/{dag_id}/versions", json={"definition": second_definition})
    assert second.status_code == 201, second.text
    assert second.json()["version"] == 2

    listed = client.get(f"/dags/{dag_id}/versions")
    assert listed.status_code == 200, listed.text
    rows = listed.json()
    assert [row["version"] for row in rows] == [2, 1]
    assert rows[0]["definition"] == second_definition
    assert rows[1]["definition"] == first_definition
    assert rows[1]["definition"]["nodes"][0]["config"]["command"] == "echo v1"

    assert client.get("/dags/999/versions").status_code == 404


def test_publishing_with_an_older_draft_updates_the_draft(client):
    dag_id = _dag(client, "publish-draft-sync")
    old_draft = {
        "nodes": [
            {
                "id": "write",
                "display_name": "write",
                "operator": "bash",
                "config": {"command": "echo old draft"},
            }
        ],
        "edges": [],
    }
    saved = client.put(f"/dags/{dag_id}/draft", json={"definition": old_draft})
    assert saved.status_code == 200, saved.text

    published_definition = {
        "nodes": [
            {
                "id": "write",
                "display_name": "write",
                "operator": "bash",
                "config": {"command": "echo published"},
            }
        ],
        "edges": [],
    }
    published = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": published_definition},
    )
    assert published.status_code == 201, published.text

    draft = client.get(f"/dags/{dag_id}/draft")
    assert draft.status_code == 200, draft.text
    assert draft.json()["definition"] == published_definition
    versions = client.get(f"/dags/{dag_id}/versions").json()
    assert versions[0]["definition"] == published_definition


def test_blank_display_name_cannot_be_saved(client):
    dag_id = _dag(client, "name-required")
    missing = {
        "nodes": [
            {
                "id": "write",
                "operator": "bash",
                "config": {"command": "echo hi"},
            }
        ],
        "edges": [],
    }
    refused = client.post(f"/dags/{dag_id}/versions", json={"definition": missing})
    assert refused.status_code == 400, refused.text
    assert refused.json()["detail"] == "write: display name is required"
    blank = {
        "nodes": [
            {
                "id": "write",
                "operator": "bash",
                "display_name": "  ",
                "config": {"command": "echo hi"},
            }
        ],
        "edges": [],
    }
    also = client.post(f"/dags/{dag_id}/versions", json={"definition": blank})
    assert also.status_code == 400, also.text
    assert also.json()["detail"] == "write: display name is required"
    assert client.get(f"/dags/{dag_id}/versions").json() == []


def test_description_is_optional_and_round_trips(client):
    dag_id = _dag(client, "described-node")
    definition = {
        "nodes": [
            {
                "id": "write",
                "display_name": "Load orders",
                "description": "Pulls the nightly file",
                "operator": "bash",
                "config": {"command": "echo hi"},
            }
        ],
        "edges": [],
    }
    created = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert created.status_code == 201, created.text
    stored = client.get(f"/dags/{dag_id}/versions").json()[0]["definition"]
    assert stored["nodes"][0]["description"] == "Pulls the nightly file"
    assert stored["nodes"][0]["display_name"] == "Load orders"
    without = {
        "nodes": [
            {
                "id": "write",
                "display_name": "Load orders",
                "operator": "bash",
                "config": {"command": "echo hi"},
            }
        ],
        "edges": [],
    }
    again = client.post(f"/dags/{dag_id}/versions", json={"definition": without})
    assert again.status_code == 201, again.text


def test_display_name_round_trips_and_id_stays_the_node_key(client):
    dag_id = _dag(client, "named-node")
    definition = {
        "nodes": [
            {
                "id": "write",
                "display_name": "Load orders",
                "operator": "bash",
                "pass_output_to_downstream": False,
                "config": {"command": "echo hi"},
                "position": {"x": 40, "y": 80},
            }
        ],
        "edges": [],
    }
    created = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert created.status_code == 201, created.text
    listed = client.get(f"/dags/{dag_id}/versions")
    assert listed.status_code == 200, listed.text
    stored = listed.json()[0]["definition"]
    assert stored == definition
    node = stored["nodes"][0]
    assert node["id"] == "write"
    assert node["display_name"] == "Load orders"
    assert node["config"]["command"] == "echo hi"


def test_dag_without_versions_lists_empty(client):
    dag_id = _dag(client, "blank-canvas")
    listed = client.get(f"/dags/{dag_id}/versions")
    assert listed.status_code == 200
    assert listed.json() == []


def _bash(command: str) -> dict:
    return {
        "nodes": [
            {
                "id": "write", "display_name": "write",
                "operator": "bash",
                "pass_output_to_downstream": False,
                "config": {"command": command},
            }
        ],
        "edges": [],
    }


def test_archive_blocks_new_runs_and_keeps_history(client):
    dag_id = _dag(client, "archive", concurrency=2)
    older = _bash("echo v1")
    newer = _bash("echo v2")
    first = client.post(f"/dags/{dag_id}/versions", json={"definition": older})
    second = client.post(f"/dags/{dag_id}/versions", json={"definition": newer})
    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text
    first_id = first.json()["id"]
    second_id = second.json()["id"]

    formal = client.post(f"/dags/{dag_id}/trigger", json={"dag_version_id": first_id})
    debugged = client.post(f"/dags/{dag_id}/debug", json={"dag_version_id": first_id})
    dried = client.post(f"/dags/{dag_id}/dry-run", json={"dag_version_id": first_id})
    tried = client.post(
        f"/dags/{dag_id}/try-run",
        json={"node_id": "write", "dag_version_id": first_id},
    )
    assert formal.status_code == 201, formal.text
    assert debugged.status_code == 201, debugged.text
    assert dried.status_code == 201, dried.text
    assert tried.status_code == 201, tried.text
    assert formal.json()["dag_version_id"] == first_id

    archived = client.post(f"/dags/{dag_id}/versions/{first_id}/archive")
    assert archived.status_code == 200, archived.text
    assert archived.json()["archived"] is True
    assert archived.json()["version"] == 1
    assert archived.json()["definition"] == older
    again = client.post(f"/dags/{dag_id}/versions/{first_id}/archive")
    assert again.status_code == 200, again.text
    assert again.json()["archived"] is True

    listed = client.get(f"/dags/{dag_id}/versions")
    assert listed.status_code == 200, listed.text
    listed_rows = listed.json()
    assert [row["id"] for row in listed_rows] == [second_id, first_id]
    assert listed_rows[0]["archived"] is False
    assert listed_rows[0]["definition"] == newer
    assert listed_rows[1]["archived"] is True
    assert listed_rows[1]["version"] == 1
    assert listed_rows[1]["definition"] == older

    for path, body in (
        (f"/dags/{dag_id}/trigger", {"dag_version_id": first_id}),
        (f"/dags/{dag_id}/debug", {"dag_version_id": first_id}),
        (f"/dags/{dag_id}/dry-run", {"dag_version_id": first_id}),
        (f"/dags/{dag_id}/try-run", {"node_id": "write", "dag_version_id": first_id}),
    ):
        refused = client.post(path, json=body)
        assert refused.status_code == 400, refused.text
        assert refused.json()["detail"] == "version is archived"

    for path, body in (
        (f"/dags/{dag_id}/trigger", {}),
        (f"/dags/{dag_id}/debug", {}),
        (f"/dags/{dag_id}/dry-run", {}),
    ):
        fallback = client.post(path, json=body)
        assert fallback.status_code == 201, fallback.text
        assert fallback.json()["dag_version_id"] == second_id
    fallback_try = client.post(f"/dags/{dag_id}/try-run", json={"node_id": "write"})
    assert fallback_try.status_code == 201, fallback_try.text
    assert fallback_try.json()["dag_version_id"] != first_id
    try_audits = [
        row
        for row in client.get("/audits").json()["items"]
        if row["resource_id"] == str(fallback_try.json()["id"]) and row["action"] == "trigger"
    ]
    assert try_audits[0]["detail"]["source_dag_version_id"] == second_id

    formal_id = formal.json()["id"]
    history = client.get(f"/dags/{dag_id}/runs")
    assert history.status_code == 200, history.text
    assert formal_id in {row["id"] for row in history.json()["items"]}
    assert formal_id in {row["id"] for row in client.get("/runs").json()["items"]}
    detail = client.get(f"/runs/{formal_id}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["dag_version_id"] == first_id
    debug_ids = {row["id"] for row in client.get(f"/dags/{dag_id}/debug-runs").json()["items"]}
    assert debugged.json()["id"] in debug_ids
    assert tried.json()["id"] in debug_ids
    dry_ids = {row["id"] for row in client.get(f"/dags/{dag_id}/dry-runs").json()["items"]}
    assert dried.json()["id"] in dry_ids

    third = client.post(f"/dags/{dag_id}/versions", json={"definition": _bash("echo v3")})
    assert third.status_code == 201, third.text
    assert third.json()["version"] > 2
    visible = client.get(f"/dags/{dag_id}/versions").json()
    assert [row["id"] for row in visible] == [third.json()["id"], second_id, first_id]
    assert [row["archived"] for row in visible] == [False, False, True]


def test_archive_rejects_the_latest_version(client):
    dag_id = _dag(client, "archive-latest", concurrency=2)
    first = client.post(f"/dags/{dag_id}/versions", json={"definition": _bash("echo v1")})
    assert first.status_code == 201, first.text
    only = client.post(f"/dags/{dag_id}/versions/{first.json()['id']}/archive")
    assert only.status_code == 400, only.text
    assert only.json()["detail"] == "The active version cannot be archived."
    assert [row["id"] for row in client.get(f"/dags/{dag_id}/versions").json()] == [first.json()["id"]]

    second = client.post(f"/dags/{dag_id}/versions", json={"definition": _bash("echo v2")})
    third = client.post(f"/dags/{dag_id}/versions", json={"definition": _bash("echo v3")})
    assert second.status_code == 201, second.text
    assert third.status_code == 201, third.text
    kept = client.post(f"/dags/{dag_id}/trigger", json={"dag_version_id": third.json()["id"]})
    assert kept.status_code == 201, kept.text

    refused = client.post(f"/dags/{dag_id}/versions/{third.json()['id']}/archive")
    assert refused.status_code == 400, refused.text
    assert refused.json()["detail"] == "The active version cannot be archived."
    listed = client.get(f"/dags/{dag_id}/versions").json()
    assert [row["id"] for row in listed] == [
        third.json()["id"],
        second.json()["id"],
        first.json()["id"],
    ]
    assert all(row["archived"] is False for row in listed)
    still_selectable = client.post(
        f"/dags/{dag_id}/trigger",
        json={"dag_version_id": third.json()["id"]},
    )
    assert still_selectable.status_code == 201, still_selectable.text

    older = client.post(f"/dags/{dag_id}/versions/{first.json()['id']}/archive")
    middle = client.post(f"/dags/{dag_id}/versions/{second.json()['id']}/archive")
    assert older.status_code == 200, older.text
    assert middle.status_code == 200, middle.text
    assert older.json()["archived"] is True
    assert middle.json()["archived"] is True
    still_latest = client.post(f"/dags/{dag_id}/versions/{third.json()['id']}/archive")
    assert still_latest.status_code == 400, still_latest.text
    assert still_latest.json()["detail"] == "The active version cannot be archived."
    listed_after = client.get(f"/dags/{dag_id}/versions").json()
    assert [row["id"] for row in listed_after] == [
        third.json()["id"],
        second.json()["id"],
        first.json()["id"],
    ]
    assert [row["archived"] for row in listed_after] == [False, True, True]
    detail = client.get(f"/runs/{kept.json()['id']}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["dag_version_id"] == third.json()["id"]

    debugged = client.post(f"/dags/{dag_id}/debug", json={"definition": _bash("echo draft")})
    assert debugged.status_code == 201, debugged.text
    assert debugged.json()["dag_version_id"] != third.json()["id"]
    hidden_by_snapshot = client.post(f"/dags/{dag_id}/versions/{third.json()['id']}/archive")
    assert hidden_by_snapshot.status_code == 400, hidden_by_snapshot.text
    assert hidden_by_snapshot.json()["detail"] == "The active version cannot be archived."
    still_listed = client.get(f"/dags/{dag_id}/versions").json()
    assert [row["id"] for row in still_listed] == [
        third.json()["id"],
        second.json()["id"],
        first.json()["id"],
    ]
    assert [row["archived"] for row in still_listed] == [False, True, True]


def test_archive_rejects_missing_foreign_and_unpublished_versions(client):
    dag_id = _dag(client, "archive-guards")
    other = _dag(client, "archive-other")
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": _bash("echo v1")})
    foreign = client.post(f"/dags/{other}/versions", json={"definition": _bash("echo other")})
    assert published.status_code == 201, published.text
    assert foreign.status_code == 201, foreign.text
    debugged = client.post(
        f"/dags/{dag_id}/debug",
        json={"definition": _bash("echo draft")},
    )
    assert debugged.status_code == 201, debugged.text
    snapshot_id = debugged.json()["dag_version_id"]

    missing_dag = client.post(f"/dags/999/versions/{published.json()['id']}/archive")
    assert missing_dag.status_code == 404
    assert missing_dag.json()["detail"] == "dag not found"
    missing_version = client.post(f"/dags/{dag_id}/versions/999999/archive")
    assert missing_version.status_code == 404
    assert missing_version.json()["detail"] == "version not found"
    wrong_dag = client.post(f"/dags/{dag_id}/versions/{foreign.json()['id']}/archive")
    assert wrong_dag.status_code == 404
    assert wrong_dag.json()["detail"] == "version not found"
    unpublished = client.post(f"/dags/{dag_id}/versions/{snapshot_id}/archive")
    assert unpublished.status_code == 400
    assert unpublished.json()["detail"] == (
        "This version is not published and cannot be run formally. You can debug or dry-run it."
    )
    assert [row["id"] for row in client.get(f"/dags/{dag_id}/versions").json()] == [published.json()["id"]]
    assert client.post(f"/dags/{dag_id}/versions/{published.json()['id']}/unarchive").status_code == 404


def test_version_detail_returns_one_snapshot_and_enforces_task_view(client):
    from tests.rbac_helpers import create_local_user, grant_task_acl, login

    dag_id = _dag(client, "version-detail")
    first_definition = _bash("echo v1")
    second_definition = _bash("echo v2")
    first = client.post(f"/dags/{dag_id}/versions", json={"definition": first_definition})
    second = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": second_definition, "set_active": False},
    )
    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text
    first_id = first.json()["id"]
    second_id = second.json()["id"]

    detail = client.get(f"/dags/{dag_id}/versions/{first_id}")
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert set(body) == {
        "id",
        "version",
        "is_active",
        "archived",
        "created_at",
        "created_by",
        "definition",
    }
    assert body["id"] == first_id
    assert body["version"] == 1
    assert body["is_active"] is True
    assert body["archived"] is False
    assert body["created_by"] is None
    assert isinstance(body["created_at"], str) and body["created_at"]
    assert body["definition"] == first_definition

    archived = client.post(f"/dags/{dag_id}/versions/{second_id}/archive")
    assert archived.status_code == 200, archived.text
    second_detail = client.get(f"/dags/{dag_id}/versions/{second_id}")
    assert second_detail.status_code == 200, second_detail.text
    assert second_detail.json()["is_active"] is False
    assert second_detail.json()["archived"] is True
    assert second_detail.json()["definition"] == second_definition

    # A debug snapshot is not a published version and stays hidden.
    debugged = client.post(
        f"/dags/{dag_id}/debug",
        json={"definition": _bash("echo debug")},
    )
    assert debugged.status_code == 201, debugged.text
    snapshot_id = debugged.json()["dag_version_id"]
    hidden = client.get(f"/dags/{dag_id}/versions/{snapshot_id}")
    assert hidden.status_code == 404, hidden.text
    assert hidden.json()["detail"] == "version not found"
    assert client.get(f"/dags/{dag_id}/versions/999999").status_code == 404
    other = _dag(client, "version-detail-other")
    foreign = client.get(f"/dags/{other}/versions/{first_id}")
    assert foreign.status_code == 404, foreign.text
    assert foreign.json()["detail"] == "version not found"
    assert client.get("/dags/999/versions/1").status_code == 404

    # Viewers without task.view_dag read version metadata and draft shell but
    # never the graph definition, and still cannot write the draft.
    create_local_user(client, "diff-viewer")
    grant_task_acl(client, dag_id, "diff-viewer", "Viewer")
    viewer_headers = login(client, "diff-viewer")
    viewer_detail = client.get(f"/dags/{dag_id}/versions/{first_id}", headers=viewer_headers)
    assert viewer_detail.status_code == 200, viewer_detail.text
    assert "definition" not in viewer_detail.json()
    assert viewer_detail.json()["id"] == first_id
    assert viewer_detail.json()["version"] == 1
    saved = client.put(f"/dags/{dag_id}/draft", json={"definition": _bash("echo draft")})
    assert saved.status_code == 200, saved.text
    viewer_draft = client.get(f"/dags/{dag_id}/draft", headers=viewer_headers)
    assert viewer_draft.status_code == 200, viewer_draft.text
    assert "definition" not in viewer_draft.json()
    viewer_write = client.put(
        f"/dags/{dag_id}/draft",
        headers=viewer_headers,
        json={"definition": _bash("echo viewer edit")},
    )
    assert viewer_write.status_code == 403, viewer_write.text

    # An authenticated user without a grant gets 403, not 404.
    create_local_user(client, "diff-outsider")
    outsider_headers = login(client, "diff-outsider")
    denied = client.get(f"/dags/{dag_id}/versions/{first_id}", headers=outsider_headers)
    assert denied.status_code == 403, denied.text
    assert denied.json()["detail"] == "forbidden"
    denied_draft = client.get(f"/dags/{dag_id}/draft", headers=outsider_headers)
    assert denied_draft.status_code == 403, denied_draft.text


def test_viewer_cannot_archive_a_version(client):
    from tests.rbac_helpers import create_local_user, grant_task_acl, login

    dag_id = _dag(client, "archive-role")
    first = client.post(f"/dags/{dag_id}/versions", json={"definition": _bash("echo v1")})
    second = client.post(f"/dags/{dag_id}/versions", json={"definition": _bash("echo v2")})
    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text

    create_local_user(client, "ops")
    grant_task_acl(client, dag_id, "ops", "Viewer")
    ops_headers = login(client, "ops")

    denied = client.post(
        f"/dags/{dag_id}/versions/{first.json()['id']}/archive",
        headers=ops_headers,
    )
    assert denied.status_code == 403
    listed = client.get(f"/dags/{dag_id}/versions", headers=ops_headers)
    assert listed.status_code == 200, listed.text
    assert [row["id"] for row in listed.json()] == [
        second.json()["id"],
        first.json()["id"],
    ]

    archived = client.post(f"/dags/{dag_id}/versions/{first.json()['id']}/archive")
    assert archived.status_code == 200, archived.text
    assert archived.json()["archived"] is True
    chosen = client.post(
        f"/dags/{dag_id}/trigger",
        json={"dag_version_id": first.json()["id"]},
    )
    assert chosen.status_code == 400
    assert chosen.json()["detail"] == "version is archived"
