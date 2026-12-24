"""Claim heartbeat, periodic refresh, and stale running recovery."""

from __future__ import annotations

import asyncio
import threading
import time
from datetime import datetime, timedelta, timezone

from sqlalchemy import select

import pytest

from app.config import get_settings
from app.database import get_session_factory
from app.main import app, lifespan
from app.models.attempt import Attempt
from app.models.run import CLEAR_CONFIRM_TEXT, Run, RunStatus
from app.models.worker_heartbeat import WorkerHeartbeat
from app.services.heartbeat import (
    Heartbeat,
    current_worker_id,
    has_other_live_worker,
    latest_worker_heartbeat,
    record_heartbeat,
    record_worker_heartbeat,
    recover_stale_runs,
    touch_worker_heartbeat,
)
from app.services.job_claim import claim_next_job
from app.services.lifecycle import utcnow
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


def _dag(client, name: str, *, concurrency: int = 1, command: str = "true") -> int:
    created = client.post("/dags", json={"name": name, "concurrency": concurrency})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [{"id": "n", "display_name": "n", "operator": "bash", "config": {"command": command}}],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int) -> dict:
    response = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert response.status_code == 201, response.text
    return response.json()


def _row(run_id: int) -> dict:
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        assert run is not None
        attempts = list(
            session.scalars(
                select(Attempt).where(Attempt.run_id == run_id).order_by(Attempt.id.asc())
            ).all()
        )
        return {
            "status": run.status.value if isinstance(run.status, RunStatus) else str(run.status),
            "worker_id": run.worker_id,
            "heartbeat_at": run.heartbeat_at,
            "requeue_count": run.requeue_count,
            "started_at": run.started_at,
            "finished_at": run.finished_at,
            "attempts": [
                {
                    "status": attempt.status.value
                    if isinstance(attempt.status, RunStatus)
                    else str(attempt.status),
                    "read_only": bool(attempt.read_only),
                    "error_summary": attempt.error_summary,
                }
                for attempt in attempts
            ],
        }


def _age(run_id: int, seconds: float = 120) -> None:
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        assert run is not None
        run.heartbeat_at = utcnow() - timedelta(seconds=seconds)
        session.commit()


def _use(monkeypatch, **env: str) -> None:
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()


def test_claim_writes_worker_id_and_heartbeat(client):
    dag_id = _dag(client, "claim-beat")
    queued = _trigger(client, dag_id)
    assert queued["status"] == "queued"
    assert "worker_id" not in queued
    assert "heartbeat_at" not in queued

    assert claim_next_job(worker_id="worker-a") == queued["id"]
    row = _row(queued["id"])
    assert row["status"] == "running"
    assert row["worker_id"] == "worker-a"
    assert row["heartbeat_at"] is not None
    assert abs((utcnow() - row["heartbeat_at"]).total_seconds()) < 5
    assert row["requeue_count"] == 0
    assert row["attempts"][0]["status"] == "running"

    detail = client.get(f"/runs/{queued['id']}").json()
    assert detail["status"] == "running"
    assert "worker_id" not in detail
    assert "heartbeat_at" not in detail
    assert "requeue_count" not in detail


def test_record_heartbeat_moves_the_timestamp_for_the_owner_only(client):
    dag_id = _dag(client, "touch")
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job(worker_id="worker-a") == run_id
    _age(run_id, 30)
    stale = _row(run_id)["heartbeat_at"]

    assert record_heartbeat(run_id, "someone-else") is False
    assert _row(run_id)["heartbeat_at"] == stale

    assert record_heartbeat(run_id, "worker-a") is True
    fresh = _row(run_id)["heartbeat_at"]
    assert fresh is not None and stale is not None
    assert fresh > stale

    done = client.post(f"/runs/{run_id}/complete", json={"status": "success"})
    assert done.status_code == 200, done.text
    assert record_heartbeat(run_id, "worker-a") is False


def test_heartbeat_thread_refreshes_a_running_claim(client, monkeypatch):
    _use(monkeypatch, WORKER_HEARTBEAT_INTERVAL_SECONDS="0.05")
    dag_id = _dag(client, "thread")
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job(worker_id="worker-a") == run_id
    _age(run_id, 30)
    before = _row(run_id)["heartbeat_at"]

    beat = Heartbeat(run_id, "worker-a")
    try:
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            current = _row(run_id)["heartbeat_at"]
            if before is not None and current is not None and current > before:
                break
            time.sleep(0.05)
        else:
            raise AssertionError("heartbeat thread did not refresh heartbeat_at")
    finally:
        beat.close()


