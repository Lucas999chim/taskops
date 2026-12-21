"""Phase 4: real node parallelism, caps, failure isolation, gate, XCom, redaction.

Every test runs against a real PostgreSQL schema. Node mode is the product
default; the ``node_env`` fixture pins its settings inside each test. Legacy
sequential tests opt into ``sequential_executor_for_legacy_tests`` explicitly.
"""

from __future__ import annotations

import threading
import time
from datetime import timedelta

import pytest
from sqlalchemy import func, select, update

from app.config import get_settings
from app.database import get_engine, get_session_factory, init_db
from app.models.attempt import Attempt
from app.models.attempt_xcom import AttemptXcom
from app.models.connection_slot import SLOT_HELD, ConnectionSlot
from app.models.data_source import DataSource
from app.models.run import Run, RunStatus
from app.models.runtime_counter import RUNTIME_COUNTER_ID, RuntimeCounter
from app.services import node_executor
from app.services.connection_gate import Busy, GateTarget, RunGate, Seat
from app.services.heartbeat import current_worker_id
from app.services.lifecycle import as_status
from app.services.logs import redact, redacting
from app.services.node_executor import (
    activate_queued_node_run,
    claim_next_ready_executable_node,
    evaluate_ready_control_nodes,
    execute_claimed_node,
    node_tick,
    reconcile_runtime_counter,
    recover_stale_nodes,
)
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
        }
        values.update(overrides)
        for key, value in values.items():
            monkeypatch.setenv(key, value)
        get_settings.cache_clear()

    apply()
    yield apply
    get_settings.cache_clear()


def _version(client, name: str, definition: dict, *, concurrency: int = 10) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": concurrency})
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


def _running_executable_count(run_ids: list[int] | None = None) -> int:
    with get_session_factory()() as session:
        query = (
            select(func.count())
            .select_from(Attempt)
            .join(Run, Run.id == Attempt.run_id)
            .where(
                Run.node_mode.is_(True),
                Attempt.node_id.is_not(None),
                Attempt.read_only.is_(False),
                Attempt.status == RunStatus.RUNNING,
            )
        )
        if run_ids is not None:
            query = query.where(Attempt.run_id.in_(run_ids))
        return int(session.scalar(query) or 0)


def _observe_running(
    run_ids: list[int], threads: list[threading.Thread], *, timeout: float = 60.0
) -> list[int]:
    """Sample running executable attempts from this thread while work runs."""
    deadline = time.monotonic() + timeout
    seen: list[int] = []
    while time.monotonic() < deadline and any(
        thread.is_alive() for thread in threads
    ):
        seen.append(_running_executable_count(run_ids))
        time.sleep(0.01)
    seen.append(_running_executable_count(run_ids))
    return seen


def _run_in_thread(target, *args) -> tuple[threading.Thread, list[BaseException]]:
    errors: list[BaseException] = []

    def wrapped() -> None:
        try:
            target(*args)
        except BaseException as exc:  # noqa: BLE001 - surfaced by the test
            errors.append(exc)

    thread = threading.Thread(target=wrapped, daemon=True)
    thread.start()
    return thread, errors


def _attempt_status(client, run_id: int, node_id: str) -> str:
    body = client.get(f"/runs/{run_id}").json()
    for row in body["attempts"]:
        if row["node_id"] == node_id:
            return row["status"]
    return "unknown"


def _wait_until(check, timeout: float = 12.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.02)
    return False


def test_per_run_cap_allows_parallel_nodes_and_never_exceeds_it(client, node_env):
    node_env(NODE_MAX_PARALLEL_PER_RUN="2", WORKER_NODE_SLOTS="4", NODE_MAX_PARALLEL_GLOBAL="8")
    dag_id = _version(
        client,
        "phase4-per-run-cap",
        _fan_out(
            "cap",
            {
                "a": "sleep 0.9",
                "b": "sleep 0.9",
                "c": "sleep 0.9",
                "d": "sleep 0.9",
            },
        ),
    )
    run_id = _trigger(client, dag_id)
    thread, errors = _run_in_thread(poll_once)
    seen = _observe_running([run_id], [thread])
    thread.join(timeout=60)
    assert not thread.is_alive(), "poll_once did not converge"
    assert not errors, errors[0]
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    assert seen, "sampler did not observe the run"
    assert max(seen) <= 2, f"per-run cap exceeded: {max(seen)}"
    assert max(seen) >= 2, f"nodes never overlapped: {max(seen)}"
    for node_id in ("a", "b", "c", "d"):
        assert _attempt_status(client, run_id, node_id) == "success"


