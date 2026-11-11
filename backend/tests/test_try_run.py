"""Single-node try-run and DagVersion choice for formal, debug, and try-run."""

from __future__ import annotations

from app.database import get_session_factory
from app.models.dag_version import DagVersion
from app.services.ldap_auth import set_directory
from app.worker import poll_once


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


def _publish(client, dag_id: int, definition: dict) -> dict:
    created = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert created.status_code == 201, created.text
    return created.json()


def _archive(version_id: int) -> None:
    with get_session_factory()() as session:
        row = session.get(DagVersion, version_id)
        assert row is not None
        row.archived = True
        session.commit()


def _bash(node_id: str, command: str) -> dict:
    return {"id": node_id, "display_name": node_id, "operator": "bash", "config": {"command": command}}


def _graph(work_command: str, other_command: str) -> dict:
    return {
        "nodes": [
            {"id": "start", "display_name": "start", "operator": "start", "config": {}},
            _bash("work", work_command),
            _bash("other", other_command),
        ],
        "edges": [
            {"source": "start", "target": "work"},
            {"source": "work", "target": "other"},
        ],
    }


def test_try_run_executes_one_operator_on_the_debug_path(client, tmp_path):
    work = tmp_path / "work.txt"
    other = tmp_path / "other"
    dag_id = _dag(client, "try-one")
    definition = _graph(f"echo ran > {work}", f"echo side > {other}")
    tried = client.post(
        f"/dags/{dag_id}/try-run",
        json={"node_id": "work", "definition": definition},
    )
    assert tried.status_code == 201, tried.text
    body = tried.json()
    assert body["debug"] is True
    assert body["try_node_id"] == "work"
    assert client.get(f"/dags/{dag_id}").json()["published"] is False
    assert client.get(f"/dags/{dag_id}/versions").json() == []

    assert poll_once() == body["id"]
    detail = client.get(f"/runs/{body['id']}").json()
    assert detail["status"] == "success"
    assert detail["try_node_id"] == "work"
    node_rows = [row for row in detail["attempts"] if row["node_id"]]
    assert [row["node_id"] for row in node_rows] == ["work"]
    assert node_rows[0]["operator"] == "bash"
    assert work.read_text(encoding="utf-8").strip() == "ran"
    assert not other.exists()
    assert [row["id"] for row in client.get(f"/dags/{dag_id}/debug-runs").json()["items"]] == [body["id"]]
    assert client.get(f"/dags/{dag_id}/runs").json()["items"] == []
    assert body["id"] not in {row["id"] for row in client.get("/runs").json()["items"]}
    audits = client.get("/audits").json()["items"]
    trigger = next(
        row
        for row in audits
        if row["action"] == "trigger" and row["resource_id"] == str(body["id"])
    )
    assert trigger["detail"]["try_run"] is True
    assert trigger["detail"]["node_id"] == "work"


def test_start_node_and_missing_node_are_refused(client):
    dag_id = _dag(client, "no-start")
    definition = _graph("true", "true")
    start = client.post(
        f"/dags/{dag_id}/try-run",
        json={"node_id": "start", "definition": definition},
    )
    assert start.status_code == 400
    assert start.json()["detail"] == "start node cannot be try-run"
    missing = client.post(
        f"/dags/{dag_id}/try-run",
        json={"node_id": "absent", "definition": definition},
    )
    assert missing.status_code == 400
    assert missing.json()["detail"] == "node not found"
    unknown = client.post(
        f"/dags/{dag_id}/try-run",
        json={
            "node_id": "nope",
            "definition": {"nodes": [{"id": "nope", "display_name": "nope", "operator": "nope"}], "edges": []},
        },
    )
    assert unknown.status_code == 400
    assert unknown.json()["detail"] == "node is not an operator"
    assert client.get(f"/dags/{dag_id}/debug-runs").json()["items"] == []


