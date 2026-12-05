"""Phase 5 node retries and the additive API fields (ADR §5.4, §8.1)."""

from __future__ import annotations

import threading
import time

import pytest

from app.config import get_settings
from app.services.node_executor import node_tick
from app.worker import poll_once


@pytest.fixture()
def node_env(monkeypatch):
    """Apply node-mode env for one test and clear the settings cache."""

    def apply(**overrides: str) -> None:
        values = {
            "NODE_LEVEL_CONCURRENCY": "1",
            "NODE_CANCEL_POLL_MS": "50",
            "CANCEL_KILL_GRACE_SECONDS": "0",
            "TIMEOUT_KILL_GRACE_SECONDS": "1",
            "NODE_LEASE_TTL_SECONDS": "60",
            "NODE_MAX_PARALLEL_PER_RUN": "4",
            "WORKER_NODE_SLOTS": "4",
            "NODE_MAX_PARALLEL_GLOBAL": "16",
            "NODE_DEFAULT_MAX_RETRIES": "0",
        }
        values.update(overrides)
        for key, value in values.items():
            monkeypatch.setenv(key, value)
        get_settings.cache_clear()

    apply()
    yield apply
    get_settings.cache_clear()


def _definition(nodes: list[dict], edges: list[dict]) -> dict:
    return {"nodes": nodes, "edges": edges}


def _node(node_id: str, operator: str, config: dict | None = None) -> dict:
    return {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": config or {},
    }


def _publish(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 10})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int) -> int:
    response = client.post(f"/dags/{dag_id}/trigger", json={})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _wait_until(check, timeout: float = 15.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.02)
    return False


def _rows(body: dict, node_id: str) -> list[dict]:
    return sorted(
        (row for row in body["attempts"] if row["node_id"] == node_id),
        key=lambda row: row["retry_index"],
    )


def test_retry_creates_a_new_attempt_and_the_run_succeeds(client, node_env, tmp_path):
    marker = tmp_path / "retry-marker"
    command = (
        f'if [ -f "{marker}" ]; then exit 0; else touch "{marker}"; exit 1; fi'
    )
    definition = _definition(
        [
            _node("start", "start"),
            _node("flaky", "bash", {"command": command, "max_retries": 2}),
        ],
        [{"source": "start", "target": "flaky"}],
    )
    dag_id = _publish(client, "phase5-retry-succeeds", definition)
    run_id = _trigger(client, dag_id)

    poll_once()

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    rows = _rows(body, "flaky")
    assert [row["retry_index"] for row in rows] == [0, 1]
    assert [row["attempt_number"] for row in rows] == [1, 1]
    assert [row["status"] for row in rows] == ["failed", "success"]
    assert rows[0]["failure_cause"] == "operator_failed"
    assert rows[0]["log_path"] != rows[1]["log_path"]
    assert marker.is_file()


def test_retry_exhaustion_fails_the_run_after_the_last_attempt(client, node_env):
    node_env(NODE_MAX_PARALLEL_PER_RUN="2")
    definition = _definition(
        [
            _node("start", "start"),
            _node("boom", "bash", {"command": "exit 7", "max_retries": 1}),
        ],
        [{"source": "start", "target": "boom"}],
    )
    dag_id = _publish(client, "phase5-retry-exhausted", definition)
    run_id = _trigger(client, dag_id)

    poll_once()

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed", body
    rows = _rows(body, "boom")
    assert [row["retry_index"] for row in rows] == [0, 1]
    assert [row["status"] for row in rows] == ["failed", "failed"]
    assert all(row["failure_cause"] == "operator_failed" for row in rows)


