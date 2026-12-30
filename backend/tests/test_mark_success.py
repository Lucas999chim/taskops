"""Mark Success: two levels, state-only overrides, audit, and run finalization."""

from __future__ import annotations

import pytest

from app.services.job_claim import claim_next_job
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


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


def _placeholder(body: dict) -> dict:
    rows = [row for row in body["attempts"] if row["node_id"] is None]
    assert rows, "missing run-level placeholder attempt"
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


def _latest_mark_audit(client) -> dict:
    audits = client.get("/audits").json()["items"]
    return next(item for item in audits if item["action"] == "mark_success")


def test_mark_node_success_is_state_only_and_keeps_downstream(client):
    dag_id = _dag(client, "state only", _graph("exit 1", "true"))
    failed = _run(client, dag_id)
    assert failed["status"] == "failed"
    before_a = _attempt(failed, "a")
    before_b = _attempt(failed, "b")
    before_start = _attempt(failed, "start")
    assert before_a["status"] == "failed"
    assert before_b["status"] == "cancelled"

    marked = client.post(f"/runs/{failed['id']}/nodes/a/mark-success")
    assert marked.status_code == 200, marked.text
    body = marked.json()
    assert body["status"] == "failed"
    marked_attempt = _attempt(body, "a")
    assert marked_attempt["status"] == "success"
    assert marked_attempt["read_only"] is True
    assert marked_attempt["marked_success_by"] == "local-admin"
    assert marked_attempt["marked_success_at"] is not None
    assert body["marked_success_by"] is None
    assert body["marked_success_at"] is None
    assert body["manual_marks"]["is_marked_success"] is True
    assert body["manual_marks"]["scope"] == "nodes"
    assert body["manual_marks"]["marked_nodes_count"] == 1
    assert body["manual_marks"]["actors"] == ["local-admin"]
    assert body["manual_marks"]["latest_marked_at"] == marked_attempt["marked_success_at"]
    assert body["manual_marks"]["nodes"] == [
        {
            "node_id": "a",
            "marked_by": "local-admin",
            "marked_at": marked_attempt["marked_success_at"],
        }
    ]

    # Downstream keeps its existing attempt: nothing is queued or dispatched.
    after_b = _attempt(body, "b")
    assert after_b["id"] == before_b["id"]
    assert after_b["status"] == "cancelled"
    assert _placeholder(body)["status"] == "failed"
    assert not [row for row in body["attempts"] if row["status"] == "queued"]

    detail = _latest_mark_audit(client)["detail"]
    assert detail["scope"] == "node"
    assert detail["node_id"] == "a"
    assert detail["previous_status"] == "failed"
    assert detail["status"] == "failed"
    assert detail["previous_attempt_id"] == before_a["id"]
    assert detail["marked_attempt_id"] == before_a["id"]
    # Only the target attempt was frozen; the successful sibling start row is
    # untouched, which is the accuracy fix from the PR #93 QA report.
    assert detail["frozen_attempt_ids"] == [before_a["id"]]
    assert before_start["id"] not in detail["frozen_attempt_ids"]
    assert detail["dispatched_node_ids"] == []
    assert detail["placeholder_attempt_ids"] == []


def test_mark_node_success_finishes_the_run_when_every_node_succeeded(client):
    dag_id = _dag(client, "last failure", _two_node_graph("exit 1"))
    failed = _run(client, dag_id)
    assert failed["status"] == "failed"
    placeholder_before = _placeholder(failed)
    assert placeholder_before["status"] == "failed"

    marked = client.post(f"/runs/{failed['id']}/nodes/a/mark-success")
    assert marked.status_code == 200, marked.text
    body = marked.json()
    assert body["status"] == "success"
    assert _attempt(body, "a")["status"] == "success"
    assert _attempt(body, "a")["read_only"] is True
    placeholder_after = _placeholder(body)
    assert placeholder_after["id"] == placeholder_before["id"]
    assert placeholder_after["status"] == "success"
    assert placeholder_after["read_only"] is True
    assert placeholder_after["marked_success_by"] is None
    assert body["marked_success_by"] is None
    assert body["manual_marks"]["scope"] == "nodes"
    assert body["manual_marks"]["actors"] == ["local-admin"]

    detail = _latest_mark_audit(client)["detail"]
    assert detail["status"] == "success"
    assert detail["frozen_attempt_ids"] == [_attempt(body, "a")["id"]]
    assert detail["placeholder_attempt_ids"] == [placeholder_before["id"]]