def test_try_run_does_not_count_toward_concurrency(client):
    dag_id = _dag(client, "try-serial", concurrency=1)
    definition = {"nodes": [_bash("work", "true")], "edges": []}
    _publish(client, dag_id, definition)
    first = client.post(f"/dags/{dag_id}/trigger", json={})
    assert first.status_code == 201, first.text
    tried = client.post(
        f"/dags/{dag_id}/try-run",
        json={"node_id": "work", "definition": definition},
    )
    assert tried.status_code == 201, tried.text
    assert tried.json()["debug"] is True
    second = client.post(f"/dags/{dag_id}/trigger", json={})
    assert second.status_code == 409
    assert second.json()["detail"]["holder"]["run_id"] == first.json()["id"]


def test_operator_cannot_try_run_and_viewer_cannot_list_versions(client):
    set_directory(
        FakeDirectory(
            {
                "ops": ("secret", ["runners"]),
                "view": ("secret", ["readers"]),
            }
        )
    )
    assert client.post("/role-mappings", json={"ldap_group": "runners", "role": "operator"}).status_code == 201
    assert client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"}).status_code == 201
    for username in ("ops", "view"):
        assert client.post("/login-whitelist", json={"username": username}).status_code == 201
    dag_id = _dag(client, "roles")
    published = _publish(client, dag_id, {"nodes": [_bash("work", "true")], "edges": []})
    operator = client.post("/auth/login", json={"username": "ops", "password": "secret"})
    viewer = client.post("/auth/login", json={"username": "view", "password": "secret"})
    assert operator.status_code == 200, operator.text
    assert viewer.status_code == 200, viewer.text
    ops_headers = {"Authorization": f"Bearer {operator.json()['token']}"}
    view_headers = {"Authorization": f"Bearer {viewer.json()['token']}"}

    denied = client.post(
        f"/dags/{dag_id}/try-run",
        headers=ops_headers,
        json={"node_id": "work"},
    )
    assert denied.status_code == 403
    listed = client.get(f"/dags/{dag_id}/versions", headers=ops_headers)
    assert listed.status_code == 200, listed.text
    assert [row["id"] for row in listed.json()] == [published["id"]]
    assert client.get(f"/dags/{dag_id}/versions", headers=view_headers).status_code == 403


def test_trigger_chooses_version_and_skips_archived(client, tmp_path):
    older = tmp_path / "older"
    newer = tmp_path / "newer"
    dag_id = _dag(client, "versions")
    first = _publish(client, dag_id, {"nodes": [_bash("work", f"echo v1 > {older}")], "edges": []})
    second = _publish(client, dag_id, {"nodes": [_bash("work", f"echo v2 > {newer}")], "edges": []})
    listed = client.get(f"/dags/{dag_id}/versions")
    assert [row["version"] for row in listed.json()] == [2, 1]
    assert all(row["archived"] is False for row in listed.json())

    latest = client.post(f"/dags/{dag_id}/trigger", json={})
    assert latest.status_code == 201, latest.text
    assert latest.json()["dag_version_id"] == second["id"]
    assert poll_once() == latest.json()["id"]
    assert newer.read_text(encoding="utf-8").strip() == "v2"
    assert not older.exists()

    chosen = client.post(f"/dags/{dag_id}/trigger", json={"dag_version_id": first["id"]})
    assert chosen.status_code == 201, chosen.text
    assert chosen.json()["dag_version_id"] == first["id"]
    assert poll_once() == chosen.json()["id"]
    assert older.read_text(encoding="utf-8").strip() == "v1"

    _archive(second["id"])
    visible = client.get(f"/dags/{dag_id}/versions").json()
    assert [row["id"] for row in visible] == [second["id"], first["id"]]
    assert [row["archived"] for row in visible] == [True, False]
    assert client.get(f"/dags/{dag_id}").json()["published"] is True
    fallback = client.post(f"/dags/{dag_id}/trigger", json={})
    assert fallback.status_code == 201, fallback.text
    assert fallback.json()["dag_version_id"] == first["id"]
    archived = client.post(f"/dags/{dag_id}/trigger", json={"dag_version_id": second["id"]})
    assert archived.status_code == 400
    assert archived.json()["detail"] == "version is archived"

    _archive(first["id"])
    listed = client.get(f"/dags/{dag_id}/versions").json()
    assert [row["id"] for row in listed] == [second["id"], first["id"]]
    assert all(row["archived"] is True for row in listed)
    assert client.get(f"/dags/{dag_id}").json()["published"] is False
    refused = client.post(f"/dags/{dag_id}/trigger", json={})
    assert refused.status_code == 400
    assert refused.json()["detail"] == "This task is unpublished. You can only edit, debug, and dry-run it."


