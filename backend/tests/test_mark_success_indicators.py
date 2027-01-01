"""Manual mark indicators: metadata, aggregation, clear reset, security, dashboard."""

from __future__ import annotations

import json

import pytest
from sqlalchemy import select

from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.run import CLEAR_CONFIRM_TEXT, Run, RunStatus
from app.services.lifecycle import utcnow
from app.services.job_claim import claim_queued_run
from app.worker import poll_once
from tests.rbac_helpers import create_local_user, grant_task_acl, login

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


def _secret_graph() -> dict:
    return {
        "nodes": [
            {
                "id": "secret_step",
                "display_name": "Confidential Node",
                "operator": "bash",
                "config": {"command": "exit 1"},
                "position": {"x": 40, "y": 80},
            },
            {
                "id": "after_step",
                "display_name": "Downstream Node",
                "operator": "bash",
                "config": {"command": "echo done"},
                "position": {"x": 320, "y": 80},
            },
        ],
        "edges": [{"source": "secret_step", "target": "after_step"}],
    }


def _mark_reader_headers(client, dag_id: int, *usernames: str) -> None:
    role = client.post(
        "/roles",
        json={
            "name": f"Mark Readers {dag_id}",
            "permissions": ["task.view", "task.view_dag", "task.mark_success"],
        },
    )
    assert role.status_code == 201, role.text
    for username in usernames:
        create_local_user(client, username)
        grant_task_acl(client, dag_id, username, f"Mark Readers {dag_id}")


def test_multiple_actors_on_different_nodes_keep_independent_marks_and_summary(client):
    dag_id = _dag(client, "multi actor marks", _graph("exit 1", "true"))
    failed = _run(client, dag_id)
    assert failed["status"] == "failed"
    _mark_reader_headers(client, dag_id, "mark-alice", "mark-bob")
    alice = login(client, "mark-alice")
    bob = login(client, "mark-bob")

    first = client.post(
        f"/runs/{failed['id']}/nodes/a/mark-success", headers=alice
    )
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["status"] == "failed"
    assert _attempt(body, "a")["marked_success_by"] == "mark-alice"
    assert _attempt(body, "a")["marked_success_at"] is not None
    assert _attempt(body, "b")["marked_success_by"] is None
    assert body["marked_success_by"] is None
    assert body["marked_success_at"] is None
    marks = body["manual_marks"]
    assert marks["is_marked_success"] is True
    assert marks["scope"] == "nodes"
    assert marks["marked_nodes_count"] == 1
    assert marks["actors"] == ["mark-alice"]
    assert marks["latest_marked_at"] == _attempt(body, "a")["marked_success_at"]
    assert marks["nodes"] == [
        {
            "node_id": "a",
            "marked_by": "mark-alice",
            "marked_at": _attempt(body, "a")["marked_success_at"],
        }
    ]
    alice_marked_at = _attempt(body, "a")["marked_success_at"]

    second = client.post(
        f"/runs/{failed['id']}/nodes/b/mark-success", headers=bob
    )
    assert second.status_code == 200, second.text
    body = second.json()
    # All nodes are now success, so the run succeeds without a run-level mark.
    assert body["status"] == "success"
    assert body["marked_success_by"] is None
    assert body["marked_success_at"] is None
    a_row = _attempt(body, "a")
    b_row = _attempt(body, "b")
    assert a_row["marked_success_by"] == "mark-alice"
    assert b_row["marked_success_by"] == "mark-bob"
    assert a_row["marked_success_at"] == alice_marked_at
    assert b_row["marked_success_at"] >= a_row["marked_success_at"]
    marks = body["manual_marks"]
    assert marks["is_marked_success"] is True
    assert marks["scope"] == "nodes"
    assert marks["marked_nodes_count"] == 2
    assert marks["actors"] == ["mark-alice", "mark-bob"]
    assert marks["latest_marked_at"] == b_row["marked_success_at"]
    assert [(row["node_id"], row["marked_by"]) for row in marks["nodes"]] == [
        ("a", "mark-alice"),
        ("b", "mark-bob"),
    ]

    listed = client.get("/runs", params={"dag_id": dag_id, "kind": "formal"})
    assert listed.status_code == 200, listed.text
    item = next(row for row in listed.json()["items"] if row["id"] == failed["id"])
    assert item["marked_success_by"] is None
    assert item["marked_success_at"] is None
    assert item["manual_marks"]["is_marked_success"] is True
    assert item["manual_marks"]["scope"] == "nodes"
    assert item["manual_marks"]["marked_nodes_count"] == 2
    assert item["manual_marks"]["actors"] == ["mark-alice", "mark-bob"]
    assert "nodes" not in item["manual_marks"]

    node_runs = client.get("/node-runs", params={"dag_id": dag_id})
    assert node_runs.status_code == 200, node_runs.text
    rows = {
        (row["run_id"], row["node_id"]): row for row in node_runs.json()["items"]
    }
    assert rows[(failed["id"], "a")]["marked_success_by"] == "mark-alice"
    assert rows[(failed["id"], "b")]["marked_success_by"] == "mark-bob"
    assert rows[(failed["id"], "a")]["marked_success_at"] is not None
    assert rows[(failed["id"], "start")]["marked_success_by"] is None

    # A run that reaches success only through manual node marks counts as
    # marked in the dashboard as well.
    dashboard = client.get("/dashboard/summary", params={"range": "24h"})
    assert dashboard.status_code == 200, dashboard.text
    payload = dashboard.json()
    assert payload["kpis"]["succeeded"] == 1
    assert payload["kpis"]["marked_succeeded"] == 1
    tasks = {row["name"]: row for row in payload["tasks"]}
    task = tasks["multi actor marks"]
    assert task["marked_succeeded"] == 1
    assert task["last_run"]["is_marked_success"] is True
    assert task["last_run"]["marked_success_actors"] == ["mark-alice", "mark-bob"]
    assert task["last_run"]["marked_success_at"] == b_row["marked_success_at"]
    assert task["last_run"]["manual_marks"]["scope"] == "nodes"
    assert "nodes" not in task["last_run"]["manual_marks"]


