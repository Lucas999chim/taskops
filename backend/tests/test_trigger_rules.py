"""Airflow-style node trigger rules on the sequential and node-mode engines."""

from __future__ import annotations

import threading
import time

import pytest

from app.config import get_settings
from app.models.run import CLEAR_CONFIRM_TEXT
from app.worker import poll_once


def _node(node_id: str, operator: str, config: dict | None = None, **extra) -> dict:
    return {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": config or {},
        **extra,
    }


def _publish(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 10})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int) -> int:
    response = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _engine(monkeypatch, node_mode: bool) -> None:
    monkeypatch.setenv("NODE_LEVEL_CONCURRENCY", "1" if node_mode else "0")
    monkeypatch.setenv("NODE_CANCEL_POLL_MS", "50")
    monkeypatch.setenv("NODE_LEASE_TTL_SECONDS", "60")
    monkeypatch.setenv("NODE_MAX_PARALLEL_PER_RUN", "4")
    monkeypatch.setenv("WORKER_NODE_SLOTS", "4")
    monkeypatch.setenv("NODE_MAX_PARALLEL_GLOBAL", "16")
    get_settings.cache_clear()


def _settle(client, run_id: int, *, node_mode: bool) -> dict:
    if not node_mode:
        assert poll_once() == run_id
        return client.get(f"/runs/{run_id}").json()
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        poll_once()
        body = client.get(f"/runs/{run_id}").json()
        if body["status"] not in {"queued", "running"}:
            return body
        time.sleep(0.02)
    raise AssertionError(client.get(f"/runs/{run_id}").json())


def _statuses(body: dict) -> dict[str, str]:
    return {row["node_id"]: row["status"] for row in body["attempts"] if row["node_id"]}


def _python_branch_diamond(rule: str, selection: str, tmp_path) -> dict:
    return {
        "nodes": [
            _node("start", "start"),
            _node("gate", "python_branch", {"code": f"print('BRANCH {selection}')"}),
            _node("left", "bash", {"command": f"echo left > {tmp_path / 'left'}"}),
            _node("right", "bash", {"command": f"echo right > {tmp_path / 'right'}"}),
            _node("join", "bash", {"command": f"echo join > {tmp_path / 'join'}"}, trigger_rule=rule),
        ],
        "edges": [
            {"source": "start", "target": "gate"},
            {"source": "gate", "target": "left"},
            {"source": "gate", "target": "right"},
            {"source": "left", "target": "join"},
            {"source": "right", "target": "join"},
        ],
    }


def _branch_diamond(rule: str, tmp_path) -> dict:
    return {
        "nodes": [
            _node("start", "start"),
            _node(
                "produce",
                "bash",
                {"command": "printf '%s\\n' 'XCOM {\"ok\": true}'"},
                pass_output_to_downstream=True,
            ),
            _node(
                "gate",
                "branch",
                {"left_node": "produce", "left_field": "ok", "op": "==", "right": True},
            ),
            _node("left", "bash", {"command": f"echo left > {tmp_path / 'b_left'}"}),
            _node("right", "bash", {"command": f"echo right > {tmp_path / 'b_right'}"}),
            _node(
                "join",
                "bash",
                {"command": f"echo join > {tmp_path / 'b_join'}"},
                trigger_rule=rule,
            ),
        ],
        "edges": [
            {"source": "start", "target": "produce"},
            {"source": "produce", "target": "gate"},
            {"source": "gate", "target": "left", "label": "true"},
            {"source": "gate", "target": "right", "label": "false"},
            {"source": "left", "target": "join"},
            {"source": "right", "target": "join"},
        ],
    }