def test_global_cap_spans_runs_and_counter_never_leaks(client, node_env):
    node_env(NODE_MAX_PARALLEL_PER_RUN="2", WORKER_NODE_SLOTS="2", NODE_MAX_PARALLEL_GLOBAL="2")
    first = _version(
        client,
        "phase4-global-cap-a",
        _fan_out("a", {"a1": "sleep 0.7", "a2": "sleep 0.7"}),
    )
    second = _version(
        client,
        "phase4-global-cap-b",
        _fan_out("b", {"b1": "sleep 0.7", "b2": "sleep 0.7"}),
    )
    run_a = _trigger(client, first)
    run_b = _trigger(client, second)
    init_db()
    thread_a, errors_a = _run_in_thread(node_tick, "worker-a")
    thread_b, errors_b = _run_in_thread(node_tick, "worker-b")
    seen = _observe_running([run_a, run_b], [thread_a, thread_b])
    thread_a.join(timeout=60)
    thread_b.join(timeout=60)
    assert not thread_a.is_alive(), "worker-a did not converge"
    assert not thread_b.is_alive(), "worker-b did not converge"
    assert not errors_a, errors_a[0]
    assert not errors_b, errors_b[0]
    assert client.get(f"/runs/{run_a}").json()["status"] == "success"
    assert client.get(f"/runs/{run_b}").json()["status"] == "success"
    assert seen
    assert max(seen) <= 2, f"global cap exceeded: {max(seen)}"
    assert max(seen) >= 2, f"runs never overlapped: {max(seen)}"
    assert reconcile_runtime_counter() == 0
    with get_session_factory()() as session:
        counter = session.get(RuntimeCounter, RUNTIME_COUNTER_ID)
        assert counter is not None
        assert counter.running_nodes == 0


def test_tick_does_not_abandon_a_run_activated_on_the_final_fill(
    client, node_env, monkeypatch
):
    node_env(
        NODE_MAX_PARALLEL_PER_RUN="1",
        WORKER_NODE_SLOTS="1",
        NODE_MAX_PARALLEL_GLOBAL="2",
    )
    dag_id = _version(
        client, "phase4-late-activation", _fan_out("late", {"only": "true"})
    )
    run_id = _trigger(client, dag_id)
    original = node_executor.activate_queued_node_run
    calls = 0

    def skip_once(worker_id=None):
        nonlocal calls
        calls += 1
        if calls == 1:
            return None
        return original(worker_id)

    monkeypatch.setattr(node_executor, "activate_queued_node_run", skip_once)
    node_tick("worker-late")
    assert calls >= 2
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    assert _attempt_status(client, run_id, "only") == "success"


def test_node_tick_retries_after_two_consecutive_skip_locked_misses(
    client, node_env, monkeypatch
):
    """Two empty fill rounds from transient SKIP LOCKED misses never abandon ready work."""
    node_env(
        NODE_MAX_PARALLEL_PER_RUN="2",
        WORKER_NODE_SLOTS="2",
        NODE_MAX_PARALLEL_GLOBAL="4",
    )
    dag_id = _version(
        client, "phase4-skip-locked-retry", _fan_out("skip-locked", {"only": "true"})
    )
    run_id = _trigger(client, dag_id)
    init_db()
    assert activate_queued_node_run("worker-skip") == run_id
    evaluate_ready_control_nodes()

    original = node_executor.claim_next_ready_executable_node
    calls = 0

    def transient_skip_locked(worker_id=None):
        nonlocal calls
        calls += 1
        if calls <= 2:
            return None
        return original(worker_id)

    monkeypatch.setattr(
        node_executor, "claim_next_ready_executable_node", transient_skip_locked
    )
    node_tick("worker-skip")
    assert calls >= 3
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    assert _attempt_status(client, run_id, "only") == "success"
    assert reconcile_runtime_counter() == 0