def test_clear_resets_run_marks_and_natural_success_clears_node_marks(
    client, tmp_path
):
    flag = tmp_path / "fail-once.flag"
    command = f"if [ -f {flag} ]; then exit 0; else touch {flag}; exit 1; fi"
    dag_id = _dag(client, "clear mark metadata", _two_node_graph(command))
    failed = _run(client, dag_id)
    assert failed["status"] == "failed"
    marked = client.post(f"/runs/{failed['id']}/nodes/a/mark-success")
    assert marked.status_code == 200, marked.text
    marked_body = marked.json()
    assert marked_body["status"] == "success"
    assert marked_body["manual_marks"]["is_marked_success"] is True
    assert marked_body["manual_marks"]["actors"] == ["local-admin"]
    old_attempt_id = _attempt(marked_body, "a")["id"]

    cleared = client.post(
        f"/runs/{failed['id']}/clear",
        json={
            "confirm_text": CLEAR_CONFIRM_TEXT,
            "cascade": True,
            "node_id": "a",
        },
    )
    assert cleared.status_code == 200, cleared.text
    cleared_body = cleared.json()
    assert cleared_body["status"] == "queued"
    assert cleared_body["marked_success_by"] is None
    assert cleared_body["marked_success_at"] is None
    assert cleared_body["manual_marks"]["is_marked_success"] is False
    assert cleared_body["manual_marks"]["scope"] is None
    assert cleared_body["manual_marks"]["actors"] == []
    assert cleared_body["manual_marks"]["marked_nodes_count"] == 0
    new_attempt = _attempt(cleared_body, "a")
    assert new_attempt["id"] != old_attempt_id
    assert new_attempt["status"] == "queued"
    assert new_attempt["marked_success_by"] is None
    assert new_attempt["marked_success_at"] is None

    assert poll_once() == failed["id"]
    finished = client.get(f"/runs/{failed['id']}").json()
    assert finished["status"] == "success"
    assert finished["marked_success_by"] is None
    assert finished["marked_success_at"] is None
    assert finished["manual_marks"]["is_marked_success"] is False
    assert finished["manual_marks"]["scope"] is None
    assert finished["manual_marks"]["marked_nodes_count"] == 0
    assert finished["manual_marks"]["actors"] == []
    assert finished["manual_marks"]["latest_marked_at"] is None
    assert finished["manual_marks"]["nodes"] == []
    latest = _attempt(finished, "a")
    assert latest["marked_success_by"] is None
    assert latest["marked_success_at"] is None
    assert _attempt(finished, "start")["marked_success_by"] is None
    # History stays intact: the superseded attempt keeps its old mark row.
    old_rows = [
        row
        for row in finished["attempts"]
        if row["node_id"] == "a" and row["id"] == old_attempt_id
    ]
    assert len(old_rows) == 1
    assert old_rows[0]["read_only"] is True


