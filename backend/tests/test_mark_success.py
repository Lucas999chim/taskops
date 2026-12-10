"""Mark Success: node override, audit, downstream resume, run finalization."""

from __future__ import annotations

from app.services.job_claim import claim_next_job
from app.worker import poll_once


def _dag(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 2})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert published.status_code == 201, published.text
    return dag_id


def _run(client, dag_id: int) -> dict:
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["id"] == run_id
    return body


def _attempt(body: dict, node_id: str) -> dict:
    rows = [row for row in body["attempts"] if row["node_id"] == node_id]
    assert rows, f"missing attempt for {node_id}"
    return rows[-1]


def _graph(first: str, second: str = "true") -> dict:
    return {
        "nodes": [
            {
                "id": "start",
                "display_name": "Start",
                "operator": "start",
                "config": {},
                "position": {"x": 40, "y": 120},
            },
            {
                "id": "a",
                "display_name": "first",
                "operator": "bash",
                "config": {"command": first},
                "position": {"x": 260, "y": 120},
            },
            {
                "id": "b",
                "display_name": "second",
                "operator": "bash",
                "config": {"command": second},
                "position": {"x": 480, "y": 120},
            },
        ],
        "edges": [
            {"source": "start", "target": "a"},
            {"source": "a", "target": "b"},
        ],
    }


def _two_node_graph(command: str) -> dict:
    return {
        "nodes": [
            {
                "id": "start",
                "display_name": "Start",
                "operator": "start",
                "config": {},
                "position": {"x": 40, "y": 120},
            },
            {
                "id": "a",
                "display_name": "first",
                "operator": "bash",
                "config": {"command": command},
                "position": {"x": 260, "y": 120},
            },
        ],
        "edges": [{"source": "start", "target": "a"}],
    }


def test_mark_success_on_last_failed_node_finishes_the_run(client):
    dag_id = _dag(client, "last failure", _two_node_graph("exit 1"))
    failed = _run(client, dag_id)
    assert failed["status"] == "failed"
    assert _attempt(failed, "a")["status"] == "failed"

    marked = client.post(f"/runs/{failed['id']}/nodes/a/mark-success")
    assert marked.status_code == 200, marked.text
    body = marked.json()
    assert body["status"] == "success"
    assert _attempt(body, "a")["status"] == "success"
    assert _attempt(body, "a")["read_only"] is True

    audits = client.get("/audits").json()["items"]
    row = next(item for item in audits if item["action"] == "mark_success")
    assert row["resource_id"] == str(failed["id"])
    assert row["detail"]["node_id"] == "a"
    assert row["detail"]["previous_status"] == "failed"
    assert row["detail"]["resumed"] is False


def test_mark_success_resumes_downstream_in_the_same_run(client):
    dag_id = _dag(client, "resume", _graph("exit 1", "true"))
    failed = _run(client, dag_id)
    assert failed["status"] == "failed"
    assert _attempt(failed, "b")["status"] == "cancelled"
    previous_b = _attempt(failed, "b")["id"]

    marked = client.post(f"/runs/{failed['id']}/nodes/a/mark-success")
    assert marked.status_code == 200, marked.text
    queued = marked.json()
    assert queued["status"] == "queued"
    assert queued["started_at"] is None
    assert queued["finished_at"] is None
    assert _attempt(queued, "a")["status"] == "success"
    assert _attempt(queued, "a")["read_only"] is True
    dispatched = [row for row in queued["attempts"] if row["node_id"] == "b"]
    assert dispatched[-1]["id"] != previous_b
    assert dispatched[-1]["status"] == "queued"
    assert dispatched[-1]["read_only"] is False

    audits = client.get("/audits").json()["items"]
    row = next(item for item in audits if item["action"] == "mark_success")
    assert row["detail"]["resumed"] is True
    assert row["detail"]["dispatched_node_ids"] == ["b"]
    assert row["detail"]["dispatched_attempt_ids"] == [dispatched[-1]["id"]]

    assert poll_once() == failed["id"]
    finished = client.get(f"/runs/{failed['id']}").json()
    assert finished["status"] == "success"
    assert _attempt(finished, "b")["status"] == "success"


def test_mark_success_freezes_older_retry_rows(client):
    definition = _two_node_graph("exit 1")
    definition["nodes"][1]["config"]["max_retries"] = 2
    dag_id = _dag(client, "mark retries", definition)
    failed = _run(client, dag_id)
    assert failed["status"] == "failed"
    rows = [row for row in failed["attempts"] if row["node_id"] == "a"]
    assert [row["retry_index"] for row in rows] == [0, 1, 2]

    marked = client.post(f"/runs/{failed['id']}/nodes/a/mark-success")
    assert marked.status_code == 200, marked.text
    body = marked.json()
    assert body["status"] == "success"
    rows = [row for row in body["attempts"] if row["node_id"] == "a"]
    assert all(row["read_only"] is True for row in rows)
    assert rows[-1]["status"] == "success"
    assert rows[-1]["retry_index"] == 2


def test_mark_success_does_not_need_a_free_concurrency_slot(client):
    dag_id = _dag(client, "mark slot", _two_node_graph("exit 1"))
    failed = _run(client, dag_id)
    assert failed["status"] == "failed"

    occupant = client.post(f"/dags/{dag_id}/trigger", json={})
    assert occupant.status_code == 201, occupant.text
    assert claim_next_job() == occupant.json()["id"]

    marked = client.post(f"/runs/{failed['id']}/nodes/a/mark-success")
    assert marked.status_code == 200, marked.text
    assert marked.json()["status"] == "success"


def test_mark_success_requires_task_clear(client):
    from tests.rbac_helpers import create_local_user, grant_task_acl, login

    dag_id = _dag(client, "mark rbac", _two_node_graph("exit 1"))
    failed = _run(client, dag_id)
    create_local_user(client, "mark-viewer")
    grant_task_acl(client, dag_id, "mark-viewer", "Viewer")
    headers = login(client, "mark-viewer")
    denied = client.post(
        f"/runs/{failed['id']}/nodes/a/mark-success", headers=headers
    )
    assert denied.status_code == 403
    assert client.get(f"/runs/{failed['id']}", headers=headers).status_code == 200
    detail = client.get(f"/runs/{failed['id']}").json()
    assert _attempt(detail, "a")["status"] == "failed"


def test_mark_success_refuses_queued_running_debug_and_bad_targets(client):
    dag_id = _dag(client, "refusals", _graph("true"))
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    run_id = triggered.json()["id"]
    queued = client.post(f"/runs/{run_id}/nodes/a/mark-success")
    assert queued.status_code == 409
    assert queued.json()["detail"]["reason"] == "mark_success_refused_while_queued_or_running"

    assert claim_next_job() == run_id
    running = client.post(f"/runs/{run_id}/nodes/a/mark-success")
    assert running.status_code == 409

    debug = client.post(f"/dags/{dag_id}/debug", json={})
    assert debug.status_code == 201, debug.text
    rejected = client.post(f"/runs/{debug.json()['id']}/nodes/a/mark-success")
    assert rejected.status_code == 400
    assert rejected.json()["detail"]["reason"] == "mark_success_requires_formal_run"

    finished = client.post(f"/runs/{run_id}/complete", json={"status": "failed"})
    assert finished.status_code == 200, finished.text
    missing = client.post(f"/runs/{run_id}/nodes/missing/mark-success")
    assert missing.status_code == 404
    assert missing.json()["detail"]["reason"] == "node_not_in_graph"