def test_heartbeat_thread_keeps_the_worker_row_fresh(client, monkeypatch):
    """A long legacy run blocks the poll lane; liveness must not age out."""
    _use(monkeypatch, WORKER_HEARTBEAT_INTERVAL_SECONDS="0.05")
    dag_id = _dag(client, "worker-row")
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job(worker_id="worker-a") == run_id
    record_worker_heartbeat(current_worker_id())
    with get_session_factory()() as session:
        row = session.get(WorkerHeartbeat, current_worker_id())
        assert row is not None
        stale = datetime.now(timezone.utc) - timedelta(minutes=5)
        row.last_seen_at = stale
        session.commit()

    beat = Heartbeat(run_id, "worker-a", touch_worker=True)
    try:
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            with get_session_factory()() as session:
                row = session.get(WorkerHeartbeat, current_worker_id())
                assert row is not None
                seen = row.last_seen_at
            if seen > stale:
                break
            time.sleep(0.05)
        else:
            raise AssertionError("heartbeat thread did not refresh worker_heartbeats")
    finally:
        beat.close()


def test_worker_poll_refreshes_worker_heartbeat_during_long_legacy_run(
    client, monkeypatch
):
    """The worker poll lane opts into worker liveness while a legacy run blocks."""
    _use(monkeypatch, WORKER_HEARTBEAT_INTERVAL_SECONDS="0.05")
    dag_id = _dag(client, "worker-poll-liveness", command="sleep 1.2")
    run_id = _trigger(client, dag_id)["id"]

    poll = threading.Thread(target=poll_once, daemon=True)
    poll.start()
    try:
        deadline = time.monotonic() + 6
        stale = datetime.now(timezone.utc) - timedelta(minutes=5)
        while time.monotonic() < deadline:
            with get_session_factory()() as session:
                run = session.get(Run, run_id)
                row = session.get(WorkerHeartbeat, current_worker_id())
                if (
                    run is not None
                    and run.status == RunStatus.RUNNING
                    and row is not None
                ):
                    row.last_seen_at = stale
                    session.commit()
                    break
            if not poll.is_alive():
                raise AssertionError("worker poll finished before the run was running")
            time.sleep(0.02)
        else:
            raise AssertionError("worker poll did not start the legacy run")

        refreshed_while_running = False
        while time.monotonic() < deadline and poll.is_alive():
            with get_session_factory()() as session:
                row = session.get(WorkerHeartbeat, current_worker_id())
                assert row is not None
                seen = row.last_seen_at
            if seen > stale and _row(run_id)["status"] == "running":
                refreshed_while_running = True
                break
            time.sleep(0.02)
        assert refreshed_while_running, (
            "worker poll did not refresh worker_heartbeats during the legacy run"
        )
    finally:
        poll.join(timeout=10)

    assert not poll.is_alive()
    assert _row(run_id)["status"] == "success"


def test_touch_worker_heartbeat_keeps_existing_slot_counts(client):
    """A liveness touch must not reset active/max slots to defaults."""
    record_worker_heartbeat("worker-slots", active_slots=3, max_slots=8)
    with get_session_factory()() as session:
        row = session.get(WorkerHeartbeat, "worker-slots")
        assert row is not None
        stale = datetime.now(timezone.utc) - timedelta(minutes=5)
        row.last_seen_at = stale
        session.commit()

    touch_worker_heartbeat("worker-slots")

    with get_session_factory()() as session:
        row = session.get(WorkerHeartbeat, "worker-slots")
        assert row is not None
        assert row.last_seen_at > stale
        assert row.active_slots == 3
        assert row.max_slots == 8


def test_api_debug_run_does_not_write_a_worker_heartbeat(client, monkeypatch):
    """On-demand API execution keeps the run heartbeat but is not a worker."""
    _use(monkeypatch, WORKER_HEARTBEAT_INTERVAL_SECONDS="0.05")
    dag_id = _dag(client, "debug-liveness", command="sleep 0.4")

    response = client.post(f"/dags/{dag_id}/debug")

    assert response.status_code == 201, response.text
    assert response.json()["status"] == "success"
    with get_session_factory()() as session:
        assert session.scalars(select(WorkerHeartbeat)).all() == []
        assert latest_worker_heartbeat(session) is None