def test_clear_resets_mark_run_success_metadata(client):
    dag_id = _dag(client, "clear run level mark", _two_node_graph("exit 1"))
    failed = _run(client, dag_id)
    assert failed["status"] == "failed"
    marked = client.post(f"/runs/{failed['id']}/mark-success")
    assert marked.status_code == 200, marked.text
    assert marked.json()["marked_success_by"] == "local-admin"
    assert marked.json()["status"] == "success"

    cleared = client.post(
        f"/runs/{failed['id']}/clear",
        json={
            "confirm_text": CLEAR_CONFIRM_TEXT,
            "cascade": True,
            "node_id": "a",
        },
    )
    assert cleared.status_code == 200, cleared.text
    body = cleared.json()
    assert body["status"] == "queued"
    assert body["marked_success_by"] is None
    assert body["marked_success_at"] is None
    assert body["manual_marks"]["is_marked_success"] is False
    assert body["manual_marks"]["scope"] is None
    assert all(
        row["marked_success_by"] is None and row["marked_success_at"] is None
        for row in body["attempts"]
    )


def test_legacy_null_mark_columns_are_treated_as_unmarked(client):
    dag_id = _dag(client, "legacy mark columns", _two_node_graph("exit 1"))
    version_id = client.get(f"/dags/{dag_id}/versions").json()[0]["id"]
    now = utcnow()
    with get_session_factory()() as session:
        legacy = Run(
            dag_id=dag_id,
            dag_version_id=version_id,
            status=RunStatus.SUCCESS,
            triggered_by="legacy-user",
            created_at=now,
            started_at=now,
            finished_at=now,
        )
        session.add(legacy)
        session.flush()
        session.add(
            Attempt(
                run_id=legacy.id,
                node_id="a",
                attempt_number=1,
                retry_index=0,
                status=AttemptStatus.SUCCESS,
                read_only=False,
                started_at=now,
                finished_at=now,
                created_at=now,
            )
        )
        session.commit()
        legacy_run_id = int(legacy.id)

    detail = client.get(f"/runs/{legacy_run_id}")
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert body["status"] == "success"
    assert body["marked_success_by"] is None
    assert body["marked_success_at"] is None
    assert body["manual_marks"] == {
        "is_marked_success": False,
        "scope": None,
        "marked_nodes_count": 0,
        "actors": [],
        "latest_marked_at": None,
        "nodes": [],
    }
    assert all(
        row["marked_success_by"] is None and row["marked_success_at"] is None
        for row in body["attempts"]
    )
    listed = client.get("/runs", params={"dag_id": dag_id, "kind": "formal"})
    assert listed.status_code == 200, listed.text
    item = next(row for row in listed.json()["items"] if row["id"] == legacy_run_id)
    assert item["manual_marks"]["is_marked_success"] is False
    assert item["manual_marks"]["scope"] is None