def test_mark_node_success_keeps_a_cancelled_run_cancelled(client):
    dag_id = _dag(client, "cancelled state", _graph("true"))
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    assert cancelled.json()["status"] == "cancelled"

    marked = client.post(f"/runs/{run_id}/nodes/a/mark-success")
    assert marked.status_code == 200, marked.text
    body = marked.json()
    assert body["status"] == "cancelled"
    assert _attempt(body, "a")["status"] == "success"
    assert _placeholder(body)["status"] == "cancelled"


def test_mark_node_success_freezes_older_retry_rows(client):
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

    detail = _latest_mark_audit(client)["detail"]
    assert detail["frozen_attempt_ids"] == [row["id"] for row in rows]


def test_mark_node_success_does_not_need_a_free_concurrency_slot(client):
    dag_id = _dag(client, "mark slot", _two_node_graph("exit 1"))
    failed = _run(client, dag_id)
    assert failed["status"] == "failed"

    occupant = client.post(f"/dags/{dag_id}/trigger", json={})
    assert occupant.status_code == 201, occupant.text
    assert claim_next_job() == occupant.json()["id"]

    marked = client.post(f"/runs/{failed['id']}/nodes/a/mark-success")
    assert marked.status_code == 200, marked.text
    assert marked.json()["status"] == "success"


def test_mark_node_success_requires_task_mark_success(client):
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


def test_mark_node_success_refuses_queued_running_debug_and_bad_targets(client):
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


def test_mark_run_success_marks_only_the_run_and_preserves_node_states(client):
    dag_id = _dag(client, "run level", _graph("exit 1", "true"))
    failed = _run(client, dag_id)
    assert failed["status"] == "failed"
    assert _attempt(failed, "a")["status"] == "failed"
    assert _attempt(failed, "b")["status"] == "cancelled"
    before_a = _attempt(failed, "a")
    before_b = _attempt(failed, "b")
    before_start = _attempt(failed, "start")
    placeholder_before = _placeholder(failed)
    assert placeholder_before["status"] == "failed"

    marked = client.post(f"/runs/{failed['id']}/mark-success")
    assert marked.status_code == 200, marked.text
    body = marked.json()
    assert body["status"] == "success"
    assert body["marked_success_by"] == "local-admin"
    assert body["marked_success_at"] is not None

    # Every node attempt keeps its real status, timing, and mark metadata.
    after_start = _attempt(body, "start")
    after_a = _attempt(body, "a")
    after_b = _attempt(body, "b")
    assert after_start["status"] == "success"
    assert after_start["marked_success_by"] is None
    assert after_a["id"] == before_a["id"]
    assert after_a["status"] == "failed"
    assert after_a["read_only"] is False
    assert after_a["started_at"] == before_a["started_at"]
    assert after_a["finished_at"] == before_a["finished_at"]
    assert after_a["marked_success_by"] is None
    assert after_a["marked_success_at"] is None
    assert after_b["id"] == before_b["id"]
    assert after_b["status"] == "cancelled"
    assert after_b["read_only"] is False
    assert after_b["marked_success_by"] is None
    assert after_b["marked_success_at"] is None

    placeholder_after = _placeholder(body)
    assert placeholder_after["id"] == placeholder_before["id"]
    assert placeholder_after["status"] == "success"
    assert placeholder_after["read_only"] is True
    assert not [row for row in body["attempts"] if row["status"] == "queued"]

    assert body["manual_marks"] == {
        "is_marked_success": True,
        "scope": "run",
        "marked_nodes_count": 0,
        "actors": ["local-admin"],
        "latest_marked_at": body["marked_success_at"],
        "nodes": [],
    }

    detail = _latest_mark_audit(client)["detail"]
    assert detail["scope"] == "run"
    assert detail["previous_status"] == "failed"
    assert detail["status"] == "success"
    assert detail["marked_node_ids"] == []
    assert detail["preserved_node_statuses"] == {
        "cancelled": 1,
        "failed": 1,
        "success": 1,
    }
    assert before_a["id"] in detail["unchanged_node_attempt_ids"]
    assert before_b["id"] in detail["unchanged_node_attempt_ids"]
    assert before_start["id"] in detail["unchanged_node_attempt_ids"]
    assert detail["dispatched_node_ids"] == []
    assert placeholder_before["id"] in detail["frozen_attempt_ids"]
    assert detail["placeholder_attempt_ids"] == [placeholder_before["id"]]

    # Nothing was queued for the worker; the mark is purely state.
    assert poll_once() is None