def test_heartbeat_survives_a_failing_worker_liveness_write(client, monkeypatch):
    """A liveness write failure must not stop the run heartbeat."""
    _use(monkeypatch, WORKER_HEARTBEAT_INTERVAL_SECONDS="0.05")
    dag_id = _dag(client, "liveness-down")
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job(worker_id="worker-a") == run_id
    _age(run_id, 30)
    before = _row(run_id)["heartbeat_at"]

    def boom(_worker_id: str) -> None:
        raise RuntimeError("liveness table unavailable")

    monkeypatch.setattr("app.services.heartbeat.touch_worker_heartbeat", boom)
    beat = Heartbeat(run_id, "worker-a", touch_worker=True)
    try:
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            current = _row(run_id)["heartbeat_at"]
            if before is not None and current is not None and current > before:
                break
            time.sleep(0.05)
        else:
            raise AssertionError("run heartbeat stopped after a liveness failure")
    finally:
        beat.close()


def test_fresh_heartbeat_is_not_recovered(client, monkeypatch):
    _use(monkeypatch, WORKER_STALE_TIMEOUT_SECONDS="60")
    dag_id = _dag(client, "fresh")
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job(worker_id="worker-a") == run_id
    assert recover_stale_runs() == []
    assert _row(run_id)["status"] == "running"
    assert _row(run_id)["worker_id"] == "worker-a"


def test_stale_running_run_is_marked_failed_even_when_requeue_is_true(client, monkeypatch):
    # The old switch is still accepted from an existing .env, but ignored.
    _use(monkeypatch, WORKER_STALE_REQUEUE="true", WORKER_STALE_TIMEOUT_SECONDS="30")
    dag_id = _dag(client, "stale-fail", concurrency=1)
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job(worker_id="worker-a") == run_id
    _age(run_id)

    assert recover_stale_runs(actor="worker") == [run_id]
    row = _row(run_id)
    assert row["status"] == "failed"
    assert row["finished_at"] is not None
    assert row["requeue_count"] == 0
    assert row["attempts"][0]["status"] == "failed"
    # The terminal summary survives without the attempt log file.
    assert row["attempts"][0]["error_summary"] == "stale_heartbeat"
    assert recover_stale_runs() == []

    actions = [item["action"] for item in client.get("/audits").json()["items"]]
    assert actions.count("stale_failed") == 1
    assert "stale_requeue" not in actions

    nxt = _trigger(client, dag_id)
    assert nxt["status"] == "queued"
    assert nxt["id"] != run_id


def test_missing_heartbeat_is_stale(client, monkeypatch):
    _use(monkeypatch)
    dag_id = _dag(client, "null-beat")
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job(worker_id="worker-a") == run_id
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        assert run is not None
        run.heartbeat_at = None
        session.commit()

    assert recover_stale_runs() == [run_id]
    assert _row(run_id)["status"] == "failed"


def test_stale_failure_does_not_requeue_the_run_for_claim(client, monkeypatch):
    _use(monkeypatch, WORKER_STALE_REQUEUE="true")
    dag_id = _dag(client, "stale-no-claim")
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job(worker_id="worker-a") == run_id
    _age(run_id)

    assert recover_stale_runs() == [run_id]
    assert claim_next_job(worker_id="worker-b") is None
    row = _row(run_id)
    assert row["status"] == "failed"
    assert row["worker_id"] == "worker-a"
    assert row["requeue_count"] == 0
    assert row["attempts"][0]["status"] == "failed"