def test_node_tick_waits_out_row_lock_contention(client, node_env):
    """A held run row makes claims return None; the drain must wait, not exit."""
    node_env(
        NODE_MAX_PARALLEL_PER_RUN="2",
        WORKER_NODE_SLOTS="2",
        NODE_MAX_PARALLEL_GLOBAL="4",
    )
    dag_id = _version(
        client, "phase4-row-lock-contention", _fan_out("row-lock", {"only": "true"})
    )
    run_id = _trigger(client, dag_id)
    init_db()
    assert activate_queued_node_run("worker-lock") == run_id
    evaluate_ready_control_nodes()

    locked = threading.Event()
    release = threading.Event()
    holder_errors: list[BaseException] = []

    def hold_run_row() -> None:
        try:
            with get_engine().connect() as connection:
                transaction = connection.begin()
                connection.execute(
                    select(Run.id).where(Run.id == run_id).with_for_update()
                ).scalar_one()
                locked.set()
                release.wait(timeout=10)
                transaction.commit()
        except BaseException as exc:  # noqa: BLE001 - surfaced by the test
            holder_errors.append(exc)
            locked.set()

    holder = threading.Thread(target=hold_run_row, daemon=True)
    holder.start()
    assert locked.wait(timeout=5), "lock holder did not start"
    timer = threading.Timer(0.4, release.set)
    timer.start()
    started = time.monotonic()
    try:
        node_tick("worker-lock")
    finally:
        timer.cancel()
        release.set()
        holder.join(timeout=5)
    elapsed = time.monotonic() - started
    assert not holder.is_alive()
    assert not holder_errors, holder_errors[0]
    assert elapsed >= 0.3, "node_tick returned while the run row was still locked"
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    assert _attempt_status(client, run_id, "only") == "success"
    assert reconcile_runtime_counter() == 0


def test_multi_worker_node_tick_stress_drains_parallel_runs(client, node_env):
    """Four concurrent workers drain queued runs without stranding attempts."""
    node_env(
        NODE_MAX_PARALLEL_PER_RUN="2",
        WORKER_NODE_SLOTS="3",
        NODE_MAX_PARALLEL_GLOBAL="4",
    )
    run_ids: list[int] = []
    for dag_index in range(2):
        dag_id = _version(
            client,
            f"phase4-stress-{dag_index}",
            _fan_out(
                f"stress{dag_index}",
                {f"n{index}": "sleep 0.2" for index in range(4)},
            ),
            concurrency=10,
        )
        run_ids.extend(_trigger(client, dag_id) for _ in range(4))
    init_db()

    workers = 4
    barrier = threading.Barrier(workers)

    def stress_worker(worker_id: str) -> None:
        barrier.wait(timeout=10)
        node_tick(worker_id)

    started = [
        _run_in_thread(stress_worker, f"worker-stress-{index}")
        for index in range(workers)
    ]
    raw_threads = [thread for thread, _errors in started]
    seen = _observe_running(run_ids, raw_threads, timeout=90.0)
    for thread, errors in started:
        thread.join(timeout=60)
        assert not thread.is_alive(), "stress worker did not converge"
        assert not errors, errors[0]
    assert seen and max(seen) <= 4, f"global cap exceeded: {max(seen)}"
    assert max(seen) >= 2, "parallel workers never overlapped"
    for run_id in run_ids:
        body = client.get(f"/runs/{run_id}").json()
        assert body["status"] == "success", body
        assert all(row["status"] == "success" for row in body["attempts"]), body
    assert _running_executable_count() == 0
    with get_session_factory()() as session:
        leftover = session.scalar(
            select(func.count())
            .select_from(Attempt)
            .where(
                Attempt.run_id.in_(run_ids),
                Attempt.status.in_((RunStatus.QUEUED, RunStatus.RUNNING)),
            )
        )
    assert int(leftover or 0) == 0
    assert reconcile_runtime_counter() == 0


