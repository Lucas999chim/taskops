"""Phase 3 node executor: activation, claim, control lane, timeout, cancel.

Every test runs against a real PostgreSQL 16 schema from the ``client``
fixture. Node mode is the product default (``NODE_LEVEL_CONCURRENCY=1``); the
``node_mode`` fixture pins its executor settings per test. Legacy sequential
tests opt into ``sequential_executor_for_legacy_tests`` explicitly.
"""

from __future__ import annotations

import os
import subprocess
import threading
import time
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select, update

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.attempt_xcom import AttemptXcom
from app.models.run import Run, RunStatus
from app.services import node_executor
from app.services.heartbeat import current_worker_id
from app.services.lifecycle import as_status, utcnow
from app.services.node_executor import (
    activate_queued_node_run,
    claim_next_ready_executable_node,
    recover_stale_nodes,
    terminate_process_group,
)
from app.services.timeouts import effective_timeout
from app.worker import poll_once


@pytest.fixture()
def node_mode(monkeypatch):
    monkeypatch.setenv("NODE_LEVEL_CONCURRENCY", "1")
    monkeypatch.setenv("NODE_CANCEL_POLL_MS", "50")
    monkeypatch.setenv("CANCEL_KILL_GRACE_SECONDS", "0")
    monkeypatch.setenv("TIMEOUT_KILL_GRACE_SECONDS", "1")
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


def _db_attempt(attempt_id: int) -> Attempt:
    with get_session_factory()() as session:
        row = session.get(Attempt, attempt_id)
        assert row is not None
        session.expunge(row)
        return row


def _db_run(run_id: int) -> Run:
    with get_session_factory()() as session:
        row = session.get(Run, run_id)
        assert row is not None
        session.expunge(row)
        return row


def _wait_until(check, timeout: float = 30.0) -> bool:
    # Spawning a node runner starts a fresh Python interpreter that imports the
    # app before its operator writes a marker; loaded CI runners can need far
    # more than the 8 s that used to be enough on an idle machine.
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.02)
    return False


def _gone(pid: int) -> bool:
    try:
        with open(f"/proc/{pid}/stat", encoding="utf-8") as handle:
            state = handle.read().split(") ", 1)[1].split()[0]
    except (FileNotFoundError, ProcessLookupError, IndexError):
        return True
    return state == "Z"


def _start(poll_target, *args):
    thread = threading.Thread(target=poll_target, args=args, daemon=True)
    thread.start()
    return thread


# ---------------------------------------------------------------------------
# Control lane
# ---------------------------------------------------------------------------


