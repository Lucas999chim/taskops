"""Non-blocking node pool and graceful SIGTERM shutdown for the worker loop."""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import textwrap
import threading
import time
from datetime import datetime

import pytest

from app import worker
from app.config import BACKEND_ROOT, get_settings
from app.services import node_executor
from app.services.node_executor import NodeSlotPool


@pytest.fixture()
def node_env(monkeypatch):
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
        }
        values.update(overrides)
        for key, value in values.items():
            monkeypatch.setenv(key, value)
        get_settings.cache_clear()

    apply()
    yield apply
    get_settings.cache_clear()


def _version(client, name: str, definition: dict) -> int:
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


def _fan_out(name: str, commands: dict[str, str]) -> dict:
    nodes = [{"id": "start", "display_name": "start", "operator": "start", "config": {}}]
    edges = []
    for node_id, command in commands.items():
        nodes.append(
            {
                "id": node_id,
                "display_name": node_id,
                "operator": "bash",
                "config": {"command": command},
            }
        )
        edges.append({"source": "start", "target": node_id})
    return {"nodes": nodes, "edges": edges}


def _attempt_status(client, run_id: int, node_id: str) -> str:
    body = client.get(f"/runs/{run_id}").json()
    for row in body["attempts"]:
        if row["node_id"] == node_id:
            return row["status"]
    return "unknown"


def _drive_until(
    client,
    pool: NodeSlotPool,
    run_id: int,
    status: str,
    timeout: float = 20.0,
) -> dict:
    """Keep polling the pool until the run reaches ``status``."""
    deadline = time.monotonic() + timeout
    body = client.get(f"/runs/{run_id}").json()
    while time.monotonic() < deadline:
        worker.poll_once(pool)
        body = client.get(f"/runs/{run_id}").json()
        if body["status"] == status:
            return body
        time.sleep(0.1)
    return body


def test_poll_returns_while_the_only_slot_is_busy(client, node_env, monkeypatch):
    """One long node must not stall the poll lane or the schedule tick."""
    node_env(WORKER_NODE_SLOTS="1", NODE_MAX_PARALLEL_PER_RUN="2", NODE_MAX_PARALLEL_GLOBAL="2")
    dag_id = _version(
        client,
        "nonblocking-single-slot",
        _fan_out("single", {"first": "sleep 4", "second": "sleep 4"}),
    )
    run_id = _trigger(client, dag_id)
    ticks: list[float] = []
    monkeypatch.setattr(worker, "tick_schedules", lambda: ticks.append(time.monotonic()))

    pool = NodeSlotPool(worker_id="worker-nonblock", slots=1)
    try:
        started = time.monotonic()
        assert worker.poll_once(pool) is not None
        assert time.monotonic() - started < 3.0, "poll waited for the long node"
        assert pool.in_flight == 1
        assert ticks
        # A blocking poll would have finished the long node before returning.
        assert _attempt_status(client, run_id, "first") == "running"

        # The node is still running; a second poll must still tick schedules
        # and return immediately without claiming a second slot.
        time.sleep(0.2)
        started = time.monotonic()
        worker.poll_once(pool)
        assert time.monotonic() - started < 3.0, "poll waited for the long node"
        assert len(ticks) >= 2
        assert pool.in_flight == 1
        assert _attempt_status(client, run_id, "first") == "running"

        body = _drive_until(client, pool, run_id, "success")
        assert body["status"] == "success", body
        for node_id in ("first", "second"):
            assert _attempt_status(client, run_id, node_id) == "success"
        assert len(ticks) >= 3
    finally:
        assert pool.close(5) is True