def test_a_node_failure_leaves_an_independent_branch_running(client, node_env, tmp_path):
    """Airflow semantics: the slow sibling finishes, its downstream runs, the run fails."""
    node_env(
        NODE_MAX_PARALLEL_PER_RUN="2",
        WORKER_NODE_SLOTS="2",
        NODE_MAX_PARALLEL_GLOBAL="4",
    )
    started = tmp_path / "slow.started"
    finished = tmp_path / "slow.finished"
    definition = {
        "nodes": [
            {"id": "start", "display_name": "start", "operator": "start", "config": {}},
            {
                "id": "fail",
                "display_name": "fail",
                "operator": "bash",
                # Delay the failure so the slow sibling is already running.
                "config": {"command": "sleep 1; exit 3"},
            },
            {
                "id": "slow",
                "display_name": "slow",
                "operator": "bash",
                "config": {"command": f"touch {started}; sleep 3; touch {finished}"},
            },
            {
                "id": "after",
                "display_name": "after",
                "operator": "bash",
                "config": {"command": "true"},
            },
        ],
        "edges": [
            {"source": "start", "target": "fail"},
            {"source": "start", "target": "slow"},
            {"source": "slow", "target": "after"},
        ],
    }
    dag_id = _version(client, "phase4-failure-isolation", definition)
    run_id = _trigger(client, dag_id)
    thread, errors = _run_in_thread(poll_once)
    assert _wait_until(lambda: started.exists(), timeout=10), "slow sibling never started"
    assert _wait_until(
        lambda: _attempt_status(client, run_id, "fail") == "failed",
        timeout=10,
    )
    # The failure does not finalize the run while the sibling is alive.
    running = client.get(f"/runs/{run_id}").json()
    assert running["status"] == "running", running
    assert _wait_until(
        lambda: _attempt_status(client, run_id, "slow") == "success",
        timeout=15,
    )
    assert finished.exists(), "the independent branch was killed"
    assert _wait_until(
        lambda: _attempt_status(client, run_id, "after") == "success",
        timeout=10,
    )
    thread.join(timeout=20)
    assert not thread.is_alive(), "poll_once did not converge"
    assert not errors, errors[0]
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed", body
    assert _running_executable_count([run_id]) == 0
    assert reconcile_runtime_counter() == 0


def test_stale_lease_releases_its_global_slot(client, node_env):
    node_env(NODE_MAX_PARALLEL_PER_RUN="1", WORKER_NODE_SLOTS="1", NODE_MAX_PARALLEL_GLOBAL="2")
    dag_id = _version(
        client, "phase4-stale-counter", _fan_out("stale", {"only": "sleep 30"})
    )
    run_id = _trigger(client, dag_id)
    assert activate_queued_node_run("worker-stale") == run_id
    evaluate_ready_control_nodes()
    attempt_id = claim_next_ready_executable_node("worker-stale")
    assert attempt_id is not None
    with get_session_factory()() as session:
        session.execute(
            update(Attempt)
            .where(Attempt.id == attempt_id)
            .values(lease_expires_at=func.now() - timedelta(seconds=5))
        )
        session.commit()
    touched = recover_stale_nodes()
    assert run_id in touched
    with get_session_factory()() as session:
        attempt = session.get(Attempt, attempt_id)
        assert attempt is not None
        assert as_status(attempt.status) is RunStatus.FAILED
        assert attempt.failure_cause == "stale_lease"
    assert client.get(f"/runs/{run_id}").json()["status"] == "failed"
    assert reconcile_runtime_counter() == 0
    with get_session_factory()() as session:
        counter = session.get(RuntimeCounter, RUNTIME_COUNTER_ID)
        assert counter is not None and counter.running_nodes == 0