def test_timeout_is_not_retried(client, node_env):
    node_env(TIMEOUT_KILL_GRACE_SECONDS="0")
    definition = _definition(
        [
            _node("start", "start"),
            _node(
                "slow",
                "bash",
                {"command": "sleep 5", "timeout_seconds": 1, "max_retries": 3},
            ),
        ],
        [{"source": "start", "target": "slow"}],
    )
    dag_id = _publish(client, "phase5-retry-timeout", definition)
    run_id = _trigger(client, dag_id)

    poll_once()

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed", body
    rows = _rows(body, "slow")
    assert len(rows) == 1
    assert rows[0]["status"] == "failed"
    assert rows[0]["failure_cause"] == "timeout"


def test_template_validation_error_is_not_retried(client, node_env):
    definition = _definition(
        [
            _node("start", "start"),
            _node(
                "bad",
                "bash",
                {"command": "echo {{ var.missing }}", "max_retries": 3},
            ),
        ],
        [{"source": "start", "target": "bad"}],
    )
    dag_id = _publish(client, "phase5-retry-template", definition)
    run_id = _trigger(client, dag_id)

    poll_once()

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed", body
    rows = _rows(body, "bad")
    assert len(rows) == 1
    assert rows[0]["status"] == "failed"


def test_run_detail_exposes_node_fields_without_lease_owner(client, node_env):
    node_env(NODE_MAX_PARALLEL_PER_RUN="2", WORKER_NODE_SLOTS="4")
    definition = _definition(
        [
            _node("start", "start"),
            _node("left", "bash", {"command": "sleep 1.5"}),
            _node("right", "bash", {"command": "sleep 1.5"}),
        ],
        [
            {"source": "start", "target": "left"},
            {"source": "start", "target": "right"},
        ],
    )
    dag_id = _publish(client, "phase5-api-fields", definition)
    run_id = _trigger(client, dag_id)

    observed: list[dict] = []
    stop = threading.Event()

    def sample() -> None:
        while not stop.is_set():
            body = client.get(f"/runs/{run_id}").json()
            observed.append(body)
            if body.get("running_nodes", 0) >= 2:
                return
            time.sleep(0.05)

    sampler = threading.Thread(target=sample, daemon=True)
    sampler.start()
    thread = threading.Thread(target=node_tick, kwargs={"worker_id": "retry-api"})
    thread.start()
    thread.join(timeout=30)
    stop.set()
    sampler.join(timeout=2)

    assert observed, "run detail was never sampled"
    running = next(
        (body for body in observed if body.get("running_nodes", 0) >= 2),
        None,
    )
    assert running is not None, "two executable nodes were never observed running"
    assert running["node_mode"] is True
    assert running["node_max_parallel"] == 2
    assert running["control_nodes"] == 1
    assert running["ready_nodes"] == 0

    attempts = {row["node_id"]: row for row in running["attempts"]}
    assert attempts["start"]["node_class"] == "control"
    assert attempts["left"]["node_class"] == "executable"
    assert attempts["right"]["retry_index"] == 0
    assert attempts["left"]["lease_expires_at"] is not None
    assert "lease_owner" not in attempts["left"]
    assert "ready" in attempts["left"]
    assert "selected_edge" in attempts["left"]
    assert "failure_cause" in attempts["left"]

    final = client.get(f"/runs/{run_id}").json()
    assert final["status"] == "success", final
    assert final["running_nodes"] == 0
    assert all(row["lease_expires_at"] is None for row in final["attempts"])


def test_debug_payload_keeps_node_mode_off_and_retry_index_zero(client, node_env):
    definition = _definition(
        [_node("start", "start"), _node("work", "bash", {"command": "true"})],
        [{"source": "start", "target": "work"}],
    )
    dag_id = _publish(client, "phase5-debug-payload", definition)

    response = client.post(
        f"/dags/{dag_id}/debug",
        json={"definition": definition},
    )
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["node_mode"] is False
    assert body["node_max_parallel"] is None
    assert body["running_nodes"] == 0
    assert all(row["retry_index"] == 0 for row in body["attempts"])
    assert all(row["node_class"] in {"control", "executable"} for row in body["attempts"])
    assert "lease_owner" not in body["attempts"][0]