@pytest.mark.parametrize("node_mode", [False, True])
def test_python_branch_join_runs_when_one_side_succeeds(client, tmp_path, monkeypatch, node_mode):
    _engine(monkeypatch, node_mode)
    definition = _python_branch_diamond("none_failed_min_one_success", '"left"', tmp_path)
    dag_id = _publish(client, f"trigger-python-join-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)

    assert body["status"] == "success", body
    assert _statuses(body) == {
        "start": "success",
        "gate": "success",
        "left": "success",
        "right": "cancelled",
        "join": "success",
    }
    assert (tmp_path / "left").exists()
    assert not (tmp_path / "right").exists()
    assert (tmp_path / "join").exists()


@pytest.mark.parametrize("node_mode", [False, True])
def test_comparison_branch_join_runs_when_one_side_succeeds(client, tmp_path, monkeypatch, node_mode):
    _engine(monkeypatch, node_mode)
    definition = _branch_diamond("none_failed_min_one_success", tmp_path)
    dag_id = _publish(client, f"trigger-branch-join-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)

    assert body["status"] == "success", body
    statuses = _statuses(body)
    assert statuses["gate"] == "success"
    assert statuses["left"] == "success"
    assert statuses["right"] == "cancelled"
    assert statuses["join"] == "success"
    assert (tmp_path / "b_join").exists()


@pytest.mark.parametrize("node_mode", [False, True])
def test_empty_python_branch_join_cancels_without_stalling(client, tmp_path, monkeypatch, node_mode):
    _engine(monkeypatch, node_mode)
    definition = _python_branch_diamond("none_failed_min_one_success", "[]", tmp_path)
    dag_id = _publish(client, f"trigger-empty-join-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    started = time.monotonic()
    body = _settle(client, run_id, node_mode=node_mode)

    assert body["status"] == "success", body
    assert _statuses(body) == {
        "start": "success",
        "gate": "success",
        "left": "cancelled",
        "right": "cancelled",
        "join": "cancelled",
    }
    # The 5 s stall guard must never be the reason the run ends.
    assert time.monotonic() - started < 5
    assert "no_ready_nodes" not in str(body)


@pytest.mark.parametrize("node_mode", [False, True])
def test_all_success_join_still_cancels_an_unselected_side(client, tmp_path, monkeypatch, node_mode):
    _engine(monkeypatch, node_mode)
    definition = _python_branch_diamond("all_success", '"left"', tmp_path)
    dag_id = _publish(client, f"trigger-all-success-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)

    assert body["status"] == "success", body
    statuses = _statuses(body)
    assert statuses["left"] == "success"
    assert statuses["right"] == "cancelled"
    assert statuses["join"] == "cancelled"
    assert not (tmp_path / "join").exists()


@pytest.mark.parametrize("node_mode", [False, True])
def test_failure_cancels_none_failed_join_but_runs_all_done_cleanup(
    client, tmp_path, monkeypatch, node_mode
):
    _engine(monkeypatch, node_mode)
    definition = {
        "nodes": [
            _node("start", "start"),
            _node("boom", "bash", {"command": "exit 3"}),
            _node("guarded", "bash", {"command": f"echo guarded > {tmp_path / 'guarded'}"},
                  trigger_rule="none_failed_min_one_success"),
            _node("cleanup", "bash", {"command": f"echo cleaned > {tmp_path / 'cleanup'}"},
                  trigger_rule="all_done"),
        ],
        "edges": [
            {"source": "start", "target": "boom"},
            {"source": "boom", "target": "guarded"},
            {"source": "boom", "target": "cleanup"},
        ],
    }
    dag_id = _publish(client, f"trigger-failure-all-done-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)

    assert body["status"] == "failed", body
    statuses = _statuses(body)
    assert statuses["boom"] == "failed"
    assert statuses["guarded"] == "cancelled"
    assert statuses["cleanup"] == "success"
    assert not (tmp_path / "guarded").exists()
    assert (tmp_path / "cleanup").exists()


@pytest.mark.parametrize("node_mode", [False, True])
def test_a_failed_node_does_not_cancel_an_independent_branch(
    client, tmp_path, monkeypatch, node_mode
):
    """Airflow semantics: only the failed node's own downstream is settled.

    The independent sibling still runs to success, its own downstream runs,
    an ``all_done`` tail still runs, and the run ends failed because one node
    failed.
    """
    _engine(monkeypatch, node_mode)
    definition = {
        "nodes": [
            _node("start", "start"),
            _node("boom", "bash", {"command": "exit 3"}),
            _node("branch", "bash", {"command": f"echo branch > {tmp_path / 'branch'}"}),
            _node("after", "bash", {"command": f"echo after > {tmp_path / 'after'}"}),
            _node(
                "cleanup",
                "bash",
                {"command": f"echo cleaned > {tmp_path / 'cleanup'}"},
                trigger_rule="all_done",
            ),
        ],
        "edges": [
            {"source": "start", "target": "boom"},
            {"source": "start", "target": "branch"},
            {"source": "branch", "target": "after"},
            {"source": "branch", "target": "cleanup"},
        ],
    }
    dag_id = _publish(client, f"trigger-independent-branch-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)

    assert body["status"] == "failed", body
    statuses = _statuses(body)
    assert statuses["boom"] == "failed"
    assert statuses["branch"] == "success"
    assert statuses["after"] == "success"
    assert statuses["cleanup"] == "success"
    assert (tmp_path / "branch").exists()
    assert (tmp_path / "after").exists()
    assert (tmp_path / "cleanup").exists()


@pytest.mark.parametrize("node_mode", [False, True])
def test_a_failure_cancels_only_its_downstream_branch(
    client, tmp_path, monkeypatch, node_mode
):
    """A failing branch settles its own downstream as cancelled, not the whole run."""
    _engine(monkeypatch, node_mode)
    definition = {
        "nodes": [
            _node("start", "start"),
            _node("boom", "bash", {"command": "exit 3"}),
            _node("doomed", "bash", {"command": f"echo doomed > {tmp_path / 'doomed'}"}),
            _node("sibling", "bash", {"command": f"echo sibling > {tmp_path / 'sibling'}"}),
        ],
        "edges": [
            {"source": "start", "target": "boom"},
            {"source": "boom", "target": "doomed"},
            {"source": "start", "target": "sibling"},
        ],
    }
    dag_id = _publish(client, f"trigger-doomed-branch-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)

    assert body["status"] == "failed", body
    statuses = _statuses(body)
    assert statuses["boom"] == "failed"
    assert statuses["doomed"] == "cancelled"
    assert statuses["sibling"] == "success"
    assert not (tmp_path / "doomed").exists()
    assert (tmp_path / "sibling").exists()


def test_a_running_independent_branch_finishes_after_a_node_failure(
    client, tmp_path, monkeypatch
):
    """A running parallel sibling keeps its slot and finishes instead of being killed."""
    _engine(monkeypatch, True)
    definition = {
        "nodes": [
            _node("start", "start"),
            _node("boom", "bash", {"command": "exit 3"}),
            _node("slow", "bash", {"command": f"sleep 2; echo slow > {tmp_path / 'slow'}"}),
        ],
        "edges": [
            {"source": "start", "target": "boom"},
            {"source": "start", "target": "slow"},
        ],
    }
    dag_id = _publish(client, "trigger-running-sibling", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=True)

    assert body["status"] == "failed", body
    statuses = _statuses(body)
    assert statuses["boom"] == "failed"
    assert statuses["slow"] == "success"
    assert (tmp_path / "slow").exists()


def test_user_cancel_still_cancels_a_running_all_done_tail(client, monkeypatch):
    """A real run cancel must still stop a running all_done node."""
    _engine(monkeypatch, True)
    definition = {
        "nodes": [
            _node("start", "start"),
            _node(
                "tail",
                "bash",
                {"command": "sleep 30"},
                trigger_rule="all_done",
            ),
        ],
        "edges": [{"source": "start", "target": "tail"}],
    }
    dag_id = _publish(client, "trigger-user-cancel-all-done", definition)
    run_id = _trigger(client, dag_id)
    thread = threading.Thread(target=poll_once, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    running = False
    while time.monotonic() < deadline:
        row = next(
            (item for item in client.get(f"/runs/{run_id}").json()["attempts"]
             if item["node_id"] == "tail"),
            None,
        )
        if row is not None and row["status"] == "running":
            running = True
            break
        time.sleep(0.02)
    assert running, "all_done tail never started"
    assert client.post(f"/runs/{run_id}/cancel").status_code == 200
    thread.join(timeout=10)
    assert not thread.is_alive()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "cancelled", body
    assert _statuses(body)["tail"] == "cancelled"


@pytest.mark.parametrize("node_mode", [False, True])
def test_all_done_runs_after_a_successful_parent_too(client, tmp_path, monkeypatch, node_mode):
    _engine(monkeypatch, node_mode)
    definition = {
        "nodes": [
            _node("start", "start"),
            _node("first", "bash", {"command": "true"}),
            _node("tail", "bash", {"command": f"echo tail > {tmp_path / 'tail'}"},
                  trigger_rule="all_done"),
        ],
        "edges": [
            {"source": "start", "target": "first"},
            {"source": "first", "target": "tail"},
        ],
    }
    dag_id = _publish(client, f"trigger-all-done-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)

    assert body["status"] == "success", body
    assert _statuses(body)["tail"] == "success"
    assert (tmp_path / "tail").exists()


def test_invalid_trigger_rule_is_422_on_publish_and_debug(client, tmp_path):
    definition = {
        "nodes": [
            _node("start", "start"),
            _node(
                "bad",
                "bash",
                {"command": "true"},
                trigger_rule="all_successes",
            ),
        ],
        "edges": [{"source": "start", "target": "bad"}],
    }
    created = client.post("/dags", json={"name": "trigger-invalid"})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]

    published = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert published.status_code == 422, published.text
    assert "trigger_rule" in published.text

    debug = client.post(f"/dags/{dag_id}/debug", json={"definition": definition})
    assert debug.status_code == 422, debug.text
    assert "trigger_rule" in debug.text

    dry = client.post(f"/dags/{dag_id}/dry-run", json={"definition": definition})
    assert dry.status_code == 422, dry.text


def test_clear_and_dry_run_keep_working_with_a_join(
    client, tmp_path, sequential_executor_for_legacy_tests
):
    definition = _python_branch_diamond("none_failed_min_one_success", '"left"', tmp_path)
    dag_id = _publish(client, "trigger-clear-dry", definition)
    run_id = _trigger(client, dag_id)
    assert poll_once() == run_id
    assert client.get(f"/runs/{run_id}").json()["status"] == "success"

    cleared = client.post(
        f"/runs/{run_id}/clear",
        json={"confirm_text": CLEAR_CONFIRM_TEXT, "actor": "ada"},
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["status"] == "queued"
    assert poll_once() == run_id
    rerun = client.get(f"/runs/{run_id}").json()
    assert rerun["status"] == "success", rerun
    assert _statuses(rerun)["join"] == "success"

    dry = client.post(f"/dags/{dag_id}/dry-run", json={"definition": definition})
    assert dry.status_code == 201, dry.text
    assert dry.json()["status"] != "queued"