def test_a_free_slot_claims_a_second_run_while_the_first_is_busy(client, node_env):
    """A queued run started during a long node is claimed on the next poll."""
    node_env(WORKER_NODE_SLOTS="2", NODE_MAX_PARALLEL_PER_RUN="2", NODE_MAX_PARALLEL_GLOBAL="4")
    first_dag = _version(
        client,
        "nonblocking-run-a",
        _fan_out("run-a", {"slow": "sleep 4"}),
    )
    second_dag = _version(
        client,
        "nonblocking-run-b",
        _fan_out("run-b", {"quick": "true"}),
    )
    first_run = _trigger(client, first_dag)
    pool = NodeSlotPool(worker_id="worker-nonblock", slots=2)
    try:
        assert worker.poll_once(pool) is not None
        assert pool.in_flight == 1, "the first run should hold one of two slots"

        second_run = _trigger(client, second_dag)
        started = time.monotonic()
        assert worker.poll_once(pool) is not None
        assert time.monotonic() - started < 3.0, "poll waited for the busy run"
        assert _attempt_status(client, first_run, "slow") == "running"

        # The second run took the free slot without waiting for the slow node.
        body = _drive_until(client, pool, second_run, "success", timeout=10)
        assert body["status"] == "success", body
        first_body = _drive_until(client, pool, first_run, "success")
        assert first_body["status"] == "success", first_body
    finally:
        assert pool.close(5) is True


def test_pool_reap_frees_a_slot_after_an_unexpected_future_error(monkeypatch):
    """A future exception must be logged and removed, never leak the slot."""
    monkeypatch.setattr(node_executor, "activate_queued_node_run", lambda _worker: 1)
    monkeypatch.setattr(node_executor, "_next_owned_running", lambda _seen, _worker: None)
    monkeypatch.setattr(
        node_executor, "claim_next_ready_executable_node", lambda _worker: 77
    )

    def explode(_attempt_id: int, _worker_id: str | None = None) -> str:
        raise RuntimeError("slot boom")

    monkeypatch.setattr(node_executor, "execute_claimed_node", explode)
    pool = NodeSlotPool(worker_id="worker-unit", slots=1)
    try:
        assert pool.fill() == 77
        deadline = time.monotonic() + 5
        while pool.in_flight and time.monotonic() < deadline:
            assert pool.reap() in (0, 1)
            if pool.in_flight:
                time.sleep(0.01)
        assert pool.in_flight == 0
        # The failed attempt is no longer masked from a future retry claim.
        assert 77 not in pool._attempted
    finally:
        pool.shutdown()