def test_debug_and_try_run_reject_archived_and_can_target_a_version(client, tmp_path):
    older = tmp_path / "debug-old"
    newer = tmp_path / "debug-new"
    tried = tmp_path / "tried"
    dag_id = _dag(client, "debug-version")
    first = _publish(client, dag_id, {"nodes": [_bash("work", f"echo old > {older}")], "edges": []})
    second = _publish(
        client,
        dag_id,
        _graph(f"echo new > {newer}", f"echo side > {tmp_path / 'side'}"),
    )
    before = [row["id"] for row in client.get(f"/dags/{dag_id}/versions").json()]

    debugged = client.post(f"/dags/{dag_id}/debug", json={"dag_version_id": first["id"]})
    assert debugged.status_code == 201, debugged.text
    assert debugged.json()["debug"] is True
    assert debugged.json()["try_node_id"] is None
    assert debugged.json()["dag_version_id"] == first["id"]
    assert debugged.json()["status"] != "queued"
    assert [row["id"] for row in client.get(f"/dags/{dag_id}/versions").json()] == before
    assert older.read_text(encoding="utf-8").strip() == "old"
    assert not newer.exists()

    default_debug = client.post(f"/dags/{dag_id}/debug", json={})
    assert default_debug.status_code == 201, default_debug.text
    assert default_debug.json()["dag_version_id"] == second["id"]
    assert default_debug.json()["status"] != "queued"
    newer.unlink()

    explicit = client.post(
        f"/dags/{dag_id}/try-run",
        json={
            "node_id": "work",
            "dag_version_id": second["id"],
            "definition": {"nodes": [_bash("work", f"echo canvas > {tried}")], "edges": []},
        },
    )
    assert explicit.status_code == 201, explicit.text
    assert explicit.json()["try_node_id"] == "work"
    assert explicit.json()["debug"] is True
    assert poll_once() == explicit.json()["id"]
    assert newer.read_text(encoding="utf-8").strip() == "new"
    assert not tried.exists()
    audits = [
        row
        for row in client.get("/audits").json()["items"]
        if row["resource_id"] == str(explicit.json()["id"]) and row["action"] == "trigger"
    ]
    assert audits[0]["detail"]["source_dag_version_id"] == second["id"]

    _archive(first["id"])
    refused_debug = client.post(f"/dags/{dag_id}/debug", json={"dag_version_id": first["id"]})
    refused_try = client.post(
        f"/dags/{dag_id}/try-run",
        json={"node_id": "work", "dag_version_id": first["id"]},
    )
    assert refused_debug.status_code == 400
    assert refused_debug.json()["detail"] == "version is archived"
    assert refused_try.status_code == 400
    assert refused_try.json()["detail"] == "version is archived"


def test_formal_trigger_rejects_unpublished_snapshot_and_foreign_version(client):
    dag_id = _dag(client, "owner")
    other = _dag(client, "other")
    published = _publish(client, other, {"nodes": [_bash("work", "true")], "edges": []})
    debugged = client.post(
        f"/dags/{dag_id}/debug",
        json={"definition": {"nodes": [_bash("work", "true")], "edges": []}},
    )
    assert debugged.status_code == 201, debugged.text
    snapshot_id = debugged.json()["dag_version_id"]
    unpublished = client.post(f"/dags/{dag_id}/trigger", json={"dag_version_id": snapshot_id})
    assert unpublished.status_code == 400
    assert unpublished.json()["detail"] == (
        "This version is not published and cannot be run formally. You can debug or dry-run it."
    )
    foreign = client.post(f"/dags/{dag_id}/trigger", json={"dag_version_id": published["id"]})
    assert foreign.status_code == 404
    assert foreign.json()["detail"] == "version not found"
    missing = client.post(f"/dags/{dag_id}/debug", json={"dag_version_id": 999999})
    assert missing.status_code == 404
    assert missing.json()["detail"] == "version not found"