def test_start_control_node_is_inline_and_spawns_no_child(client, node_mode, monkeypatch):
    def _forbidden(*_args, **_kwargs):
        raise AssertionError("a control node must not spawn a child")

    monkeypatch.setattr(node_executor, "_spawn_node_runner", _forbidden)
    dag_id = _version(
        client,
        "phase3-inline-start",
        {
            "nodes": [
                {"id": "start", "display_name": "start", "operator": "start", "config": {}},
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)
    poll_once()

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    row = _db_attempt(_attempt(client, run_id, "start")["id"])
    assert as_status(row.status) is RunStatus.SUCCESS
    assert row.lease_owner is None
    assert row.lease_expires_at is None
    assert row.cancel_requested_at is None
    assert row.started_at is not None
    assert row.finished_at is not None
    assert row.error_summary is None


def test_control_node_timeout_is_refused_at_publish(client, node_mode):
    created = client.post("/dags", json={"name": "phase3-control-timeout", "concurrency": 5})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    response = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "start",
                        "display_name": "start",
                        "operator": "start",
                        "config": {"timeout_seconds": 5},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert response.status_code == 400, response.text
    assert "timeout_seconds" in response.text


def test_branch_control_node_persists_edge_and_prunes_the_other_side(client, node_mode):
    dag_id = _version(
        client,
        "phase3-branch",
        {
            "nodes": [
                {"id": "start", "display_name": "start", "operator": "start", "config": {}},
                {
                    "id": "produce",
                    "display_name": "produce",
                    "operator": "bash",
                    "config": {
                        "command": "printf '%s\\n' 'XCOM {\"ok\": true}'",
                    },
                    "pass_output_to_downstream": True,
                },
                {
                    "id": "gate",
                    "display_name": "gate",
                    "operator": "branch",
                    "config": {
                        "left_node": "produce",
                        "left_field": "ok",
                        "op": "==",
                        "right": True,
                    },
                },
                {
                    "id": "yes",
                    "display_name": "yes",
                    "operator": "bash",
                    "config": {"command": "true"},
                },
                {
                    "id": "no",
                    "display_name": "no",
                    "operator": "bash",
                    "config": {"command": "true"},
                },
            ],
            "edges": [
                {"source": "start", "target": "produce"},
                {"source": "produce", "target": "gate"},
                {"source": "gate", "target": "yes", "label": "true"},
                {"source": "gate", "target": "no", "label": "false"},
            ],
        },
    )
    run_id = _trigger(client, dag_id)
    poll_once()

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    gate = _db_attempt(_attempt(client, run_id, "gate")["id"])
    assert as_status(gate.status) is RunStatus.SUCCESS
    assert gate.selected_edge == "true"
    no = _db_attempt(_attempt(client, run_id, "no")["id"])
    assert as_status(no.status) is RunStatus.CANCELLED
    yes = _db_attempt(_attempt(client, run_id, "yes")["id"])
    assert as_status(yes.status) is RunStatus.SUCCESS


def test_cancel_racing_node_activation_cancels_the_run(client, node_mode, monkeypatch):
    """A cancel that read ``queued`` must still win after activation commits.

    Node-mode activation claims without the shared advisory lock, so its
    queued -> running update can land between cancel's read and conditional
    update. Cancel must re-read the committed status and cancel the now-running
    run instead of returning 400 (the run-console e2e race from run 51015282943).
    """
    from app.api import route_helpers

    dag_id = _version(
        client,
        "phase3-cancel-activation-race",
        {
            "nodes": [
                {
                    "id": "start",
                    "display_name": "start",
                    "operator": "start",
                    "config": {},
                },
                {
                    "id": "work",
                    "display_name": "work",
                    "operator": "bash",
                    "config": {"command": "sleep 30"},
                },
            ],
            "edges": [{"source": "start", "target": "work"}],
        },
    )
    run_id = _trigger(client, dag_id)

    cancel_read_queued = threading.Event()
    activation_committed = threading.Event()
    original_transition = route_helpers.transition_run

    def delayed_transition(session, run, target, **kwargs):
        if target is RunStatus.CANCELLED and not cancel_read_queued.is_set():
            cancel_read_queued.set()
            assert activation_committed.wait(timeout=10)
        return original_transition(session, run, target, **kwargs)

    monkeypatch.setattr(route_helpers, "transition_run", delayed_transition)

    result: dict[str, object] = {}

    def cancel() -> None:
        result["response"] = client.post(f"/runs/{run_id}/cancel")

    thread = threading.Thread(target=cancel)
    thread.start()
    try:
        assert cancel_read_queued.wait(timeout=10)
        assert activate_queued_node_run("worker-a") == run_id
    finally:
        activation_committed.set()
    thread.join(timeout=15)
    assert not thread.is_alive()

    response = result["response"]
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "cancelled"
    assert _db_run(run_id).status == RunStatus.CANCELLED
    for node_id in ("start", "work"):
        attempt = _db_attempt(_attempt(client, run_id, node_id)["id"])
        assert as_status(attempt.status) is RunStatus.CANCELLED, node_id
        assert attempt.finished_at is not None, node_id


def test_complete_lost_update_retries_and_reports_committed_status(
    client, node_mode, monkeypatch
):
    """A ``/complete`` that loses its conditional UPDATE retries cleanly.

    The run is already ``running`` when ``/complete`` reads it, but a competing
    worker commits ``success`` before the conditional UPDATE lands. The retry
    loop must re-read the committed status and return a clean 400 naming
    ``success`` (not a stale ``running`` or an unhandled exception).
    """
    from app.api import route_helpers
    from app.services.lifecycle import transition_run

    dag_id = _version(
        client,
        "phase3-complete-lost-update",
        {
            "nodes": [
                {
                    "id": "work",
                    "display_name": "work",
                    "operator": "bash",
                    "config": {"command": "sleep 30"},
                },
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)
    assert activate_queued_node_run("worker-a") == run_id

    complete_read_running = threading.Event()
    winner_committed = threading.Event()
    transition_calls = 0
    original_transition = route_helpers.transition_run

    def delayed_transition(session, run, target, **kwargs):
        nonlocal transition_calls
        transition_calls += 1
        if target is RunStatus.SUCCESS and not complete_read_running.is_set():
            complete_read_running.set()
            assert winner_committed.wait(timeout=10)
        return original_transition(session, run, target, **kwargs)

    monkeypatch.setattr(route_helpers, "transition_run", delayed_transition)

    result: dict[str, object] = {}

    def complete() -> None:
        result["response"] = client.post(
            f"/runs/{run_id}/complete", json={"status": "success"}
        )

    thread = threading.Thread(target=complete)
    thread.start()
    try:
        assert complete_read_running.wait(timeout=10)
        with get_session_factory()() as session:
            run = session.get(Run, run_id)
            assert run is not None
            transition_run(session, run, RunStatus.SUCCESS)
            session.commit()
    finally:
        winner_committed.set()
    thread.join(timeout=15)
    assert not thread.is_alive()

    response = result["response"]
    assert response.status_code == 400, response.text
    assert response.json()["detail"] == {
        "message": "invalid transition",
        "current": "success",
        "target": "success",
    }
    assert transition_calls >= 2, transition_calls
    assert _db_run(run_id).status == RunStatus.SUCCESS
    work = _db_attempt(_attempt(client, run_id, "work")["id"])
    assert as_status(work.status) is RunStatus.SUCCESS
    assert work.finished_at is not None


def test_control_node_cancel_marks_it_cancelled_without_a_process(client, node_mode):
    dag_id = _version(
        client,
        "phase3-control-cancel",
        {
            "nodes": [
                {"id": "start", "display_name": "start", "operator": "start", "config": {}},
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)
    assert activate_queued_node_run("worker-a") == run_id
    response = client.post(f"/runs/{run_id}/cancel")
    assert response.status_code == 200, response.text
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "cancelled"
    row = _db_attempt(_attempt(client, run_id, "start")["id"])
    assert as_status(row.status) is RunStatus.CANCELLED
    assert row.lease_owner is None
    assert row.cancel_requested_at is None


def test_cancel_keeps_a_parked_attempt_error_summary(client, node_mode):
    """Cancel coalesces summaries: a specific parked cause must survive."""
    dag_id = _version(
        client,
        "phase3-cancel-coalesce",
        {
            "nodes": [
                {
                    "id": "kept",
                    "display_name": "kept",
                    "operator": "bash",
                    "config": {"command": "true"},
                },
                {
                    "id": "blank",
                    "display_name": "blank",
                    "operator": "bash",
                    "config": {"command": "true"},
                },
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)
    assert activate_queued_node_run("worker-a") == run_id
    with get_session_factory()() as session:
        kept = session.scalar(
            select(Attempt).where(Attempt.run_id == run_id, Attempt.node_id == "kept")
        )
        blank = session.scalar(
            select(Attempt).where(Attempt.run_id == run_id, Attempt.node_id == "blank")
        )
        assert kept is not None and blank is not None
        kept.status = AttemptStatus.RESCHEDULED
        kept.reschedule_at = utcnow() + timedelta(minutes=5)
        kept.error_summary = "sensor: waiting for the file"
        blank.status = AttemptStatus.RESCHEDULED
        blank.reschedule_at = utcnow() + timedelta(minutes=5)
        blank.error_summary = None
        session.commit()

    response = client.post(f"/runs/{run_id}/cancel")

    assert response.status_code == 200, response.text
    kept_row = _db_attempt(_attempt(client, run_id, "kept")["id"])
    blank_row = _db_attempt(_attempt(client, run_id, "blank")["id"])
    assert as_status(kept_row.status) is RunStatus.CANCELLED
    assert kept_row.error_summary == "sensor: waiting for the file"
    assert as_status(blank_row.status) is RunStatus.CANCELLED
    assert blank_row.error_summary == "cancelled"


@pytest.mark.parametrize(
    ("kept_summary", "expected"),
    [
        ("engine: kept placeholder cause", "engine: kept placeholder cause"),
        (None, "cancelled"),
    ],
)
def test_cancel_coalesces_placeholder_error_summary(
    client, node_mode, kept_summary, expected
):
    """Cancel covers the node_id IS NULL placeholder branch directly."""
    dag_id = _version(
        client,
        "phase3-cancel-placeholder",
        {
            "nodes": [
                {
                    "id": "work",
                    "display_name": "work",
                    "operator": "bash",
                    "config": {"command": "sleep 5"},
                },
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)
    assert activate_queued_node_run("worker-a") == run_id
    with get_session_factory()() as session:
        placeholder = session.scalar(
            select(Attempt).where(
                Attempt.run_id == run_id,
                Attempt.node_id.is_(None),
                Attempt.read_only.is_(False),
            )
        )
        assert placeholder is not None
        assert as_status(placeholder.status) is RunStatus.RUNNING
        placeholder.error_summary = kept_summary
        session.commit()

    response = client.post(f"/runs/{run_id}/cancel")

    assert response.status_code == 200, response.text
    assert client.get(f"/runs/{run_id}").json()["status"] == "cancelled"
    with get_session_factory()() as session:
        placeholder = session.scalar(
            select(Attempt).where(
                Attempt.run_id == run_id,
                Attempt.node_id.is_(None),
                Attempt.read_only.is_(False),
            )
        )
        assert placeholder is not None
        assert as_status(placeholder.status) is RunStatus.CANCELLED
        assert placeholder.error_summary == expected
        assert placeholder.finished_at is not None
        assert placeholder.cancel_requested_at is None


# ---------------------------------------------------------------------------
# Claim and lease
# ---------------------------------------------------------------------------


def test_two_workers_racing_for_one_node_have_exactly_one_winner(client, node_mode):
    dag_id = _version(
        client,
        "phase3-claim-race",
        {
            "nodes": [
                {
                    "id": "work",
                    "display_name": "work",
                    "operator": "bash",
                    "config": {"command": "true"},
                },
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)
    assert activate_queued_node_run("activator") == run_id

    barrier = threading.Barrier(2)
    results: list[int | None] = []

    def claim(identity: str) -> None:
        barrier.wait()
        results.append(claim_next_ready_executable_node(identity))

    threads = [threading.Thread(target=claim, args=(name,)) for name in ("w1", "w2")]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=5)

    winners = [value for value in results if value is not None]
    assert len(winners) == 1, results
    with get_session_factory()() as session:
        running = session.scalars(
            select(Attempt).where(
                Attempt.run_id == run_id,
                Attempt.status == RunStatus.RUNNING,
                Attempt.node_id.is_not(None),
            )
        ).all()
    assert len(running) == 1
    assert running[0].lease_owner in {"w1", "w2"}
    assert running[0].lease_expires_at is not None


def test_stale_lease_fails_the_node_and_the_run(client, node_mode):
    dag_id = _version(
        client,
        "phase3-stale-lease",
        {
            "nodes": [
                {
                    "id": "work",
                    "display_name": "work",
                    "operator": "bash",
                    "config": {"command": "true"},
                },
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)
    assert activate_queued_node_run("worker-a") == run_id
    claimed = claim_next_ready_executable_node("worker-a")
    assert claimed is not None
    with get_session_factory()() as session:
        session.execute(
            update(Attempt)
            .where(Attempt.id == claimed)
            .values(lease_expires_at=None)
        )
        session.commit()

    changed = recover_stale_nodes()
    assert run_id in changed
    row = _db_attempt(claimed)
    assert as_status(row.status) is RunStatus.FAILED
    assert row.failure_cause == "stale_lease"
    assert as_status(_db_run(run_id).status) is RunStatus.FAILED


# ---------------------------------------------------------------------------
# Timeout and process group
# ---------------------------------------------------------------------------


def test_effective_timeout_is_unbounded_by_default():
    assert effective_timeout({}) is None
    assert effective_timeout({"timeout_seconds": 0}) is None
    assert effective_timeout({"timeout_seconds": 12}) == 12
    assert effective_timeout({"timeout_seconds": 10**9}) == 86400


def test_no_deadline_does_not_cut_a_short_node(client, node_mode):
    dag_id = _version(
        client,
        "phase3-no-deadline",
        {
            "nodes": [
                {
                    "id": "wait",
                    "display_name": "wait",
                    "operator": "bash",
                    "config": {"command": "sleep 1.2"},
                },
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)
    started = time.monotonic()
    poll_once()
    elapsed = time.monotonic() - started
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    assert elapsed >= 1.1
    attempt = _db_attempt(_attempt(client, run_id, "wait")["id"])
    assert attempt.started_at is not None
    assert attempt.finished_at is not None
    assert attempt.finished_at >= attempt.started_at
    assert attempt.error_summary is None


def test_opt_in_timeout_kills_the_group_and_fails_the_run(client, node_mode, tmp_path):
    marker = tmp_path / "timeout.pid"
    dag_id = _version(
        client,
        "phase3-timeout",
        {
            "nodes": [
                {
                    "id": "slow",
                    "display_name": "slow",
                    "operator": "bash",
                    "config": {
                        "command": f"echo $$ > {marker}; sleep 30",
                        # Leave enough budget for the node runner's Python
                        # startup under load; 1 s let the deadline expire
                        # before bash could write the marker on slow CI.
                        "timeout_seconds": 5,
                    },
                },
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)
    thread = _start(poll_once)
    assert _wait_until(lambda: marker.exists() and marker.read_text().strip().isdigit())
    pid = int(marker.read_text().strip())
    thread.join(timeout=20)
    assert not thread.is_alive()

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    attempt = _db_attempt(_attempt(client, run_id, "slow")["id"])
    assert as_status(attempt.status) is RunStatus.FAILED
    assert attempt.failure_cause == "timeout"
    assert attempt.started_at is not None
    assert attempt.finished_at is not None
    assert attempt.error_summary is not None
    assert _wait_until(lambda: _gone(pid), timeout=5)


def test_terminate_process_group_kills_descendants(tmp_path):
    pid_file = tmp_path / "child.pid"
    process = subprocess.Popen(
        ["bash", "-c", f"sleep 100 & echo $! > {pid_file}; wait"],
        start_new_session=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        assert _wait_until(lambda: pid_file.exists() and pid_file.read_text().strip().isdigit())
        child_pid = int(pid_file.read_text().strip())
        assert not _gone(child_pid)

        terminate_process_group(process.pid, 0.2, process=process)

        assert process.poll() is not None
        assert _wait_until(lambda: _gone(child_pid), timeout=5)
        with pytest.raises(ProcessLookupError):
            os.killpg(process.pid, 0)
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=5)


def test_terminate_process_group_does_not_wait_out_grace_for_exited_leader():
    process = subprocess.Popen(
        ["sleep", "100"],
        start_new_session=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        started = time.monotonic()
        terminate_process_group(process.pid, 5.0, process=process)
        elapsed = time.monotonic() - started

        assert process.poll() is not None
        # SIGTERM already ended the group; the zombie leader must not keep
        # the full five-second grace period alive.
        assert elapsed < 1.0, f"terminate waited {elapsed:.2f}s"
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=5)


# ---------------------------------------------------------------------------
# 200 ms cancel channel
# ---------------------------------------------------------------------------


def test_cancel_reaches_a_running_executable_node_quickly(client, node_mode, tmp_path):
    marker = tmp_path / "cancel.pid"
    dag_id = _version(
        client,
        "phase3-cancel",
        {
            "nodes": [
                {
                    "id": "slow",
                    "display_name": "slow",
                    "operator": "bash",
                    "config": {"command": f"echo $$ > {marker}; sleep 30"},
                },
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)
    thread = _start(poll_once)
    assert _wait_until(
        lambda: marker.exists()
        and marker.read_text().strip().isdigit()
        and _db_attempt(_attempt(client, run_id, "slow")["id"]).lease_owner is not None
    )
    pid = int(marker.read_text().strip())

    started = time.monotonic()
    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    thread.join(timeout=15)
    elapsed = time.monotonic() - started
    assert not thread.is_alive()

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "cancelled"
    attempt = _db_attempt(_attempt(client, run_id, "slow")["id"])
    assert as_status(attempt.status) is RunStatus.CANCELLED
    assert attempt.failure_cause == "cancelled"
    assert _wait_until(lambda: _gone(pid), timeout=5)
    # 50 ms poll + immediate SIGKILL in this fixture; generous CI margin.
    assert elapsed < 5


# ---------------------------------------------------------------------------
# QA regression: cancel during publish, and flag rollback
# ---------------------------------------------------------------------------


def test_finished_node_stays_success_when_cancel_lands_during_publish(
    client, node_mode, monkeypatch, tmp_path
):
    """B1: a node already finished when publish sees a cancel keeps success.

    Lucas's rule: the finished node settles ``success`` with its XCom; the run
    and every downstream/unfinished node settle ``cancelled`` and no downstream
    node is executed.
    """
    marker = tmp_path / "downstream-ran.txt"
    dag_id = _version(
        client,
        "phase3-cancel-publish",
        {
            "nodes": [
                {
                    "id": "emit",
                    "display_name": "emit",
                    "operator": "bash",
                    "config": {"command": "printf '%s\\n' 'XCOM {\"ok\": true}'"},
                    "pass_output_to_downstream": True,
                },
                {
                    "id": "after",
                    "display_name": "after",
                    "operator": "bash",
                    "config": {"command": f"echo ran > {marker}"},
                },
            ],
            "edges": [{"source": "emit", "target": "after"}],
        },
    )
    run_id = _trigger(client, dag_id)
    assert activate_queued_node_run() == run_id
    claimed = claim_next_ready_executable_node()
    assert claimed is not None
    identity = current_worker_id()
    real_publish = node_executor._publish_success

    def publish_then_cancel(attempt_id: int, owner: str, context) -> bool:
        assert owner == identity
        assert real_publish(attempt_id, owner, context)
        with get_session_factory()() as session:
            run = session.get(Run, context.run_id)
            assert run is not None
            node_executor.cancel_node_mode_run(session, run)
            session.commit()
        return True

    monkeypatch.setattr(node_executor, "_publish_success", publish_then_cancel)
    result = node_executor.execute_claimed_node(claimed, identity)

    assert result == "success"
    emit = _db_attempt(claimed)
    assert as_status(emit.status) is RunStatus.SUCCESS
    assert emit.failure_cause is None
    assert as_status(_db_run(run_id).status) is RunStatus.CANCELLED
    downstream = _db_attempt(_attempt(client, run_id, "after")["id"])
    assert as_status(downstream.status) is RunStatus.CANCELLED
    assert marker.exists() is False
    with get_session_factory()() as session:
        published = session.scalars(
            select(AttemptXcom).where(AttemptXcom.attempt_id == claimed)
        ).all()
    assert published, "the finished node's XCom output must survive"

    # A later worker tick must not schedule the cancelled downstream node.
    poll_once()
    assert marker.exists() is False
    assert as_status(_db_attempt(_attempt(client, run_id, "after")["id"]).status) is RunStatus.CANCELLED


def test_flag_rollback_drains_existing_node_mode_runs(client, node_mode, monkeypatch):
    """B2: turning the flag off must not strand in-flight node-mode runs.

    One node-mode run is already running with a claimed attempt and one is
    still queued. After the flag returns to 0, the worker tick must adopt the
    running attempt, activate and finish the queued run, while a newly
    triggered run snapshots ``node_mode=false`` and uses the sequential path.
    """
    dag_id = _version(
        client,
        "phase3-flag-rollback",
        {
            "nodes": [
                {
                    "id": "work",
                    "display_name": "work",
                    "operator": "bash",
                    "config": {"command": "true"},
                },
            ],
            "edges": [],
        },
    )
    run_a = _trigger(client, dag_id)
    assert activate_queued_node_run() == run_a
    claimed = claim_next_ready_executable_node()
    assert claimed is not None
    run_b = _trigger(client, dag_id)
    assert _db_run(run_b).node_mode is True

    monkeypatch.setenv("NODE_LEVEL_CONCURRENCY", "0")
    get_settings.cache_clear()

    poll_once()
    poll_once()

    assert as_status(_db_run(run_a).status) is RunStatus.SUCCESS
    assert as_status(_db_run(run_b).status) is RunStatus.SUCCESS
    assert as_status(_db_attempt(claimed).status) is RunStatus.SUCCESS

    run_c = _trigger(client, dag_id)
    assert _db_run(run_c).node_mode is False
    poll_once()
    assert as_status(_db_run(run_c).status) is RunStatus.SUCCESS


# ---------------------------------------------------------------------------
# Retry exhaustion regressions
# ---------------------------------------------------------------------------


def test_retry_exhaustion_settles_every_attempt_failed(client, node_mode):
    dag_id = _version(
        client,
        "phase3-retry-exhaustion",
        {
            "nodes": [
                {"id": "start", "display_name": "start", "operator": "start", "config": {}},
                {
                    "id": "boom",
                    "display_name": "boom",
                    "operator": "bash",
                    "config": {"command": "exit 7", "max_retries": 1},
                },
            ],
            "edges": [{"source": "start", "target": "boom"}],
        },
    )
    run_id = _trigger(client, dag_id)
    assert activate_queued_node_run("worker-a") == run_id
    assert node_executor.evaluate_ready_control_nodes() == 1

    first = claim_next_ready_executable_node("worker-a")
    assert first is not None
    assert node_executor.execute_claimed_node(first, "worker-a") == "retry"
    second = claim_next_ready_executable_node("worker-a")
    assert second is not None and second != first
    assert node_executor.execute_claimed_node(second, "worker-a") == "failed"
    assert claim_next_ready_executable_node("worker-a") is None

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed", body
    rows = sorted(
        (row for row in body["attempts"] if row["node_id"] == "boom"),
        key=lambda row: row["retry_index"],
    )
    assert [row["retry_index"] for row in rows] == [0, 1]
    assert [row["status"] for row in rows] == ["failed", "failed"]
    assert all(row["failure_cause"] == "operator_failed" for row in rows)
    for row in rows:
        stored = _db_attempt(row["id"])
        assert as_status(stored.status) is RunStatus.FAILED
        assert stored.finished_at is not None
        assert stored.reschedule_at is None


def test_delayed_retry_exhaustion_fails_once_the_backoff_expires(client, node_mode):
    dag_id = _version(
        client,
        "phase3-delayed-retry-exhaustion",
        {
            "nodes": [
                {"id": "start", "display_name": "start", "operator": "start", "config": {}},
                {
                    "id": "boom",
                    "display_name": "boom",
                    "operator": "bash",
                    "config": {
                        "command": "exit 7",
                        "max_retries": 1,
                        "retry_delay_seconds": 60,
                        "retry_exponential_backoff": True,
                    },
                },
            ],
            "edges": [{"source": "start", "target": "boom"}],
        },
    )
    run_id = _trigger(client, dag_id)
    assert activate_queued_node_run("worker-a") == run_id
    assert node_executor.evaluate_ready_control_nodes() == 1

    first = claim_next_ready_executable_node("worker-a")
    assert first is not None
    assert node_executor.execute_claimed_node(first, "worker-a") == "retry"
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running", body
    waiting = [
        row for row in body["attempts"] if row["node_id"] == "boom"
    ]
    waiting.sort(key=lambda row: row["retry_index"])
    assert [row["status"] for row in waiting] == ["failed", "rescheduled"]
    waiting_id = waiting[1]["id"]
    assert waiting[1]["sensor_state"]["kind"] == "retry_backoff"
    assert waiting[1]["reschedule_at"] is not None
    assert claim_next_ready_executable_node("worker-a") is None

    future = datetime.now(timezone.utc) + timedelta(seconds=61)
    assert node_executor.wake_due_reschedules(future) == 1
    second = claim_next_ready_executable_node("worker-a")
    assert second == waiting_id
    assert node_executor.execute_claimed_node(second, "worker-a") == "failed"

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed", body
    rows = sorted(
        (row for row in body["attempts"] if row["node_id"] == "boom"),
        key=lambda row: row["retry_index"],
    )
    assert [row["retry_index"] for row in rows] == [0, 1]
    assert [row["status"] for row in rows] == ["failed", "failed"]
    assert all(row["failure_cause"] == "operator_failed" for row in rows)
    assert rows[1]["reschedule_at"] is None
    assert rows[1]["sensor_state"] is None
    assert rows[1]["reschedule_summary"] is None
    for row in rows:
        stored = _db_attempt(row["id"])
        assert as_status(stored.status) is RunStatus.FAILED
        assert stored.finished_at is not None
        assert stored.reschedule_at is None
    assert node_executor.wake_due_reschedules(future) == 0
    assert claim_next_ready_executable_node("worker-a") is None