def test_manual_marks_nodes_are_hidden_without_view_dag_and_from_api_clients(client):
    dag_id = _dag(client, "manual marks visibility", _secret_graph())
    failed = _run(client, dag_id)
    assert failed["status"] == "failed"
    marked_run = client.post(f"/runs/{failed['id']}/mark-success")
    assert marked_run.status_code == 200, marked_run.text
    marked_node = client.post(
        f"/runs/{failed['id']}/nodes/secret_step/mark-success"
    )
    assert marked_node.status_code == 200, marked_node.text
    admin_detail = marked_node.json()
    assert admin_detail["manual_marks"]["scope"] == "both"
    assert admin_detail["manual_marks"]["nodes"] == [
        {
            "node_id": "secret_step",
            "marked_by": "local-admin",
            "marked_at": _attempt(admin_detail, "secret_step")["marked_success_at"],
        }
    ]

    # Human caller without task.view_dag keeps the safe run summary only.
    create_local_user(client, "mark-no-dag-viewer")
    grant_task_acl(client, dag_id, "mark-no-dag-viewer", "Viewer")
    viewer = login(client, "mark-no-dag-viewer")
    viewer_detail = client.get(f"/runs/{failed['id']}", headers=viewer)
    assert viewer_detail.status_code == 200, viewer_detail.text
    viewer_body = viewer_detail.json()
    assert viewer_body["attempts"] == []
    assert "definition" not in viewer_body
    marks = viewer_body["manual_marks"]
    assert marks["is_marked_success"] is True
    assert marks["scope"] == "both"
    assert marks["marked_nodes_count"] == 1
    assert marks["actors"] == ["local-admin"]
    assert marks["latest_marked_at"] is not None
    assert "nodes" not in marks
    assert "secret_step" not in viewer_detail.text
    assert "Confidential Node" not in viewer_detail.text

    viewer_list = client.get(
        "/runs", headers=viewer, params={"dag_id": dag_id, "kind": "formal"}
    )
    assert viewer_list.status_code == 200, viewer_list.text
    list_item = next(
        row for row in viewer_list.json()["items"] if row["id"] == failed["id"]
    )
    assert list_item["manual_marks"]["is_marked_success"] is True
    assert list_item["manual_marks"]["marked_nodes_count"] == 1
    assert "nodes" not in list_item["manual_marks"]
    assert "secret_step" not in viewer_list.text

    # Human caller with task.view_dag still receives per-node mark details.
    role = client.post(
        "/roles",
        json={
            "name": "Manual Mark Dag Reader",
            "permissions": ["task.view", "task.view_dag"],
        },
    )
    assert role.status_code == 201, role.text
    create_local_user(client, "mark-dag-reader")
    grant_task_acl(client, dag_id, "mark-dag-reader", "Manual Mark Dag Reader")
    dag_reader = login(client, "mark-dag-reader")
    dag_detail = client.get(f"/runs/{failed['id']}", headers=dag_reader)
    assert dag_detail.status_code == 200, dag_detail.text
    assert "secret_step" in json.dumps(dag_detail.json()["manual_marks"]["nodes"])

    # API client keeps the machine boundary even though its role lists view_dag
    # and even when the marked run belongs to that client.
    client_role = client.post(
        "/roles",
        json={
            "name": "Manual Mark Integration",
            "permissions": [
                "task.view",
                "task.view_dag",
                "task.trigger",
                "task.mark_success",
            ],
        },
    )
    assert client_role.status_code == 201, client_role.text
    account = client.post(
        "/service-accounts",
        json={
            "name": "manual-mark-client",
            "dag_ids": [dag_id],
            "role_id": client_role.json()["id"],
        },
    )
    assert account.status_code == 201, account.text
    exchanged = client.post(
        "/auth/token",
        json={
            "client_id": account.json()["client_id"],
            "client_secret": account.json()["client_secret"],
        },
    )
    assert exchanged.status_code == 200, exchanged.text
    client_headers = {
        "Authorization": f"Bearer {exchanged.json()['access_token']}"
    }
    version_id = client.get(f"/dags/{dag_id}/versions").json()[0]["id"]
    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        headers=client_headers,
        json={"dag_version_id": version_id},
    )
    assert triggered.status_code == 201, triggered.text
    client_run_id = int(triggered.json()["id"])
    assert "definition" not in triggered.json()
    assert "nodes" not in triggered.json()["manual_marks"]
    assert "secret_step" not in triggered.text
    assert claim_queued_run(client_run_id) is not None
    completed = client.post(
        f"/runs/{client_run_id}/complete", json={"status": "failed"}
    )
    assert completed.status_code == 200, completed.text
    admin_mark_run = client.post(f"/runs/{client_run_id}/mark-success")
    assert admin_mark_run.status_code == 200, admin_mark_run.text
    admin_mark_node = client.post(
        f"/runs/{client_run_id}/nodes/secret_step/mark-success"
    )
    assert admin_mark_node.status_code == 200, admin_mark_node.text

    client_detail = client.get(f"/runs/{client_run_id}", headers=client_headers)
    assert client_detail.status_code == 200, client_detail.text
    client_body = client_detail.json()
    assert client_body["manual_marks"]["is_marked_success"] is True
    assert client_body["manual_marks"]["scope"] == "both"
    assert client_body["manual_marks"]["marked_nodes_count"] == 1
    assert "nodes" not in client_body["manual_marks"]
    assert "definition" not in client_body
    assert all(row["node_id"] is None for row in client_body["attempts"])
    assert "secret_step" not in client_detail.text
    assert "Confidential Node" not in client_detail.text

    dag_runs = client.get(f"/dags/{dag_id}/runs", headers=client_headers)
    assert dag_runs.status_code == 200, dag_runs.text
    dag_run_item = next(
        row for row in dag_runs.json()["items"] if row["id"] == client_run_id
    )
    assert "nodes" not in dag_run_item["manual_marks"]
    assert "secret_step" not in dag_runs.text


