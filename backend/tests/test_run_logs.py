"""Aggregated run logs: task RBAC, segment order, and size protection."""

from __future__ import annotations

from datetime import datetime, timedelta

from sqlalchemy import select

from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.run import CLEAR_CONFIRM_TEXT, Run, RunStatus
from app.services.logs import attempt_log_file
from tests.rbac_helpers import create_local_user, login

CHAIN = {
    "nodes": [
        {"id": "start", "display_name": "Start", "operator": "start", "config": {}},
        {
            "id": "extract",
            "display_name": "Extract Data",
            "operator": "bash",
            "config": {"command": "true"},
        },
        {
            "id": "transform",
            "display_name": "Transform",
            "operator": "python",
            "config": {"code": "print(1)"},
        },
        {
            "id": "load",
            "display_name": "Load",
            "operator": "sql_execute",
            "config": {},
        },
    ],
    "edges": [
        {"source": "start", "target": "extract"},
        {"source": "extract", "target": "transform"},
        {"source": "transform", "target": "load"},
    ],
}

PARALLEL = {
    "nodes": [
        {"id": "start", "display_name": "Start", "operator": "start", "config": {}},
        {"id": "left", "display_name": "Left", "operator": "bash", "config": {}},
        {"id": "right", "display_name": "Right", "operator": "bash", "config": {}},
    ],
    "edges": [
        {"source": "start", "target": "left"},
        {"source": "start", "target": "right"},
    ],
}


def _publish(client, name: str, definition: dict) -> tuple[int, int]:
    created = client.post("/dags", json={"name": name, "concurrency": 10})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions", json={"definition": definition}
    )
    assert version.status_code == 201, version.text
    return dag_id, version.json()["id"]


def _seed_run(
    client,
    *,
    name: str,
    attempts: list[dict],
    definition: dict = CHAIN,
    status: RunStatus = RunStatus.SUCCESS,
    triggered_by: str = "local-admin",
) -> tuple[int, int]:
    dag_id, version_id = _publish(client, name, definition)
    moment = datetime(2026, 1, 1, 0, 0, 0)
    with get_session_factory()() as session:
        run = Run(
            dag_id=dag_id,
            dag_version_id=version_id,
            status=status,
            triggered_by=triggered_by,
            created_at=moment,
            started_at=moment,
            finished_at=moment + timedelta(minutes=1),
        )
        session.add(run)
        session.flush()
        for index, spec in enumerate(attempts):
            session.add(
                Attempt(
                    run_id=run.id,
                    node_id=spec["node_id"],
                    attempt_number=spec.get("attempt_number", 1),
                    retry_index=spec.get("retry_index", 0),
                    status=RunStatus(spec.get("status", "success")),
                    read_only=spec.get("read_only", False),
                    created_at=moment + timedelta(seconds=index),
                )
            )
        session.commit()
        return run.id, dag_id