def test_mark_node_success_still_works_after_mark_run_success(client):
    dag_id = _dag(client, "run then node", _graph("exit 1", "true"))
    failed = _run(client, dag_id)
    marked_run = client.post(f"/runs/{failed['id']}/mark-success")
    assert marked_run.status_code == 200, marked_run.text

    marked_node = client.post(f"/runs/{failed['id']}/nodes/a/mark-success")
    assert marked_node.status_code == 200, marked_node.text
    body = marked_node.json()
    assert body["status"] == "success"
    node = _attempt(body, "a")
    assert node["status"] == "success"
    assert node["read_only"] is True
    assert node["marked_success_by"] == "local-admin"
    assert node["marked_success_at"] is not None
    assert _attempt(body, "b")["status"] == "cancelled"
    assert body["marked_success_by"] == "local-admin"
    assert body["manual_marks"]["scope"] == "both"
    assert body["manual_marks"]["marked_nodes_count"] == 1
    assert body["manual_marks"]["actors"] == ["local-admin"]
    assert [row["node_id"] for row in body["manual_marks"]["nodes"]] == ["a"]


def test_mark_run_success_requires_task_mark_success(client):
    from tests.rbac_helpers import create_local_user, grant_task_acl, login

    dag_id = _dag(client, "run rbac", _two_node_graph("exit 1"))
    failed = _run(client, dag_id)
    create_local_user(client, "run-viewer")
    grant_task_acl(client, dag_id, "run-viewer", "Viewer")
    headers = login(client, "run-viewer")
    denied = client.post(f"/runs/{failed['id']}/mark-success", headers=headers)
    assert denied.status_code == 403
    assert client.get(f"/runs/{failed['id']}", headers=headers).json()["status"] == "failed"


def test_mark_run_success_refuses_queued_running_debug_success_and_missing(client):
    dag_id = _dag(client, "run refusals", _two_node_graph("exit 1"))
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    run_id = triggered.json()["id"]
    queued = client.post(f"/runs/{run_id}/mark-success")
    assert queued.status_code == 409
    assert queued.json()["detail"]["reason"] == "mark_success_refused_while_queued_or_running"

    assert claim_next_job() == run_id
    running = client.post(f"/runs/{run_id}/mark-success")
    assert running.status_code == 409

    debug = client.post(f"/dags/{dag_id}/debug", json={})
    assert debug.status_code == 201, debug.text
    rejected = client.post(f"/runs/{debug.json()['id']}/mark-success")
    assert rejected.status_code == 400
    assert rejected.json()["detail"]["reason"] == "mark_success_requires_formal_run"

    finished = client.post(f"/runs/{run_id}/complete", json={"status": "failed"})
    assert finished.status_code == 200, finished.text
    marked = client.post(f"/runs/{run_id}/mark-success")
    assert marked.status_code == 200, marked.text
    assert marked.json()["status"] == "success"
    again = client.post(f"/runs/{run_id}/mark-success")
    assert again.status_code == 400
    assert again.json()["detail"]["reason"] == "run_already_succeeded"

    missing = client.post("/runs/999999/mark-success")
    assert missing.status_code == 404


def test_mark_run_success_after_node_mark_keeps_existing_node_mark(client):
    dag_id = _dag(client, "node then run", _graph("exit 1", "true"))
    failed = _run(client, dag_id)
    marked_node = client.post(f"/runs/{failed['id']}/nodes/a/mark-success")
    assert marked_node.status_code == 200, marked_node.text
    assert marked_node.json()["status"] == "failed"
    node_at = _attempt(marked_node.json(), "a")["marked_success_at"]

    marked_run = client.post(f"/runs/{failed['id']}/mark-success")
    assert marked_run.status_code == 200, marked_run.text
    body = marked_run.json()
    assert body["status"] == "success"
    assert body["marked_success_by"] == "local-admin"
    assert _attempt(body, "a")["status"] == "success"
    assert _attempt(body, "a")["marked_success_by"] == "local-admin"
    assert _attempt(body, "a")["marked_success_at"] == node_at
    assert _attempt(body, "b")["status"] == "cancelled"
    assert _attempt(body, "b")["marked_success_by"] is None
    assert body["manual_marks"]["scope"] == "both"
    assert body["manual_marks"]["marked_nodes_count"] == 1
    assert body["manual_marks"]["actors"] == ["local-admin"]