def test_stale_failed_run_can_be_cleared_and_executed(client, monkeypatch):
    _use(monkeypatch, WORKER_STALE_REQUEUE="true")
    dag_id = _dag(client, "stale-clear-run")
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job(worker_id="worker-a") == run_id
    _age(run_id)
    assert recover_stale_runs() == [run_id]
    assert _row(run_id)["status"] == "failed"

    cleared = client.post(
        f"/runs/{run_id}/clear",
        json={"confirm_text": CLEAR_CONFIRM_TEXT, "actor": "ada", "cascade": False},
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["status"] == "queued"

    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"


def test_poll_fails_a_stale_run_before_claiming(client, monkeypatch):
    _use(monkeypatch)
    dag_id = _dag(client, "poll-stale")
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job(worker_id="worker-a") == run_id
    _age(run_id)

    assert poll_once() is None
    assert _row(run_id)["status"] == "failed"


def test_clear_reopens_a_stale_failed_run(client, monkeypatch):
    _use(monkeypatch, WORKER_STALE_REQUEUE="true")
    dag_id = _dag(client, "clear-budget")
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job(worker_id="worker-a") == run_id
    _age(run_id)
    assert recover_stale_runs() == [run_id]
    assert _row(run_id)["status"] == "failed"
    assert _row(run_id)["requeue_count"] == 0

    cleared = client.post(
        f"/runs/{run_id}/clear",
        json={"confirm_text": CLEAR_CONFIRM_TEXT, "actor": "ada"},
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["status"] == "queued"
    row = _row(run_id)
    assert row["worker_id"] is None
    assert row["heartbeat_at"] is None
    assert row["requeue_count"] == 0
    assert row["started_at"] is None
    assert row["attempts"][-1]["status"] == "queued"

    assert claim_next_job(worker_id="worker-b") == run_id
    assert _row(run_id)["status"] == "running"


def test_api_startup_recovers_a_stale_run(client, monkeypatch):
    _use(monkeypatch)
    dag_id = _dag(client, "api-start")
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job(worker_id="worker-a") == run_id
    _age(run_id)

    asyncio.run(_boot())
    assert _row(run_id)["status"] == "failed"
    actors = [
        item["actor"]
        for item in client.get("/audits").json()["items"]
        if item["action"] == "stale_failed"
    ]
    assert actors == ["api"]


async def _boot() -> None:
    async with lifespan(app):
        return None



def test_worker_heartbeat_upsert_keeps_the_first_start_time(client):
    started = datetime(2026, 1, 1, tzinfo=timezone.utc)
    record_worker_heartbeat(
        "worker-upsert", active_slots=1, max_slots=4, started_at=started
    )
    record_worker_heartbeat("worker-upsert", active_slots=3, max_slots=8)

    with get_session_factory()() as session:
        row = session.get(WorkerHeartbeat, "worker-upsert")
        assert row is not None
        assert row.active_slots == 3
        assert row.max_slots == 8
        assert row.started_at == started
        assert latest_worker_heartbeat(session) is not None


def test_worker_poll_records_a_heartbeat_without_any_run(client):
    """AC3: an idle worker is visible on the dashboard with no run at all."""
    assert poll_once() is None

    with get_session_factory()() as session:
        row = session.get(WorkerHeartbeat, current_worker_id())
        assert row is not None
        assert row.active_slots == 0
        assert row.max_slots >= 1
        assert latest_worker_heartbeat(session) is not None

    payload = client.get("/dashboard/summary?range=24h").json()
    assert payload["system_health"]["last_worker_heartbeat_at"] is not None


def test_worker_healthcheck_fails_without_a_fresh_heartbeat(client):
    from app import worker_healthcheck

    assert worker_healthcheck.main() == 1

    record_worker_heartbeat(current_worker_id(), active_slots=0, max_slots=4)
    assert worker_healthcheck.main() == 0

    with get_session_factory()() as session:
        row = session.get(WorkerHeartbeat, current_worker_id())
        assert row is not None
        row.last_seen_at = datetime.now(timezone.utc) - timedelta(minutes=5)
        session.commit()

    assert worker_healthcheck.main() == 1


def test_has_other_live_worker_checks_exclude_and_staleness(client, monkeypatch):
    _use(monkeypatch, WORKER_STALE_TIMEOUT_SECONDS="60")
    record_worker_heartbeat("worker-self")
    assert has_other_live_worker("worker-self") is False

    record_worker_heartbeat("worker-other")
    assert has_other_live_worker("worker-self") is True
    assert has_other_live_worker("worker-other") is True

    with get_session_factory()() as session:
        row = session.get(WorkerHeartbeat, "worker-other")
        assert row is not None
        row.last_seen_at = datetime.now(timezone.utc) - timedelta(seconds=90)
        session.commit()

    assert has_other_live_worker("worker-self") is False
    assert has_other_live_worker("worker-self", stale_after_seconds=120) is True
    assert has_other_live_worker("worker-self", stale_after_seconds=30) is False
