"""Phase B1: reschedule foundation, Wait modes, and sensor state."""

from __future__ import annotations

import time
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import update

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.run import Run, RunStatus
from app.models.runtime_counter import RUNTIME_COUNTER_ID, RuntimeCounter
from app.services import node_executor
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.sftp_sensor import (
    Controls,
    MAX_POKE_INTERVAL_SECONDS,
    Watch,
    WatchRejected,
    _poke_once,
    parse_controls,
)
from app.services.operators.timedelta import (
    MAX_WAIT_SECONDS,
    WaitRejected,
    check as check_timedelta,
    resolve_wait,
)
from app.services.xcom import TemplateScope
from app.worker import poll_once


@pytest.fixture()
def node_mode(monkeypatch):
    monkeypatch.setenv("NODE_LEVEL_CONCURRENCY", "1")
    monkeypatch.setenv("NODE_CANCEL_POLL_MS", "50")
    monkeypatch.setenv("NODE_LEASE_TTL_SECONDS", "60")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def _version(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 5})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int) -> int:
    response = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _attempt(client, run_id: int, node_id: str) -> dict:
    body = client.get(f"/runs/{run_id}").json()
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _wait(node_id: str = "wait", seconds: float = 0.3, **config) -> dict:
    return {
        "id": node_id,
        "display_name": node_id,
        "operator": "timedelta",
        "config": {"seconds": seconds, **config},
    }