def test_dashboard_reports_marked_succeeded_and_excludes_marked_runs_from_issues(client):
    marked_dag = _dag(client, "dashboard marked task", _two_node_graph("exit 1"))
    marked_run = _run(client, marked_dag)
    assert marked_run["status"] == "failed"
    marked = client.post(f"/runs/{marked_run['id']}/mark-success")
    assert marked.status_code == 200, marked.text
    assert marked.json()["marked_success_by"] == "local-admin"

    natural_dag = _dag(client, "dashboard natural task", _two_node_graph("true"))
    natural_run = _run(client, natural_dag)
    assert natural_run["status"] == "success"
    assert natural_run["manual_marks"]["is_marked_success"] is False

    partial_dag = _dag(client, "dashboard partial task", _graph("exit 1", "true"))
    partial_run = _run(client, partial_dag)
    assert partial_run["status"] == "failed"
    partial_mark = client.post(
        f"/runs/{partial_run['id']}/nodes/a/mark-success"
    )
    assert partial_mark.status_code == 200, partial_mark.text
    assert partial_mark.json()["status"] == "failed"
    assert partial_mark.json()["manual_marks"]["is_marked_success"] is True

    summary = client.get("/dashboard/summary", params={"range": "24h"})
    assert summary.status_code == 200, summary.text
    payload = summary.json()
    kpis = payload["kpis"]
    assert kpis["succeeded"] == 2
    assert kpis["marked_succeeded"] == 1
    assert "natural_succeeded" not in kpis
    assert "natural_succeeded" not in summary.text

    tasks = {row["name"]: row for row in payload["tasks"]}
    marked_task = tasks["dashboard marked task"]
    assert marked_task["marked_succeeded"] == 1
    assert marked_task["success_rate"] == 100.0
    assert marked_task["last_run"]["id"] == marked_run["id"]
    assert marked_task["last_run"]["status"] == "success"
    assert marked_task["last_run"]["is_marked_success"] is True
    assert marked_task["last_run"]["marked_success_actors"] == ["local-admin"]
    assert marked_task["last_run"]["marked_success_at"] is not None
    assert marked_task["last_run"]["manual_marks"]["scope"] == "run"
    assert "nodes" not in marked_task["last_run"]["manual_marks"]
    recent = marked_task["recent_runs"][0]
    assert recent["is_marked_success"] is True
    assert recent["marked_success_actors"] == ["local-admin"]

    natural_task = tasks["dashboard natural task"]
    assert natural_task["marked_succeeded"] == 0
    assert natural_task["last_run"]["is_marked_success"] is False
    assert natural_task["last_run"]["marked_success_actors"] == []
    assert natural_task["last_run"]["marked_success_at"] is None

    partial_task = tasks["dashboard partial task"]
    assert partial_task["marked_succeeded"] == 0
    assert partial_task["last_run"]["is_marked_success"] is True
    assert partial_task["last_run"]["manual_marks"]["scope"] == "nodes"

    # The run marked success keeps failed node attempts, but it is no longer an
    # issue. The partially marked failed run still is.
    issue_ids = {row["run_id"] for row in payload["issues"]["recent_runs"]}
    assert marked_run["id"] not in issue_ids
    assert partial_run["id"] in issue_ids
    assert payload["issues"]["failed_nodes"] == 0
    assert payload["failure_alert"]["failed_runs"] == 1
    assert payload["failure_alert"]["failed_nodes"] == 0

    month = client.get("/dashboard/summary", params={"range": "30d"})
    assert month.status_code == 200, month.text
    month_payload = month.json()
    assert month_payload["range"]["kind"] == "30d"
    assert month_payload["kpis"]["marked_succeeded"] == 1
    assert {
        row["name"]: row for row in month_payload["tasks"]
    }["dashboard marked task"]["marked_succeeded"] == 1