def _write_log(dag_id: int, run_id: int, attempt_id: int, text: str) -> None:
    path = attempt_log_file(dag_id, run_id, attempt_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _attempt_ids(run_id: int) -> dict[tuple[str, int], int]:
    with get_session_factory()() as session:
        rows = session.scalars(select(Attempt).where(Attempt.run_id == run_id)).all()
        return {
            (row.node_id or "", row.retry_index): row.id
            for row in rows
            if row.read_only is False
        }


def _segments(client, run_id: int) -> list[dict]:
    response = client.get(f"/runs/{run_id}/logs")
    assert response.status_code == 200, response.text
    return response.json()["nodes"]


def test_run_logs_requires_task_view(client):
    run_id, _ = _seed_run(
        client,
        name="logs-authz",
        attempts=[{"node_id": "start"}],
    )
    user = "logs-viewer"
    create_local_user(client, user)
    headers = login(client, user)

    denied = client.get(f"/runs/{run_id}/logs", headers=headers)
    assert denied.status_code == 403, denied.text

    missing = client.get("/runs/999999/logs")
    assert missing.status_code == 404, missing.text

    allowed = client.get(f"/runs/{run_id}/logs")
    assert allowed.status_code == 200, allowed.text
    assert allowed.json()["run_id"] == run_id
    assert allowed.json()["dag_name"] == "logs-authz"
    assert "task.view" in allowed.json()["permissions"]


def test_run_logs_order_latest_attempt_and_errors(client):
    run_id, dag_id = _seed_run(
        client,
        name="logs-order",
        status=RunStatus.FAILED,
        attempts=[
            {"node_id": "start", "status": "success"},
            {"node_id": "extract", "status": "failed"},
            {"node_id": "extract", "status": "success", "retry_index": 1},
            {"node_id": "transform", "status": "failed"},
            {"node_id": "load", "status": "cancelled"},
        ],
    )
    ids = _attempt_ids(run_id)
    _write_log(
        dag_id,
        run_id,
        ids[("start", 0)],
        "[2026-01-01T00:00:00.000Z] INFO - started\n",
    )
    _write_log(
        dag_id,
        run_id,
        ids[("extract", 0)],
        "[2026-01-01T00:00:01.000Z] ERROR - first try failed\n",
    )
    _write_log(
        dag_id,
        run_id,
        ids[("extract", 1)],
        "[2026-01-01T00:00:02.000Z] INFO - retry ok\n",
    )
    _write_log(
        dag_id,
        run_id,
        ids[("transform", 0)],
        "[2026-01-01T00:00:03.000Z] INFO - transform start\n"
        "[2026-01-01T00:00:05.500Z] ERROR - divide by zero\n",
    )

    body = client.get(f"/runs/{run_id}/logs").json()
    nodes = body["nodes"]
    assert [row["node_id"] for row in nodes] == [
        "start",
        "extract",
        "transform",
        "load",
    ]
    assert [row["label"] for row in nodes] == [
        "Start",
        "Extract Data",
        "Transform",
        "Load",
    ]
    assert [row["operator_type"] for row in nodes] == [
        "start",
        "bash",
        "python",
        "sql_execute",
    ]

    extract = nodes[1]
    assert extract["attempt_id"] == ids[("extract", 1)]
    assert extract["status"] == "success"
    assert extract["log"] == "[2026-01-01T00:00:02.000Z] INFO - retry ok\n"
    assert extract["started_at"] == "2026-01-01T00:00:02.000Z"

    transform = nodes[2]
    assert transform["error"] == "divide by zero"
    assert transform["duration_ms"] == 2500

    load = nodes[3]
    assert load["attempt_id"] == ids[("load", 0)]
    assert load["status"] == "cancelled"
    assert load["log"] == ""


def test_clear_one_node_keeps_every_other_segment_and_log(client):
    run_id, dag_id = _seed_run(
        client,
        name="logs-after-clear",
        attempts=[
            {"node_id": "start", "status": "success"},
            {"node_id": "extract", "status": "success"},
            {"node_id": "transform", "status": "success"},
            {"node_id": "load", "status": "success"},
        ],
    )
    ids = _attempt_ids(run_id)
    _write_log(dag_id, run_id, ids[("start", 0)], "start output\n")
    _write_log(dag_id, run_id, ids[("extract", 0)], "extract output\n")
    _write_log(dag_id, run_id, ids[("transform", 0)], "transform output\n")
    _write_log(dag_id, run_id, ids[("load", 0)], "load output\n")

    cleared = client.post(
        f"/runs/{run_id}/clear",
        json={
            "confirm_text": CLEAR_CONFIRM_TEXT,
            "cascade": False,
            "node_id": "transform",
        },
    )
    assert cleared.status_code == 200, cleared.text

    nodes = _segments(client, run_id)
    by_node = {row["node_id"]: row for row in nodes}
    assert set(by_node) == {"start", "extract", "transform", "load"}
    assert by_node["start"]["status"] == "success"
    assert by_node["start"]["log"] == "start output\n"
    assert by_node["extract"]["log"] == "extract output\n"
    assert by_node["load"]["status"] == "success"
    assert by_node["load"]["log"] == "load output\n"
    # The cleared node is the only one with a fresh queued generation.
    assert by_node["transform"]["status"] == "queued"
    assert by_node["transform"]["attempt_number"] == 2
    assert by_node["transform"]["log"] == ""


def test_run_logs_parallel_nodes_follow_start_time(client):
    run_id, dag_id = _seed_run(
        client,
        name="logs-parallel",
        definition=PARALLEL,
        attempts=[
            {"node_id": "start"},
            {"node_id": "left"},
            {"node_id": "right"},
        ],
    )
    ids = _attempt_ids(run_id)
    _write_log(
        dag_id, run_id, ids[("start", 0)], "[2026-01-01T00:00:00.000Z] INFO - s\n"
    )
    _write_log(
        dag_id, run_id, ids[("left", 0)], "[2026-01-01T00:00:04.000Z] INFO - l\n"
    )
    _write_log(
        dag_id, run_id, ids[("right", 0)], "[2026-01-01T00:00:02.000Z] INFO - r\n"
    )

    nodes = _segments(client, run_id)
    assert [row["node_id"] for row in nodes] == ["start", "right", "left"]


def test_run_logs_truncates_large_attempt_log_from_a_line_boundary(client):
    run_id, dag_id = _seed_run(
        client,
        name="logs-large",
        attempts=[{"node_id": "start"}],
    )
    ids = _attempt_ids(run_id)
    filler = "x" * 1024
    text = "".join(
        f"[2026-01-01T00:00:{index:02d}.000Z] INFO - {filler}\n"
        for index in range(300)
    )
    kept = f"[2026-01-01T00:01:00.000Z] INFO - tail marker\n"
    _write_log(dag_id, run_id, ids[("start", 0)], text + kept)

    node = _segments(client, run_id)[0]
    assert node["log_truncated"] is True
    assert node["log"].endswith(kept)
    assert len(node["log"].encode("utf-8")) <= 256 * 1024
    assert node["log"].startswith("[2026-01-01T")


def test_run_logs_reports_pending_node_without_an_attempt(client):
    run_id, _ = _seed_run(
        client,
        name="logs-pending",
        attempts=[{"node_id": "start"}],
    )

    nodes = _segments(client, run_id)
    assert [row["node_id"] for row in nodes] == ["start", "extract", "transform", "load"]
    pending = nodes[1]
    assert pending["status"] == "pending"
    assert pending["attempt_id"] is None
    assert pending["log"] == ""
    assert pending["attempt_number"] is None


def test_run_logs_marks_a_segment_omitted_when_no_full_line_fits(client, monkeypatch):
    run_id, dag_id = _seed_run(
        client,
        name="logs-partial-line",
        attempts=[
            {"node_id": "start"},
            {"node_id": "extract"},
            {"node_id": "transform"},
        ],
    )
    ids = _attempt_ids(run_id)
    _write_log(
        dag_id,
        run_id,
        ids[("start", 0)],
        "[2026-01-01T00:00:00.000Z] INFO - short\n",
    )
    # A single long line means the tail reader drops the partial line and
    # returns nothing even though the total budget still has bytes left.
    _write_log(
        dag_id,
        run_id,
        ids[("extract", 0)],
        f"[2026-01-01T00:00:02.000Z] INFO - {'x' * 300}\n",
    )
    _write_log(
        dag_id,
        run_id,
        ids[("transform", 0)],
        f"[2026-01-01T00:00:03.000Z] INFO - {'y' * 300}\n",
    )

    monkeypatch.setattr("app.services.run_logs.TOTAL_LOG_MAX_BYTES", 120)
    nodes = _segments(client, run_id)

    assert nodes[0]["log_omitted"] is False
    assert nodes[0]["log"].endswith("short\n")
    assert nodes[1]["log_omitted"] is True
    assert nodes[1]["log"] == ""
    assert nodes[2]["log_omitted"] is True
    assert nodes[2]["log"] == ""


def test_run_logs_total_budget_omits_later_segments(client, monkeypatch):
    run_id, dag_id = _seed_run(
        client,
        name="logs-total-budget",
        attempts=[{"node_id": "start"}, {"node_id": "extract"}],
    )
    ids = _attempt_ids(run_id)
    line = "x" * 200
    _write_log(
        dag_id,
        run_id,
        ids[("start", 0)],
        f"[2026-01-01T00:00:00.000Z] INFO - {line}",
    )
    _write_log(
        dag_id,
        run_id,
        ids[("extract", 0)],
        f"[2026-01-01T00:00:02.000Z] INFO - {line}\n",
    )

    monkeypatch.setattr("app.services.run_logs.TOTAL_LOG_MAX_BYTES", 64)
    nodes = _segments(client, run_id)

    assert nodes[0]["node_id"] == "start"
    assert nodes[0]["log_omitted"] is False
    assert nodes[0]["log_truncated"] is True
    assert len(nodes[0]["log"].encode("utf-8")) <= 64
    assert nodes[1]["node_id"] == "extract"
    assert nodes[1]["log_omitted"] is True
    assert nodes[1]["log"] == ""
