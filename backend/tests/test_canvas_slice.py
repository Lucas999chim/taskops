"""Start node, empty publish, unpublished formal runs, and debug history."""

from __future__ import annotations

import pytest

from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.graph import is_empty_graph
from app.services.ldap_auth import set_directory
from app.services.lifecycle import utcnow
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

BASH = {
    "nodes": [{"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "true"}}],
    "edges": [],
}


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


def test_empty_shapes():
    assert is_empty_graph({"nodes": [], "edges": []}) is True
    assert is_empty_graph({"nodes": [{"id": "start", "display_name": "start", "operator": "start"}], "edges": []}) is False
    assert is_empty_graph({"nodes": [{"id": "a", "display_name": "a"}], "edges": []}) is False
    assert is_empty_graph(BASH) is False


def test_unpublished_task_debug_is_separate_from_formal_history(client):
    dag_id = _dag(client, "draft")
    refused = client.post(f"/dags/{dag_id}/trigger", json={})
    assert refused.status_code == 400
    assert refused.json()["detail"] == "This task is unpublished. You can only edit, debug, and dry-run it."
    assert client.get(f"/dags/{dag_id}").json()["published"] is False

    empty = client.post(f"/dags/{dag_id}/debug", json={"definition": {"nodes": [], "edges": []}})
    assert empty.status_code == 400
    assert empty.json()["detail"] == "empty graph"
    assert client.get(f"/dags/{dag_id}/debug-runs").json()["items"] == []
    assert client.get(f"/dags/{dag_id}/runs").json()["items"] == []

    debugged = client.post(f"/dags/{dag_id}/debug", json={"definition": BASH})
    assert debugged.status_code == 201, debugged.text
    debug_id = debugged.json()["id"]
    assert debugged.json()["debug"] is True
    assert client.get(f"/dags/{dag_id}").json()["published"] is False
    assert client.get(f"/dags/{dag_id}/runs").json()["items"] == []
    assert [row["id"] for row in client.get(f"/dags/{dag_id}/debug-runs").json()["items"]] == [debug_id]
    assert debug_id not in {row["id"] for row in client.get("/runs").json()["items"]}

    published = client.post(f"/dags/{dag_id}/versions", json={"definition": BASH})
    assert published.status_code == 201, published.text
    formal = client.post(f"/dags/{dag_id}/trigger", json={})
    assert formal.status_code == 201, formal.text
    formal_id = formal.json()["id"]
    assert formal.json()["debug"] is False
    assert client.get(f"/dags/{dag_id}").json()["published"] is True
    assert [row["id"] for row in client.get(f"/dags/{dag_id}/runs").json()["items"]] == [formal_id]
    assert [row["id"] for row in client.get(f"/dags/{dag_id}/debug-runs").json()["items"]] == [debug_id]
    listed = {row["id"] for row in client.get("/runs").json()["items"]}
    assert formal_id in listed
    assert debug_id not in listed
    detail = client.get(f"/runs/{formal_id}").json()
    assert detail["dag_name"] == "draft"


def test_debug_does_not_count_toward_concurrency(client):
    dag_id = _dag(client, "serial", concurrency=1)
    assert client.post(f"/dags/{dag_id}/versions", json={"definition": BASH}).status_code == 201
    first = client.post(f"/dags/{dag_id}/trigger", json={})
    assert first.status_code == 201, first.text
    debugged = client.post(f"/dags/{dag_id}/debug", json={"definition": BASH})
    assert debugged.status_code == 201, debugged.text
    second = client.post(f"/dags/{dag_id}/trigger", json={})
    assert second.status_code == 409
    assert second.json()["detail"]["holder"]["run_id"] == first.json()["id"]


def test_viewer_cannot_debug(client):
    set_directory(FakeDirectory({"view": ("secret", ["readers"])}))
    assert client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"}).status_code == 201
    assert client.post("/login-whitelist", json={"username": "view"}).status_code == 201
    dag_id = _dag(client, "hidden")
    logged_in = client.post("/auth/login", json={"username": "view", "password": "secret"})
    assert logged_in.status_code == 200, logged_in.text
    denied = client.post(
        f"/dags/{dag_id}/debug",
        headers={"Authorization": f"Bearer {logged_in.json()['token']}"},
        json={"definition": BASH},
    )
    assert denied.status_code == 403


def test_start_node_runs_before_downstream(client, tmp_path):
    marker = tmp_path / "ran"
    side = tmp_path / "side"
    dag_id = _dag(client, "begun")
    definition = {
        "nodes": [
            {"id": "work", "display_name": "work", "operator": "bash", "config": {"command": f"echo ran > {marker}"}},
            {"id": "start", "display_name": "start", "operator": "start", "config": {}},
            {"id": "side", "display_name": "side", "operator": "bash", "config": {"command": f"echo side > {side}"}},
        ],
        "edges": [{"source": "start", "target": "work"}],
    }
    assert client.post(f"/dags/{dag_id}/versions", json={"definition": definition}).status_code == 201
    run_id = client.post(f"/dags/{dag_id}/trigger", json={}).json()["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    node_rows = [row for row in body["attempts"] if row["node_id"]]
    assert node_rows[0]["node_id"] == "start"
    assert node_rows[0]["status"] == "success"
    assert node_rows[0]["operator"] == "start"
    work = next(row for row in node_rows if row["node_id"] == "work")
    assert work["status"] == "success"
    assert node_rows.index(work) > 0
    assert marker.read_text(encoding="utf-8").strip() == "ran"
    start_log = client.get(f"/runs/{run_id}/attempts/{node_rows[0]['id']}/log").json()["content"]
    assert "start" in start_log


def test_start_with_no_downstream_succeeds_and_stays_on_the_snapshot(client):
    """Only Start, and no edges, finishes success. It does not stay queued.

    The run detail definition still contains that Start node. The Runs canvas
    draws the snapshot from this definition, so Start remains visible.
    """
    dag_id = _dag(client, "start-alone")
    definition = {
        "nodes": [
            {
                "id": "start",
                "display_name": "Start",
                "operator": "start",
                "config": {},
                "position": {"x": 40, "y": 120},
            }
        ],
        "edges": [],
    }
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert published.status_code == 201, published.text
    queued = client.post(f"/dags/{dag_id}/trigger", json={})
    assert queued.status_code == 201, queued.text
    assert queued.json()["status"] == "queued"
    run_id = queued.json()["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    assert body["finished_at"] is not None
    assert body["definition"]["nodes"] == definition["nodes"]
    assert body["definition"]["edges"] == []
    node_rows = [row for row in body["attempts"] if row["node_id"]]
    assert [(row["node_id"], row["status"], row["operator"]) for row in node_rows] == [
        ("start", "success", "start")
    ]
    assert run_id in {row["id"] for row in client.get("/runs").json()["items"]}

    debugged = client.post(f"/dags/{dag_id}/debug", json={"definition": definition})
    assert debugged.status_code == 201, debugged.text
    assert debugged.json()["status"] == "success"
    assert debugged.json()["debug"] is True
    assert debugged.json()["definition"]["nodes"][0]["operator"] == "start"

    dried = client.post(f"/dags/{dag_id}/dry-run", json={"definition": definition})
    assert dried.status_code == 201, dried.text
    assert dried.json()["status"] == "success"
    assert dried.json()["dry_run"] is True
    assert [row["node_id"] for row in dried.json()["attempts"] if row["node_id"]] == ["start"]


def test_design_debug_and_dry_run_execute_without_the_worker(client, tmp_path):
    """Design debug and dry-run leave queued in the request. Formal trigger does not."""
    marker = tmp_path / "debug-now"
    dag_id = _dag(client, "on-demand")
    definition = {
        "nodes": [
            {
                "id": "work",
                "display_name": "work",
                "operator": "bash",
                "config": {"command": f"echo ran > {marker}"},
            }
        ],
        "edges": [],
    }
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert published.status_code == 201, published.text
    formal = client.post(f"/dags/{dag_id}/trigger", json={})
    assert formal.status_code == 201, formal.text
    assert formal.json()["status"] == "queued"

    debugged = client.post(
        f"/dags/{dag_id}/debug",
        json={"dag_version_id": formal.json()["dag_version_id"]},
    )
    assert debugged.status_code == 201, debugged.text
    assert debugged.json()["status"] != "queued"
    assert debugged.json()["debug"] is True
    assert marker.read_text(encoding="utf-8").strip() == "ran"
    marker.unlink()

    dried = client.post(f"/dags/{dag_id}/dry-run", json={"definition": definition})
    assert dried.status_code == 201, dried.text
    assert dried.json()["status"] != "queued"
    assert dried.json()["dry_run"] is True
    assert not marker.exists()

    assert client.get(f"/runs/{formal.json()['id']}").json()["status"] == "queued"
    assert poll_once() == formal.json()["id"]
    assert client.get(f"/runs/{formal.json()['id']}").json()["status"] == "success"


def test_empty_run_fails_instead_of_staying_running(client):
    with get_session_factory()() as session:
        dag = Dag(name="legacy-empty", concurrency=1, pass_output_to_downstream=False)
        session.add(dag)
        session.flush()
        version = DagVersion(
            dag_id=dag.id,
            version=1,
            definition={"nodes": [], "edges": []},
            published=True,
        )
        session.add(version)
        session.flush()
        run = Run(
            dag_id=dag.id,
            dag_version_id=version.id,
            status=RunStatus.QUEUED,
            triggered_by="local-admin",
            created_at=utcnow(),
            debug=False,
        )
        session.add(run)
        session.flush()
        session.add(
            Attempt(
                run_id=run.id,
                node_id=None,
                attempt_number=1,
                status=RunStatus.QUEUED,
                created_at=utcnow(),
            )
        )
        session.commit()
        run_id = run.id

    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    assert body["finished_at"] is not None
    log = client.get(f"/runs/{run_id}/attempts/{body['attempts'][0]['id']}/log").json()
    assert "empty graph: no nodes to run" in log["content"]