def test_connection_gate_is_per_attempt_not_per_run(client, node_env):
    node_env()
    dag_id = _version(client, "phase4-gate", _fan_out("gate", {"one": "true", "two": "true"}))
    run_id = _trigger(client, dag_id)
    assert activate_queued_node_run("worker-gate") == run_id
    with get_session_factory()() as session:
        source = DataSource(name="phase4-gate-source", jdbc_url="jdbc:postgresql://x/y")
        source.max_concurrency = 2
        session.add(source)
        session.commit()
        source_id = source.id
        attempts = list(
            session.scalars(
                select(Attempt)
                .where(
                    Attempt.run_id == run_id,
                    Attempt.node_id.in_(("one", "two")),
                )
                .order_by(Attempt.id.asc())
            ).all()
        )
        attempt_ids = [attempt.id for attempt in attempts]
    assert len(attempt_ids) == 2
    target = GateTarget(kind="data_source", connection_id=source_id, name="phase4-gate-source")
    first = RunGate(run_id, "worker-gate", attempt_id=attempt_ids[0])
    second = RunGate(run_id, "worker-gate", attempt_id=attempt_ids[1])
    assert isinstance(first.try_take(attempt_ids[0], target), Seat)
    assert isinstance(second.try_take(attempt_ids[1], target), Seat)
    # One attempt closing its gate must not delete the sibling's held seat.
    first.close()
    with get_session_factory()() as session:
        sibling = session.scalar(
            select(ConnectionSlot).where(ConnectionSlot.attempt_id == attempt_ids[1])
        )
        assert sibling is not None and sibling.state == SLOT_HELD
    second.give_back(attempt_ids[1])
    with get_session_factory()() as session:
        assert (
            session.scalar(
                select(ConnectionSlot).where(ConnectionSlot.attempt_id == attempt_ids[1])
            )
            is None
        )
    # A one-seat connection still serialises two attempts of one run.
    with get_session_factory()() as session:
        source = session.get(DataSource, source_id)
        assert source is not None
        source.max_concurrency = 1
        session.commit()
    gate_a = RunGate(run_id, "worker-gate", attempt_id=attempt_ids[0])
    gate_b = RunGate(run_id, "worker-gate", attempt_id=attempt_ids[1])
    assert isinstance(gate_a.try_take(attempt_ids[0], target), Seat)
    assert isinstance(gate_b.try_take(attempt_ids[1], target), Busy)
    gate_a.give_back(attempt_ids[0])
    assert isinstance(gate_b.try_take(attempt_ids[1], target), Seat)
    gate_b.give_back(attempt_ids[1])


def test_xcom_from_parallel_nodes_is_preserved_and_reloaded(client, node_env):
    definition = {
        "nodes": [
            {"id": "start", "display_name": "start", "operator": "start", "config": {}},
            {
                "id": "left",
                "display_name": "left",
                "operator": "bash",
                "config": {"command": "printf '%s\\n' 'XCOM {\"v\": \"left\"}'"},
                "pass_output_to_downstream": True,
            },
            {
                "id": "right",
                "display_name": "right",
                "operator": "bash",
                "config": {"command": "printf '%s\\n' 'XCOM {\"v\": \"right\"}'"},
                "pass_output_to_downstream": True,
            },
            {
                "id": "join",
                "display_name": "join",
                "operator": "bash",
                "config": {"command": "echo got-{{ xcom.left.v }}-{{ xcom.right.v }}"},
            },
        ],
        "edges": [
            {"source": "start", "target": "left"},
            {"source": "start", "target": "right"},
            {"source": "left", "target": "join"},
            {"source": "right", "target": "join"},
        ],
    }
    dag_id = _version(client, "phase4-xcom", definition)
    run_id = _trigger(client, dag_id)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    with get_session_factory()() as session:
        rows = session.scalars(
            select(AttemptXcom).where(AttemptXcom.run_id == run_id)
        ).all()
        values = {(row.node_id, row.key): row.value for row in rows}
    assert values[("left", "v")] == "left"
    assert values[("right", "v")] == "right"
    join_id = next(row["id"] for row in body["attempts"] if row["node_id"] == "join")
    join_log = next(row["log_path"] for row in body["attempts"] if row["node_id"] == "join")
    assert join_log
    log_text = client.get(f"/runs/{run_id}/attempts/{join_id}/log").text
    assert "got-left-right" in log_text