def test_sigterm_stops_the_worker_without_claiming_again(tmp_path):
    """SIGTERM sets the stop flag, drains the pool, and exits cleanly."""
    marker = tmp_path / "polls.txt"
    script = tmp_path / "run_worker_loop.py"
    script.write_text(
        textwrap.dedent(
            f"""
            import logging
            import sys
            from pathlib import Path

            sys.path.insert(0, {str(BACKEND_ROOT)!r})
            import app.worker as worker

            logging.basicConfig(
                level=logging.INFO,
                format="%(asctime)s %(levelname)s %(name)s %(message)s",
            )

            worker.init_db = lambda: None
            worker.sweep_retention_logged = lambda: {{"xcom_rows": 0, "log_files": 0}}
            marker = Path({str(marker)!r})

            def fake_poll_once(pool=None):
                with marker.open("a") as handle:
                    handle.write("poll\\n")
                    handle.flush()
                return None

            worker.poll_once = fake_poll_once
            worker.run_loop()
            """
        )
    )
    env = {
        **os.environ,
        "WORKER_POLL_INTERVAL_SECONDS": "0.05",
        "WORKER_RETRY_SECONDS": "0.05",
        "WORKER_SHUTDOWN_GRACE_SECONDS": "5",
    }
    process = subprocess.Popen(
        [sys.executable, str(script)],
        cwd=str(BACKEND_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if marker.exists() and marker.read_text().count("poll") >= 1:
                break
            assert process.poll() is None, process.stderr.read()
            time.sleep(0.05)
        else:
            raise AssertionError("worker loop never polled")

        process.send_signal(signal.SIGTERM)
        stdout, stderr = process.communicate(timeout=15)
        assert process.returncode == 0, (stdout, stderr)
        assert "received signal" in stderr

        before = marker.read_text().count("poll")
        time.sleep(0.3)
        assert marker.read_text().count("poll") == before, "worker kept polling"
    finally:
        if process.poll() is None:
            process.kill()
            process.communicate()


def test_poll_does_not_claim_after_a_stop_request(client, monkeypatch):
    """A SIGTERM between polls must not start another run."""
    claims: list[str] = []
    monkeypatch.setattr(worker, "tick_schedules", lambda: None)
    monkeypatch.setattr(worker, "node_mode_work_pending", lambda: False)
    monkeypatch.setattr(worker, "recover_stale_runs", lambda: None)
    monkeypatch.setattr(worker, "sweep_dead_slots", lambda: None)
    monkeypatch.setattr(worker, "sweep_idle_run_directories", lambda: None)
    monkeypatch.setattr(worker, "claim_next_job", lambda: claims.append("claim"))
    worker._stop_event.set()
    try:
        assert worker.poll_once() is None
    finally:
        worker._stop_event.clear()
    assert claims == []


def test_pool_fill_does_not_claim_after_a_stop_request(monkeypatch):
    """The pool's own claim loop honours the shutdown predicate too."""

    def forbidden(*_args, **_kwargs):
        raise AssertionError("claimed work after shutdown")

    monkeypatch.setattr(node_executor, "activate_queued_node_run", forbidden)
    monkeypatch.setattr(node_executor, "claim_next_ready_executable_node", forbidden)
    pool = NodeSlotPool(
        worker_id="worker-stop",
        slots=2,
        should_stop=lambda: True,
    )
    try:
        assert pool.fill() is None
    finally:
        pool.shutdown()


def test_pool_fill_stops_between_claims_after_a_stop_request(monkeypatch):
    """A SIGTERM between two free-slot claims must leave the rest unclaimed."""
    claims: list[int] = []

    def claim(_worker_id: str | None = None) -> int:
        claims.append(101)
        return 101

    monkeypatch.setattr(node_executor, "activate_queued_node_run", lambda _worker: None)
    monkeypatch.setattr(node_executor, "_next_owned_running", lambda _seen, _worker: None)
    monkeypatch.setattr(node_executor, "claim_next_ready_executable_node", claim)
    monkeypatch.setattr(
        node_executor, "execute_claimed_node", lambda _attempt, _worker=None: "ok"
    )
    pool = NodeSlotPool(
        worker_id="worker-midstop",
        slots=2,
        should_stop=lambda: bool(claims),
    )
    try:
        assert pool.fill() == 101
        assert len(claims) == 1, "fill kept claiming after shutdown was requested"
    finally:
        pool.shutdown()


def test_node_tick_honours_should_stop_before_claiming(client, node_env):
    """The blocking lane forwards should_stop, so a stop signal claims nothing."""
    node_env(
        WORKER_NODE_SLOTS="2",
        NODE_MAX_PARALLEL_PER_RUN="2",
        NODE_MAX_PARALLEL_GLOBAL="2",
    )
    dag_id = _version(
        client,
        "node-tick-stop",
        _fan_out("node-tick-stop", {"blocked": "true"}),
    )
    run_id = _trigger(client, dag_id)

    assert (
        node_executor.node_tick(
            worker_id="worker-nodetick", should_stop=lambda: True
        )
        is None
    )

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "queued"
    assert {row["status"] for row in body["attempts"]} == {"queued"}


def test_inflight_sigterm_stops_claiming_the_next_node(client, node_env):
    """SIGTERM while a node runs: drain it, never claim its sibling."""
    node_env(
        WORKER_NODE_SLOTS="1",
        NODE_MAX_PARALLEL_PER_RUN="2",
        NODE_MAX_PARALLEL_GLOBAL="2",
    )
    dag_id = _version(
        client,
        "inflight-sigterm",
        _fan_out("inflight", {"slow": "sleep 4", "later": "true"}),
    )
    run_id = _trigger(client, dag_id)
    stop = threading.Event()
    pool = NodeSlotPool(
        worker_id="worker-inflight",
        slots=1,
        should_stop=stop.is_set,
    )
    try:
        assert worker.poll_once(pool) is not None
        assert pool.in_flight == 1
        running = [
            node_id
            for node_id in ("slow", "later")
            if _attempt_status(client, run_id, node_id) == "running"
        ]
        assert running, "no node was claimed"
        pending = next(node for node in ("slow", "later") if node not in running)
        assert _attempt_status(client, run_id, pending) == "queued"

        stop.set()
        started = time.monotonic()
        assert worker.poll_once(pool) is None
        assert time.monotonic() - started < 3.0, "poll waited while shutting down"
        assert _attempt_status(client, run_id, pending) == "queued"
        assert _attempt_status(client, run_id, running[0]) == "running"

        deadline = time.monotonic() + 10
        while pool.in_flight and time.monotonic() < deadline:
            pool.reap()
            time.sleep(0.05)
        assert pool.in_flight == 0
        # The freed slot is not reused after the stop request.
        assert pool.fill() is None
        assert _attempt_status(client, run_id, pending) == "queued"
    finally:
        pool.shutdown()


def test_pool_close_reports_when_the_grace_window_expires(client, node_env):
    """Grace expiry leaves the attempt owned; its lease must expire instead."""
    node_env(
        WORKER_NODE_SLOTS="1",
        NODE_MAX_PARALLEL_PER_RUN="2",
        NODE_MAX_PARALLEL_GLOBAL="2",
    )
    dag_id = _version(client, "grace-expiry", _fan_out("grace", {"slow": "sleep 4"}))
    run_id = _trigger(client, dag_id)
    pool = NodeSlotPool(worker_id="worker-grace", slots=1)
    try:
        assert worker.poll_once(pool) is not None
        assert pool.in_flight == 1
        started = time.monotonic()
        assert pool.close(0.05) is False
        assert time.monotonic() - started < 3.0
        assert _attempt_status(client, run_id, "slow") == "running"
    finally:
        pool.shutdown()
    assert _attempt_status(client, run_id, "slow") == "success"


def _schedule_clock(monkeypatch, moment: datetime) -> dict[str, datetime]:
    state = {"now": moment}
    monkeypatch.setattr("app.services.schedule.utcnow", lambda: state["now"])
    return state


def test_worker_poll_fires_a_due_schedule_without_an_api_tick(
    client, monkeypatch, sequential_executor_for_legacy_tests
):
    """The poll's real scheduler tick queues one formal run at the due minute."""
    clock = _schedule_clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _version(
        client,
        "worker-schedule-fire",
        _fan_out("schedule", {"only": "true"}),
    )
    saved = client.put(
        f"/dags/{dag_id}/schedule",
        json={"enabled": True, "daily_time": "09:00", "timezone": "UTC"},
    )
    assert saved.status_code == 200, saved.text

    clock["now"] = datetime(2026, 10, 15, 9, 0, 5)
    claimed = worker.poll_once()
    assert claimed is not None, "the worker poll did not fire the due schedule"
    body = client.get(f"/runs/{claimed}").json()
    assert body["status"] == "success"
    assert body["scheduled"] is True
    assert body["scheduled_for"] == "2026-10-15T09:00:00"
    assert body["triggered_by"] == "scheduler"

    runs = client.get(f"/dags/{dag_id}/runs").json()["items"]
    assert [item["id"] for item in runs] == [claimed]
    assert worker.poll_once() is None
    assert len(client.get(f"/dags/{dag_id}/runs").json()["items"]) == 1
