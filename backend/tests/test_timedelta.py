"""timedelta waits, then succeeds. Cancel kills the sleep process group."""

from __future__ import annotations

import threading
import time

import pytest

from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


def _version(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int) -> dict:
    response = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert response.status_code == 201, response.text
    return response.json()


def test_timedelta_waits_then_downstream_runs(client, tmp_path):
    marker = tmp_path / "after-wait"
    dag_id = _version(
        client,
        "wait-then-bash",
        {
            "nodes": [
                {"id": "wait", "display_name": "wait", "operator": "timedelta", "config": {"seconds": 0.4}},
                {
                    "id": "later", "display_name": "later",
                    "operator": "bash",
                    "config": {"command": f"echo ran > {marker}"},
                },
            ],
            "edges": [{"source": "wait", "target": "later"}],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    started = time.monotonic()
    assert poll_once() == run_id
    elapsed = time.monotonic() - started
    assert elapsed >= 0.4
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    by_node = {row["node_id"]: row for row in body["attempts"]}
    assert by_node["wait"]["operator"] == "timedelta"
    assert by_node["wait"]["status"] == "success"
    assert by_node["later"]["status"] == "success"
    assert by_node["wait"]["log_path"] == f"logs/{dag_id}/{run_id}/{by_node['wait']['id']}.log"
    assert marker.read_text(encoding="utf-8").strip() == "ran"
    log = client.get(f"/runs/{run_id}/attempts/{by_node['wait']['id']}/log").json()
    assert log["log_path"] == by_node["wait"]["log_path"]
    assert "started timedelta" in log["content"]
    assert "running timedelta: wait 0.4s" in log["content"]
    assert "timedelta exited with code 0: wait 0.4s" in log["content"]


def test_timedelta_cancel_kills_the_process_group(client, tmp_path):
    marker = tmp_path / "should-not-exist"
    dag_id = _version(
        client,
        "wait-cancel",
        {
            "nodes": [
                {
                    "id": "wait", "display_name": "wait",
                    "operator": "timedelta",
                    "config": {"seconds": 30},
                },
                {
                    "id": "later", "display_name": "later",
                    "operator": "bash",
                    "config": {"command": f"echo ran > {marker}"},
                },
            ],
            "edges": [{"source": "wait", "target": "later"}],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    worker = threading.Thread(target=poll_once)
    worker.start()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        body = client.get(f"/runs/{run_id}").json()
        row = next((item for item in body["attempts"] if item["node_id"] == "wait"), None)
        if row is not None and row["status"] == "running":
            log = client.get(f"/runs/{run_id}/attempts/{row['id']}/log").json()["content"]
            if "timedelta: wait 30s" in log:
                break
        time.sleep(0.05)
    else:
        worker.join(timeout=1)
        raise AssertionError("timedelta attempt did not start waiting")

    started = time.monotonic()
    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    worker.join(timeout=5)
    assert worker.is_alive() is False
    assert time.monotonic() - started < 5
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "cancelled"
    by_node = {row["node_id"]: row for row in body["attempts"]}
    assert by_node["wait"]["status"] == "cancelled"
    assert by_node["wait"]["operator"] == "timedelta"
    assert by_node["later"]["status"] == "cancelled"
    assert marker.exists() is False
    log = client.get(f"/runs/{run_id}/attempts/{by_node['wait']['id']}/log").json()["content"]
    assert "cancelled timedelta" in log


def test_timedelta_timeout_kills_the_wait(client, tmp_path):
    marker = tmp_path / "late"
    dag_id = _version(
        client,
        "wait-timeout",
        {
            "nodes": [
                {
                    "id": "wait", "display_name": "wait",
                    "operator": "timedelta",
                    "config": {"seconds": 30, "timeout_seconds": 0.5},
                },
                {
                    "id": "later", "display_name": "later",
                    "operator": "bash",
                    "config": {"command": f"echo ran > {marker}"},
                },
            ],
            "edges": [{"source": "wait", "target": "later"}],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    started = time.monotonic()
    assert poll_once() == run_id
    assert time.monotonic() - started < 5
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    by_node = {row["node_id"]: row for row in body["attempts"]}
    assert by_node["wait"]["status"] == "failed"
    assert by_node["later"]["status"] == "cancelled"
    assert marker.exists() is False
    log = client.get(f"/runs/{run_id}/attempts/{by_node['wait']['id']}/log").json()["content"]
    assert "timeout" in log
    assert "process group killed" in log


def test_timedelta_rejects_bad_durations(client, tmp_path):
    cases = (
        ("missing", {}),
        ("negative", {"seconds": -1}),
        ("text", {"seconds": "1"}),
        ("flag", {"seconds": True}),
    )
    for name, config in cases:
        marker = tmp_path / name
        dag_id = _version(
            client,
            f"bad-wait-{name}",
            {
                "nodes": [
                    {"id": "wait", "display_name": "wait", "operator": "timedelta", "config": config},
                    {
                        "id": "later", "display_name": "later",
                        "operator": "bash",
                        "config": {"command": f"echo ran > {marker}"},
                    },
                ],
                "edges": [{"source": "wait", "target": "later"}],
            },
        )
        run_id = _trigger(client, dag_id)["id"]
        assert poll_once() == run_id
        body = client.get(f"/runs/{run_id}").json()
        assert body["status"] == "failed"
        by_node = {row["node_id"]: row for row in body["attempts"]}
        assert by_node["wait"]["status"] == "failed"
        assert by_node["later"]["status"] == "cancelled"
        assert marker.exists() is False
        log = client.get(f"/runs/{run_id}/attempts/{by_node['wait']['id']}/log").json()["content"]
        assert "seconds must be a number >= 0" in log