def test_claimed_sibling_is_cancelled_when_the_run_is_already_terminal(
    client, node_env
):
    node_env(NODE_MAX_PARALLEL_PER_RUN="2", WORKER_NODE_SLOTS="2", NODE_MAX_PARALLEL_GLOBAL="4")
    dag_id = _version(
        client,
        "phase4-race-claim",
        _fan_out("race", {"one": "sleep 30", "two": "sleep 30"}),
    )
    run_id = _trigger(client, dag_id)
    init_db()
    assert activate_queued_node_run("worker-race") == run_id
    evaluate_ready_control_nodes()
    sibling = claim_next_ready_executable_node("worker-race")
    assert sibling is not None
    # Simulate another finalizer marking the run terminal between the claim
    # and the slot's context load.
    with get_session_factory()() as session:
        session.execute(
            update(Run).where(Run.id == run_id).values(status=RunStatus.FAILED)
        )
        session.commit()
    result = execute_claimed_node(sibling, "worker-race")
    assert result == "cancelled"
    with get_session_factory()() as session:
        attempt = session.get(Attempt, sibling)
        assert attempt is not None
        assert as_status(attempt.status) is RunStatus.CANCELLED
        assert attempt.failure_cause == "cancelled"
    assert reconcile_runtime_counter() == 0


def test_success_losing_the_terminal_race_settles_cancelled(
    client, node_env, monkeypatch
):
    node_env(NODE_MAX_PARALLEL_PER_RUN="2", WORKER_NODE_SLOTS="2", NODE_MAX_PARALLEL_GLOBAL="4")
    definition = {
        "nodes": [
            {"id": "start", "display_name": "start", "operator": "start", "config": {}},
            {
                "id": "only",
                "display_name": "only",
                "operator": "bash",
                "config": {"command": "printf '%s\\n' 'XCOM {\"ok\": true}'"},
                "pass_output_to_downstream": True,
            },
        ],
        "edges": [{"source": "start", "target": "only"}],
    }
    dag_id = _version(client, "phase4-race-publish", definition)
    run_id = _trigger(client, dag_id)
    original_publish = node_executor._publish_success

    def publish_then_fail(attempt_id, identity, context):
        # The success path checked the run just before this call; make the run
        # fail after that check and before the success compare-and-set.
        with get_session_factory()() as session:
            session.execute(
                update(Run).where(Run.id == run_id).values(status=RunStatus.FAILED)
            )
            session.commit()
        return original_publish(attempt_id, identity, context)

    monkeypatch.setattr(node_executor, "_publish_success", publish_then_fail)
    poll_once()
    attempt = _attempt_status(client, run_id, "only")
    assert attempt == "cancelled"
    with get_session_factory()() as session:
        row = session.scalar(
            select(Attempt).where(Attempt.run_id == run_id, Attempt.node_id == "only")
        )
        assert row is not None
        assert as_status(row.status) is RunStatus.CANCELLED
        assert row.failure_cause == "cancelled"
    assert reconcile_runtime_counter() == 0


def test_redaction_scope_is_thread_local():
    barrier = threading.Barrier(2)
    results: dict[str, tuple[str, str]] = {}

    def worker(name: str, own: str, other: str) -> None:
        with redacting([own]):
            barrier.wait(timeout=5)
            results[name] = (redact(own), redact(other))

    first = threading.Thread(target=worker, args=("a", "secret-a", "secret-b"))
    second = threading.Thread(target=worker, args=("b", "secret-b", "secret-a"))
    first.start()
    second.start()
    first.join(timeout=5)
    second.join(timeout=5)
    assert results["a"] == ("***", "secret-b")
    assert results["b"] == ("***", "secret-a")