def test_wait_parks_without_a_slot_then_wakes(client, node_mode, tmp_path):
    marker = tmp_path / "after-wait"
    dag_id = _version(
        client,
        "b1-wait-wake",
        {
            "nodes": [
                _wait(seconds=0.3),
                {
                    "id": "later",
                    "display_name": "later",
                    "operator": "bash",
                    "config": {"command": f"echo ran > {marker}"},
                },
            ],
            "edges": [{"source": "wait", "target": "later"}],
        },
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running"
    wait = _attempt(client, run_id, "wait")
    assert wait["status"] == "rescheduled"
    assert wait["reschedule_at"] is not None
    assert wait["first_started_at"] is not None
    assert wait["lease_expires_at"] is None
    assert wait["reschedule_summary"].startswith("wait 0.3s")
    listed = client.get("/node-runs", params={"kind": "formal", "status": "rescheduled"})
    assert listed.status_code == 200, listed.text
    row = next(item for item in listed.json()["items"] if item["attempt_id"] == wait["id"])
    assert row["status"] == "rescheduled"
    assert row["reschedule_at"].replace("Z", "+00:00") == wait["reschedule_at"]
    assert row["reschedule_summary"] == wait["reschedule_summary"]
    with get_session_factory()() as session:
        counter = session.get(RuntimeCounter, RUNTIME_COUNTER_ID)
        assert counter is None or counter.running_nodes == 0
    assert not marker.exists()

    time.sleep(0.4)
    for _ in range(5):
        poll_once()
        body = client.get(f"/runs/{run_id}").json()
        if body["status"] != "running":
            break
        time.sleep(0.1)
    assert body["status"] == "success", body
    assert _attempt(client, run_id, "wait")["status"] == "success"
    assert _attempt(client, run_id, "later")["status"] == "success"
    assert marker.read_text(encoding="utf-8").strip() == "ran"
    log = client.get(f"/runs/{run_id}/attempts/{wait['id']}/log").json()["content"]
    assert "next check at" in log
    assert "wake: continuing after reschedule" in log
    assert "timedelta exited with code 0" in log


def test_wait_modes_resolve_to_the_expected_instant():
    start = datetime(2026, 12, 11, 0, 0, tzinfo=timezone.utc)
    duration = resolve_wait(
        {"seconds": 30},
        first_started_at=start,
        run_scheduled_for=None,
        run_created_at=None,
        now=start,
    )
    assert duration.mode == "duration"
    assert duration.target == start + timedelta(seconds=30)

    relative = resolve_wait(
        {"mode": "relative_schedule", "offset_seconds": 600},
        first_started_at=start,
        run_scheduled_for=start + timedelta(hours=1),
        run_created_at=start,
        now=start,
    )
    assert relative.target == start + timedelta(hours=1, minutes=10)

    target = resolve_wait(
        {
            "mode": "target_time",
            "target_time": "2026-12-11 09:30:00",
            "timezone": "Asia/Macau",
        },
        first_started_at=start,
        run_scheduled_for=None,
        run_created_at=None,
        now=start,
    )
    assert target.target == datetime(2026, 12, 11, 1, 30, tzinfo=timezone.utc)


def test_wait_static_check_rejects_overflowing_values():
    env = CheckEnv(parents=set(), scope=TemplateScope({}, {}))
    overflows = (
        {"seconds": 1e308},
        {"seconds": 86_400_000_000_000},
        {"seconds": float("inf")},
        {"seconds": float("nan")},
        {"seconds": -1},
        {"mode": "relative_schedule", "offset_seconds": 1e308},
        {"mode": "relative_schedule", "offset_seconds": 86_400_000_000_000},
    )
    for config in overflows:
        reason = check_timedelta(config, env)
        assert reason is not None, config
    assert check_timedelta({"seconds": 0}, env) is None
    assert check_timedelta({"seconds": MAX_WAIT_SECONDS}, env) is None
    with pytest.raises(WaitRejected):
        resolve_wait(
            {"seconds": 1e308},
            first_started_at=None,
            run_scheduled_for=None,
            run_created_at=None,
        )


def test_overflowing_wait_fails_one_attempt_without_stopping_the_worker(
    client, node_mode, tmp_path
):
    bad_dag = _version(
        client,
        "b1-wait-overflow",
        {
            "nodes": [
                _wait(seconds=1e308),
                {
                    "id": "later",
                    "display_name": "later",
                    "operator": "bash",
                    "config": {"command": "echo no"},
                },
            ],
            "edges": [{"source": "wait", "target": "later"}],
        },
    )
    bad_run = _trigger(client, bad_dag)
    started = time.monotonic()
    assert poll_once() is not None
    assert time.monotonic() - started < 5
    bad = client.get(f"/runs/{bad_run}").json()
    assert bad["status"] == "failed", bad
    wait = _attempt(client, bad_run, "wait")
    assert wait["status"] == "failed"
    log = client.get(f"/runs/{bad_run}/attempts/{wait['id']}/log").json()["content"]
    assert "must not exceed" in log

    marker = tmp_path / "worker-alive"
    good_dag = _version(
        client,
        "b1-worker-alive",
        {
            "nodes": [
                {
                    "id": "ok",
                    "display_name": "ok",
                    "operator": "bash",
                    "config": {"command": f"echo alive > {marker}"},
                }
            ],
            "edges": [],
        },
    )
    good_run = _trigger(client, good_dag)
    for _ in range(5):
        poll_once()
        good = client.get(f"/runs/{good_run}").json()
        if good["status"] != "running":
            break
        time.sleep(0.1)
    assert good["status"] == "success", good
    assert marker.read_text(encoding="utf-8").strip() == "alive"


def test_sftp_poke_interval_rejects_out_of_range_values():
    for value in (
        -1,
        4.9,
        86_401,
        1e308,
        86_400_000_000_000,
        float("inf"),
        float("nan"),
    ):
        with pytest.raises(WatchRejected):
            parse_controls({"poke_interval_seconds": value})
    controls = parse_controls({"poke_interval_seconds": MAX_POKE_INTERVAL_SECONDS})
    assert controls.poke_interval_seconds == MAX_POKE_INTERVAL_SECONDS


def test_wait_timeout_counts_from_first_start(client, node_mode):
    dag_id = _version(
        client,
        "b1-wait-timeout",
        {
            "nodes": [
                _wait(seconds=0.8, timeout_seconds=0.3),
                {
                    "id": "later",
                    "display_name": "later",
                    "operator": "bash",
                    "config": {"command": "echo no"},
                },
            ],
            "edges": [{"source": "wait", "target": "later"}],
        },
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    wait = _attempt(client, run_id, "wait")
    assert wait["status"] == "rescheduled"
    time.sleep(0.9)
    for _ in range(5):
        poll_once()
        body = client.get(f"/runs/{run_id}").json()
        if body["status"] != "running":
            break
        time.sleep(0.1)
    assert body["status"] == "failed", body
    wait = _attempt(client, run_id, "wait")
    assert wait["status"] == "failed"
    assert wait["failure_cause"] == "timeout"
    log = client.get(f"/runs/{run_id}/attempts/{wait['id']}/log").json()["content"]
    assert "timeout" in log
    assert _attempt(client, run_id, "later")["status"] == "cancelled"


def test_wait_soft_fail_timeout_is_cancelled(client, node_mode):
    dag_id = _version(
        client,
        "b1-wait-soft-fail",
        {
            "nodes": [
                _wait(seconds=0.8, timeout_seconds=0.3, soft_fail=True),
                {
                    "id": "later",
                    "display_name": "later",
                    "operator": "bash",
                    "config": {"command": "echo no"},
                },
            ],
            "edges": [{"source": "wait", "target": "later"}],
        },
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    time.sleep(0.9)
    for _ in range(5):
        poll_once()
        body = client.get(f"/runs/{run_id}").json()
        if body["status"] != "running":
            break
        time.sleep(0.1)
    # soft_fail skips the node; the default all_success tail is cancelled too,
    # and the reachable graph has no work left, so the run is a normal success.
    assert body["status"] == "success", body
    wait = _attempt(client, run_id, "wait")
    assert wait["status"] == "cancelled"
    assert wait["failure_cause"] == "timeout"
    assert _attempt(client, run_id, "later")["status"] == "cancelled"


def test_stall_guard_exempts_a_future_reschedule(client, node_mode):
    dag_id = _version(
        client,
        "b1-wait-stall",
        {
            "nodes": [
                _wait(seconds=120),
                {
                    "id": "later",
                    "display_name": "later",
                    "operator": "bash",
                    "config": {"command": "echo no"},
                },
            ],
            "edges": [{"source": "wait", "target": "later"}],
        },
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    assert _attempt(client, run_id, "wait")["status"] == "rescheduled"
    with get_session_factory()() as session:
        session.execute(
            update(Run)
            .where(Run.id == run_id)
            .values(
                last_progress_at=datetime.now(timezone.utc) - timedelta(hours=4)
            )
        )
        session.commit()
    assert node_executor.finalize_run_if_done(run_id) is None
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running"


def test_wake_log_is_throttled_after_the_first_round(client, node_mode):
    dag_id = _version(
        client,
        "b1-wake-log-throttle",
        {
            "nodes": [
                _wait(seconds=120),
                {
                    "id": "later",
                    "display_name": "later",
                    "operator": "bash",
                    "config": {"command": "echo no"},
                },
            ],
            "edges": [{"source": "wait", "target": "later"}],
        },
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    wait = _attempt(client, run_id, "wait")
    assert wait["status"] == "rescheduled"
    with get_session_factory()() as session:
        attempt = session.get(Attempt, wait["id"])
        assert attempt is not None
        state = dict(attempt.sensor_state or {})
        state["__round__"] = 2
        attempt.sensor_state = state
        attempt.reschedule_at = datetime.now(timezone.utc) - timedelta(seconds=1)
        session.commit()
    assert node_executor.wake_due_reschedules() == 1
    log = client.get(f"/runs/{run_id}/attempts/{wait['id']}/log").json()["content"]
    assert "wake: continuing after reschedule" not in log


def test_cancel_and_clear_a_rescheduled_wait(client, node_mode):
    dag_id = _version(
        client,
        "b1-wait-cancel",
        {
            "nodes": [
                _wait(seconds=120),
                {
                    "id": "later",
                    "display_name": "later",
                    "operator": "bash",
                    "config": {"command": "echo no"},
                },
            ],
            "edges": [{"source": "wait", "target": "later"}],
        },
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    assert _attempt(client, run_id, "wait")["status"] == "rescheduled"
    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    wait = _attempt(client, run_id, "wait")
    assert wait["status"] == "cancelled"
    assert wait["error_summary"] == "cancelled"
    cleared = client.post(
        f"/runs/{run_id}/clear",
        json={
            "confirm_text": "I understand there is no automatic rollback, and I confirm.",
            "cascade": True,
        },
    )
    assert cleared.status_code == 200, cleared.text
    body = cleared.json()
    assert body["status"] == "queued"
    wait = next(
        row
        for row in body["attempts"]
        if row["node_id"] == "wait" and not row["read_only"]
    )
    assert wait["status"] == "queued"


def test_mark_success_freezes_a_rescheduled_attempt(client, node_mode):
    dag_id = _version(
        client,
        "b1-wait-mark-success",
        {
            "nodes": [
                _wait(seconds=120),
                {
                    "id": "later",
                    "display_name": "later",
                    "operator": "bash",
                    "config": {"command": "echo no"},
                },
            ],
            "edges": [{"source": "wait", "target": "later"}],
        },
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    wait = _attempt(client, run_id, "wait")
    assert wait["status"] == "rescheduled"
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        assert run is not None
        run.status = RunStatus.FAILED
        session.commit()
    marked = client.post(f"/runs/{run_id}/nodes/wait/mark-success")
    assert marked.status_code == 200, marked.text
    body = marked.json()
    # Mark Node Success freezes the rescheduled attempt as a manual success.
    assert _attempt(client, run_id, "wait")["status"] == "success"
    assert _attempt(client, run_id, "wait")["read_only"] is True
    assert _attempt(client, run_id, "wait")["marked_success_by"] == "local-admin"
    assert _attempt(client, run_id, "wait")["marked_success_at"] is not None
    # The downstream node was never executed, so the run stays failed.
    assert body["status"] == "failed"
    assert body["manual_marks"]["scope"] == "nodes"


def test_debug_wait_previews_instead_of_blocking(client):
    dag_id = _version(
        client,
        "b1-wait-debug-preview",
        {
            "nodes": [
                _wait(seconds=120),
                {
                    "id": "later",
                    "display_name": "later",
                    "operator": "bash",
                    "config": {"command": "echo preview"},
                },
            ],
            "edges": [{"source": "wait", "target": "later"}],
        },
    )
    started = time.monotonic()
    debug = client.post(f"/dags/{dag_id}/debug", json={})
    assert debug.status_code == 201, debug.text
    assert time.monotonic() - started < 3
    body = debug.json()
    assert body["status"] == "success", body
    run_id = body["id"]
    wait = _attempt(client, run_id, "wait")
    assert wait["status"] == "success"
    log = client.get(f"/runs/{run_id}/attempts/{wait['id']}/log").json()["content"]
    assert "preview: would reschedule" in log


class _FakeSensor:
    host_name = "fake-host"

    def __init__(self, sizes: dict[str, int]) -> None:
        self.sizes = sizes
        self.calls = 0

    def list_dir(self, _remote_dir: str):
        self.calls += 1

        class Entry:
            def __init__(self, name: str, size: int) -> None:
                self.name = name
                self.size = size

        return [Entry(name, size) for name, size in self.sizes.items()]


def _ctx(tmp_path, sensor_state=None, preview=False):
    return AttemptCtx(
        operator="sftp_sensor",
        run_id=1,
        dag_id=1,
        attempt_id=1,
        node_id="wait",
        config={},
        visible={},
        log_path=tmp_path / "sensor.log",
        cancel=None,  # type: ignore[arg-type]
        timeout_seconds=None,
        run_dir=tmp_path,
        parents=set(),
        typed={},
        outgoing=(),
        sensor_state=sensor_state or {},
        node_mode=True,
        preview=preview,
    )


def test_sftp_sensor_state_survives_a_wake(tmp_path):
    watch = Watch(host="fake", remote_path="/incoming", match_pattern="*.csv")
    controls = Controls(
        poke_interval_seconds=5, soft_fail=False, require_stable=True
    )
    sensor = _FakeSensor({"orders.csv": 10})
    first = _poke_once(_ctx(tmp_path), sensor, watch, controls, "/incoming *.csv")
    assert first.status == "reschedule"
    assert first.sensor_state["prev_sizes"] == {"orders.csv": 10}
    assert first.wake_at is not None
    second = _poke_once(
        _ctx(tmp_path, first.sensor_state), sensor, watch, controls, "/incoming *.csv"
    )
    assert second.status == "success"
    log = (tmp_path / "sensor.log").read_text(encoding="utf-8")
    assert "matched_path" in log


def test_sftp_sensor_require_stable_false_accepts_first_listing(tmp_path):
    watch = Watch(host="fake", remote_path="/incoming", match_pattern="*.csv")
    controls = Controls(
        poke_interval_seconds=5, soft_fail=False, require_stable=False
    )
    sensor = _FakeSensor({"orders.csv": 10})
    outcome = _poke_once(_ctx(tmp_path), sensor, watch, controls, "/incoming *.csv")
    assert outcome.status == "success"
