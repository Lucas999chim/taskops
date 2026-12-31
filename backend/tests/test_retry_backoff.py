"""W3-PR2: node retry delay and exponential backoff via non-blocking reschedule."""

from __future__ import annotations

import threading
import time
from datetime import datetime, timedelta, timezone

import pytest
from pydantic import ValidationError
from sqlalchemy import select

from app.config import Settings, get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.runtime_counter import RUNTIME_COUNTER_ID, RuntimeCounter
from app.services.graph import retry_settings_error
from app.services.node_executor import wake_due_reschedules
from app.services.retry_policy import (
    compute_retry_delay_seconds,
    node_retry_delay_seconds,
    node_retry_exponential_backoff,
)
from app.worker import poll_once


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
            "NODE_DEFAULT_MAX_RETRIES": "0",
            "NODE_DEFAULT_RETRY_DELAY_SECONDS": "0",
            "NODE_RETRY_MAX_DELAY_SECONDS": "3600",
        }
        values.update(overrides)
        for key, value in values.items():
            monkeypatch.setenv(key, value)
        get_settings.cache_clear()

    apply()
    yield apply
    get_settings.cache_clear()


def _node(node_id: str, operator: str, config: dict | None = None) -> dict:
    return {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": config or {},
    }


def _definition(nodes: list[dict], edges: list[dict]) -> dict:
    return {"nodes": nodes, "edges": edges}


def _create_dag(client, name: str) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 10})
    assert created.status_code == 201, created.text
    return int(created.json()["id"])


def _publish(client, name: str, definition: dict) -> int:
    dag_id = _create_dag(client, name)
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int) -> int:
    response = client.post(f"/dags/{dag_id}/trigger", json={})
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def _rows(body: dict, node_id: str) -> list[dict]:
    return sorted(
        (row for row in body["attempts"] if row["node_id"] == node_id),
        key=lambda row: row["retry_index"],
    )


def _ts(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _sleep_until(moment: datetime) -> None:
    """Sleep until the wall clock has passed ``moment``."""
    remaining = (moment - datetime.now(timezone.utc)).total_seconds()
    if remaining > 0:
        time.sleep(remaining + 0.05)


def _flaky_command(marker, fail_times: int = 1) -> str:
    return (
        f'c=$(cat "{marker}" 2>/dev/null || echo 0); c=$((c+1)); '
        f'echo "$c" > "{marker}"; [ "$c" -gt {fail_times} ]'
    )


def _retry_delay_settings(monkeypatch):
    monkeypatch.delenv("NODE_DEFAULT_RETRY_DELAY_SECONDS", raising=False)
    monkeypatch.delenv("NODE_RETRY_MAX_DELAY_SECONDS", raising=False)
    settings = Settings(_env_file=None)
    assert settings.node_default_retry_delay_seconds == 0
    assert settings.node_retry_max_delay_seconds == 3600


def test_retry_delay_settings_defaults_and_bounds(monkeypatch):
    _retry_delay_settings(monkeypatch)
    for key, value in [
        ("NODE_DEFAULT_RETRY_DELAY_SECONDS", "-1"),
        ("NODE_DEFAULT_RETRY_DELAY_SECONDS", "86401"),
        ("NODE_RETRY_MAX_DELAY_SECONDS", "0"),
        ("NODE_RETRY_MAX_DELAY_SECONDS", "86401"),
    ]:
        monkeypatch.setenv(key, value)
        with pytest.raises(ValidationError):
            Settings(_env_file=None)


def test_delay_policy_formula_and_clamps(node_env):
    assert compute_retry_delay_seconds({}, 1) == 0
    assert (
        compute_retry_delay_seconds(
            {"config": {"retry_delay_seconds": 0, "retry_exponential_backoff": True}},
            3,
        )
        == 0
    )

    fixed = {"config": {"retry_delay_seconds": 5}}
    assert [compute_retry_delay_seconds(fixed, n) for n in (1, 2, 3, 20)] == [5, 5, 5, 5]

    backoff = {
        "config": {"retry_delay_seconds": 5, "retry_exponential_backoff": True}
    }
    assert node_retry_exponential_backoff(backoff) is True
    assert [compute_retry_delay_seconds(backoff, n) for n in (1, 2, 3, 4)] == [
        5,
        10,
        20,
        40,
    ]
    assert compute_retry_delay_seconds(backoff, 20) == 3600

    node_env(NODE_RETRY_MAX_DELAY_SECONDS="7")
    assert [compute_retry_delay_seconds(backoff, n) for n in (1, 2, 3)] == [5, 7, 7]
    assert compute_retry_delay_seconds(fixed, 4) == 5
    node_env(NODE_RETRY_MAX_DELAY_SECONDS="3")
    assert compute_retry_delay_seconds(fixed, 1) == 3
    node_env(NODE_DEFAULT_RETRY_DELAY_SECONDS="9", NODE_RETRY_MAX_DELAY_SECONDS="3600")
    assert node_retry_delay_seconds({}) == 9
    assert node_retry_delay_seconds({"config": {}}) == 9
    assert node_retry_delay_seconds({"config": {"retry_delay_seconds": 2}}) == 2
    assert node_retry_delay_seconds({"config": {"retry_delay_seconds": -4}}) == 0
    assert node_retry_delay_seconds({"config": {"retry_delay_seconds": 999_999}}) == 86_400
    assert (
        node_retry_exponential_backoff(
            {"config": {"retry_exponential_backoff": "true"}}
        )
        is False
    )


def test_retry_settings_validation_rejects_bad_values(client):
    dag_id = _create_dag(client, "w3pr2-validation")

    def bad(config: dict) -> tuple[int, str]:
        definition = _definition(
            [
                _node("start", "start"),
                _node("work", "bash", {"command": "true", **config}),
            ],
            [{"source": "start", "target": "work"}],
        )
        response = client.post(
            f"/dags/{dag_id}/versions", json={"definition": definition}
        )
        detail = response.json().get("detail", "") if response.headers.get(
            "content-type", ""
        ).startswith("application/json") else response.text
        return response.status_code, str(detail)

    for value in (-1, 86_401, 1.5, "5", True, None):
        status, detail = bad({"retry_delay_seconds": value})
        assert status == 400, (value, status, detail)
        assert "retry_delay_seconds" in detail
        saved = client.put(
            f"/dags/{dag_id}/draft",
            json={
                "definition": _definition(
                    [
                        _node("start", "start"),
                        _node(
                            "work",
                            "bash",
                            {"command": "true", "retry_delay_seconds": value},
                        ),
                    ],
                    [{"source": "start", "target": "work"}],
                )
            },
        )
        assert saved.status_code == 400, (value, saved.text)
        assert "retry_delay_seconds" in saved.json()["detail"]

    for value in ("yes", 1, 0, None):
        status, detail = bad({"retry_exponential_backoff": value})
        assert status == 400, (value, status, detail)
        assert "retry_exponential_backoff" in detail

    # Valid values are accepted and persist in the published snapshot.
    valid = _definition(
        [
            _node("start", "start"),
            _node(
                "work",
                "bash",
                {
                    "command": "true",
                    "max_retries": 2,
                    "retry_delay_seconds": 86_400,
                    "retry_exponential_backoff": True,
                },
            ),
        ],
        [{"source": "start", "target": "work"}],
    )
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": valid})
    assert published.status_code == 201, published.text

    # Control nodes are inline and cannot carry retry delay settings.
    for operator in ("start", "empty"):
        problem = retry_settings_error(
            _definition(
                [_node("control", operator, {"retry_delay_seconds": 5})], []
            )
        )
        assert problem == "control: control nodes do not support retry_delay_seconds"
        problem = retry_settings_error(
            _definition(
                [_node("control", operator, {"retry_exponential_backoff": True})],
                [],
            )
        )
        assert (
            problem
            == "control: control nodes do not support retry_exponential_backoff"
        )
    branch_problem = retry_settings_error(
        _definition(
            [
                _node("control", "branch", {"retry_delay_seconds": 5}),
                _node("left", "bash", {"command": "true"}),
                _node("right", "bash", {"command": "true"}),
            ],
            [
                {"source": "control", "target": "left", "label": "true"},
                {"source": "control", "target": "right", "label": "false"},
            ],
        )
    )
    assert branch_problem == "control: control nodes do not support retry_delay_seconds"

    # The publish endpoint refuses control node retry settings too.
    bad_control = _definition(
        [_node("start", "start", {"retry_delay_seconds": 5})], []
    )
    refused = client.post(
        f"/dags/{dag_id}/versions", json={"definition": bad_control}
    )
    assert refused.status_code == 400, refused.text
    assert "retry_delay_seconds" in refused.json()["detail"]


def test_zero_delay_keeps_immediate_retry_with_backoff_enabled(
    client, node_env, tmp_path, monkeypatch
):
    marker = tmp_path / "zero-delay"
    definition = _definition(
        [
            _node("start", "start"),
            _node(
                "flaky",
                "bash",
                {
                    "command": _flaky_command(marker, 1),
                    "max_retries": 2,
                    "retry_delay_seconds": 0,
                    "retry_exponential_backoff": True,
                },
            ),
        ],
        [{"source": "start", "target": "flaky"}],
    )
    dag_id = _publish(client, "w3pr2-zero-delay", definition)
    run_id = _trigger(client, dag_id)

    # Deterministic zero-delay contract: the retry policy is consulted and
    # returns 0, no backoff sleep or reschedule is scheduled, and one
    # poll_once() drains both attempts synchronously.
    real_compute = compute_retry_delay_seconds
    delay_calls: list[tuple[int, int]] = []

    def spy_compute(node, failed_attempt_number):
        value = real_compute(node, failed_attempt_number)
        delay_calls.append((failed_attempt_number, value))
        return value

    for target in (
        "app.services.node_executor.transitions.compute_retry_delay_seconds",
        "app.services.execution.compute_retry_delay_seconds",
    ):
        monkeypatch.setattr(target, spy_compute)

    waited: list[int] = []

    def fail_if_backoff_waits(seconds, **kwargs):
        waited.append(seconds)
        raise AssertionError("zero-delay retry must not wait in-process")

    monkeypatch.setattr(
        "app.services.execution._wait_retry_delay", fail_if_backoff_waits
    )

    poll_once()

    assert delay_calls == [(1, 0)]
    assert waited == []
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    rows = _rows(body, "flaky")
    assert [row["retry_index"] for row in rows] == [0, 1]
    assert [row["status"] for row in rows] == ["failed", "success"]
    assert all(row["status"] != "rescheduled" for row in rows)
    assert rows[0]["reschedule_at"] is None
    log = client.get(f"/runs/{run_id}/attempts/{rows[0]['id']}/log").json()["content"]
    assert "retry 1/2 queued" in log
    assert "Waiting" not in log


def test_retry_backoff_parks_without_a_slot_and_doubles_the_wait(
    client, node_env, tmp_path
):
    marker = tmp_path / "backoff-count"
    definition = _definition(
        [
            _node("start", "start"),
            _node(
                "flaky",
                "bash",
                {
                    "command": _flaky_command(marker, 2),
                    "max_retries": 2,
                    "retry_delay_seconds": 1,
                    "retry_exponential_backoff": True,
                },
            ),
        ],
        [{"source": "start", "target": "flaky"}],
    )
    dag_id = _publish(client, "w3pr2-backoff", definition)
    run_id = _trigger(client, dag_id)

    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running", body
    rows = _rows(body, "flaky")
    assert [row["status"] for row in rows] == ["failed", "rescheduled"]
    first_wait = rows[1]
    assert first_wait["retry_index"] == 1
    expected_first = "Waiting 1s before retry 2/3"
    assert first_wait["reschedule_summary"] == expected_first
    assert first_wait["sensor_state"] == {
        "kind": "retry_backoff",
        "summary": expected_first,
    }
    assert first_wait["reschedule_at"] is not None
    first_gap = (_ts(first_wait["reschedule_at"]) - _ts(rows[0]["finished_at"])).total_seconds()
    assert 0.8 <= first_gap <= 1.8, first_gap
    with get_session_factory()() as session:
        counter = session.get(RuntimeCounter, RUNTIME_COUNTER_ID)
        assert counter is None or counter.running_nodes == 0
    retry_log = client.get(
        f"/runs/{run_id}/attempts/{first_wait['id']}/log"
    ).json()["content"]
    assert expected_first in retry_log

    # Before the wake time the retry is not woken or claimed. Drive the wake
    # gate with an explicit clock so a slow runner cannot let the 1s window
    # expire while the assertions above run.
    first_due = _ts(first_wait["reschedule_at"])
    assert wake_due_reschedules(first_due - timedelta(milliseconds=1)) == 0
    rows = _rows(client.get(f"/runs/{run_id}").json(), "flaky")
    assert [row["status"] for row in rows] == ["failed", "rescheduled"]
    assert marker.read_text(encoding="utf-8").strip() == "1"

    # Wait for the first retry; its failure schedules the second wait (~2s).
    _sleep_until(first_due)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running", body
    rows = _rows(body, "flaky")
    assert [row["status"] for row in rows] == ["failed", "failed", "rescheduled"]
    second_wait = rows[2]
    assert second_wait["retry_index"] == 2
    expected_second = "Waiting 2s before retry 3/3"
    assert second_wait["reschedule_summary"] == expected_second
    assert second_wait["sensor_state"] == {
        "kind": "retry_backoff",
        "summary": expected_second,
    }
    assert marker.read_text(encoding="utf-8").strip() == "2"
    between_failures = (
        _ts(rows[1]["finished_at"]) - _ts(rows[0]["finished_at"])
    ).total_seconds()
    assert between_failures >= 0.8, between_failures
    second_gap = (
        _ts(second_wait["reschedule_at"]) - _ts(rows[1]["finished_at"])
    ).total_seconds()
    assert 1.8 <= second_gap <= 2.8, second_gap
    with get_session_factory()() as session:
        counter = session.get(RuntimeCounter, RUNTIME_COUNTER_ID)
        assert counter is None or counter.running_nodes == 0

    # The doubled wait is not woken early either.
    second_due = _ts(second_wait["reschedule_at"])
    assert wake_due_reschedules(second_due - timedelta(milliseconds=1)) == 0
    assert marker.read_text(encoding="utf-8").strip() == "2"

    # The third attempt wakes after ~2s and succeeds.
    _sleep_until(second_due)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    rows = _rows(body, "flaky")
    assert [row["retry_index"] for row in rows] == [0, 1, 2]
    assert [row["attempt_number"] for row in rows] == [1, 1, 1]
    assert [row["status"] for row in rows] == ["failed", "failed", "success"]
    time_to_third = (
        _ts(rows[2]["finished_at"]) - _ts(rows[1]["finished_at"])
    ).total_seconds()
    assert time_to_third >= 1.8, time_to_third
    assert marker.read_text(encoding="utf-8").strip() == "3"
    final_log = client.get(
        f"/runs/{run_id}/attempts/{second_wait['id']}/log"
    ).json()["content"]
    assert "wake: continuing after reschedule" in final_log


def test_retry_wait_releases_the_only_worker_slot_for_a_sibling(
    client, node_env, tmp_path
):
    node_env(WORKER_NODE_SLOTS="1", NODE_MAX_PARALLEL_PER_RUN="2")
    flaky_marker = tmp_path / "slot-flaky"
    sibling_marker = tmp_path / "slot-sibling"
    definition = _definition(
        [
            _node("start", "start"),
            _node(
                "a_flaky",
                "bash",
                {
                    "command": (
                        f'if [ -f "{flaky_marker}" ]; then exit 0; '
                        f'else touch "{flaky_marker}"; exit 1; fi'
                    ),
                    "max_retries": 1,
                    "retry_delay_seconds": 60,
                },
            ),
            _node(
                "b_sibling",
                "bash",
                {"command": f'echo ran > "{sibling_marker}"'},
            ),
        ],
        [
            {"source": "start", "target": "a_flaky"},
            {"source": "start", "target": "b_sibling"},
        ],
    )
    dag_id = _publish(client, "w3pr2-slot-release", definition)
    run_id = _trigger(client, dag_id)

    started = time.monotonic()
    poll_once()
    elapsed = time.monotonic() - started
    assert elapsed < 10, elapsed

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running", body
    flaky_rows = _rows(body, "a_flaky")
    assert [row["status"] for row in flaky_rows] == ["failed", "rescheduled"]
    assert flaky_rows[1]["reschedule_summary"] == "Waiting 60s before retry 2/2"
    sibling_rows = _rows(body, "b_sibling")
    assert [row["status"] for row in sibling_rows] == ["success"]
    assert sibling_marker.read_text(encoding="utf-8").strip() == "ran"
    with get_session_factory()() as session:
        counter = session.get(RuntimeCounter, RUNTIME_COUNTER_ID)
        assert counter is None or counter.running_nodes == 0

    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    assert client.get(f"/runs/{run_id}").json()["status"] == "cancelled"


def test_wake_due_reschedules_moves_retry_backoff_to_queued(
    client, node_env, tmp_path
):
    marker = tmp_path / "wake-retry"
    definition = _definition(
        [
            _node("start", "start"),
            _node(
                "flaky",
                "bash",
                {
                    "command": (
                        f'if [ -f "{marker}" ]; then exit 0; '
                        f'else touch "{marker}"; exit 1; fi'
                    ),
                    "max_retries": 1,
                    "retry_delay_seconds": 60,
                },
            ),
        ],
        [{"source": "start", "target": "flaky"}],
    )
    dag_id = _publish(client, "w3pr2-wake", definition)
    run_id = _trigger(client, dag_id)
    poll_once()

    rows = _rows(client.get(f"/runs/{run_id}").json(), "flaky")
    assert [row["status"] for row in rows] == ["failed", "rescheduled"]
    retry_id = rows[1]["id"]

    assert wake_due_reschedules(datetime.now(timezone.utc)) == 0
    future = datetime.now(timezone.utc) + timedelta(seconds=61)
    assert wake_due_reschedules(future) == 1

    with get_session_factory()() as session:
        attempt = session.scalar(select(Attempt).where(Attempt.id == retry_id))
        assert attempt is not None
        assert attempt.status == AttemptStatus.QUEUED
        assert attempt.reschedule_at is None
        assert attempt.sensor_state is None
    log = client.get(f"/runs/{run_id}/attempts/{retry_id}/log").json()["content"]
    assert "wake: continuing after reschedule" in log

    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    rows = _rows(body, "flaky")
    assert [row["status"] for row in rows] == ["failed", "success"]


def test_cancel_during_retry_backoff_wait_is_immediate(
    client, node_env, tmp_path
):
    marker = tmp_path / "cancel-retry"
    definition = _definition(
        [
            _node("start", "start"),
            _node(
                "flaky",
                "bash",
                {
                    "command": f'touch "{marker}"; exit 1',
                    "max_retries": 3,
                    "retry_delay_seconds": 60,
                },
            ),
        ],
        [{"source": "start", "target": "flaky"}],
    )
    dag_id = _publish(client, "w3pr2-cancel", definition)
    run_id = _trigger(client, dag_id)
    poll_once()

    rows = _rows(client.get(f"/runs/{run_id}").json(), "flaky")
    assert [row["status"] for row in rows] == ["failed", "rescheduled"]
    waiting = rows[1]
    assert waiting["reschedule_summary"] == "Waiting 60s before retry 2/4"

    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "cancelled", body
    rows = _rows(body, "flaky")
    assert [row["status"] for row in rows] == ["failed", "cancelled"]
    assert rows[1]["id"] == waiting["id"]
    assert rows[1]["error_summary"] == "cancelled"
    assert rows[1]["reschedule_at"] is None
    assert rows[1]["sensor_state"] is None
    assert rows[1]["reschedule_summary"] is None
    with get_session_factory()() as session:
        attempt = session.scalar(select(Attempt).where(Attempt.id == waiting["id"]))
        assert attempt is not None
        assert attempt.sensor_state is None
        assert attempt.reschedule_at is None

    future = datetime.now(timezone.utc) + timedelta(hours=2)
    assert wake_due_reschedules(future) == 0
    after = client.get(f"/runs/{run_id}").json()
    assert after["status"] == "cancelled"
    assert [row["status"] for row in _rows(after, "flaky")] == ["failed", "cancelled"]
    assert marker.read_text(encoding="utf-8") == ""


def test_sequential_executor_honors_retry_delay(
    client, sequential_executor_for_legacy_tests, tmp_path
):
    marker = tmp_path / "seq-delay"
    definition = _definition(
        [
            _node("start", "start"),
            _node(
                "flaky",
                "bash",
                {
                    "command": _flaky_command(marker, 1),
                    "max_retries": 1,
                    "retry_delay_seconds": 1,
                },
            ),
        ],
        [{"source": "start", "target": "flaky"}],
    )
    dag_id = _publish(client, "w3pr2-sequential-delay", definition)
    run_id = _trigger(client, dag_id)

    started = time.monotonic()
    assert poll_once() == run_id
    elapsed = time.monotonic() - started
    assert elapsed >= 0.9, elapsed

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    rows = _rows(body, "flaky")
    assert [row["retry_index"] for row in rows] == [0, 1]
    assert [row["status"] for row in rows] == ["failed", "success"]
    old_log = client.get(
        f"/runs/{run_id}/attempts/{rows[0]['id']}/log"
    ).json()["content"]
    assert "queued after 1s retry delay" in old_log
    retry_log = client.get(
        f"/runs/{run_id}/attempts/{rows[1]['id']}/log"
    ).json()["content"]
    assert "Waiting 1s before retry 2/2" in retry_log


def test_debug_run_skips_the_retry_delay(
    client, sequential_executor_for_legacy_tests, tmp_path
):
    marker = tmp_path / "debug-delay"
    definition = _definition(
        [
            _node("start", "start"),
            _node(
                "flaky",
                "bash",
                {
                    "command": _flaky_command(marker, 1),
                    "max_retries": 1,
                    "retry_delay_seconds": 60,
                    "retry_exponential_backoff": True,
                },
            ),
        ],
        [{"source": "start", "target": "flaky"}],
    )
    dag_id = _publish(client, "w3pr2-debug-delay", definition)

    started = time.monotonic()
    response = client.post(f"/dags/{dag_id}/debug", json={"definition": definition})
    assert response.status_code == 201, response.text
    assert time.monotonic() - started < 10
    body = response.json()
    assert body["status"] == "success", body
    rows = _rows(body, "flaky")
    assert [row["retry_index"] for row in rows] == [0, 1]
    assert [row["status"] for row in rows] == ["failed", "success"]
    old_log = client.get(
        f"/runs/{body['id']}/attempts/{rows[0]['id']}/log"
    ).json()["content"]
    assert "retry delay skipped for debug/try-run" in old_log


def test_sequential_retry_wait_is_cancel_aware(
    client, sequential_executor_for_legacy_tests, tmp_path
):
    marker = tmp_path / "seq-cancel"
    definition = _definition(
        [
            _node("start", "start"),
            _node(
                "flaky",
                "bash",
                {
                    "command": f'touch "{marker}"; exit 1',
                    "max_retries": 2,
                    "retry_delay_seconds": 30,
                },
            ),
        ],
        [{"source": "start", "target": "flaky"}],
    )
    dag_id = _publish(client, "w3pr2-sequential-cancel", definition)
    run_id = _trigger(client, dag_id)

    result: list[object] = []

    def run() -> None:
        try:
            result.append(poll_once())
        except Exception as exc:  # pragma: no cover - surfaced by assertion below
            result.append(exc)

    thread = threading.Thread(target=run, daemon=True)
    thread.start()

    deadline = time.monotonic() + 10
    waiting = False
    while time.monotonic() < deadline:
        body = client.get(f"/runs/{run_id}").json()
        rows = _rows(body, "flaky")
        if len(rows) == 2 and rows[1]["status"] == "queued":
            log = client.get(
                f"/runs/{run_id}/attempts/{rows[1]['id']}/log"
            ).json()["content"]
            if "Waiting 30s before retry 2/3" in log:
                waiting = True
                break
        time.sleep(0.05)
    assert waiting, "sequential retry did not enter the delay wait"

    cancelled_at = time.monotonic()
    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    thread.join(timeout=5)
    assert not thread.is_alive(), "sequential retry wait did not stop on cancel"
    assert time.monotonic() - cancelled_at < 3

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "cancelled", body
    rows = _rows(body, "flaky")
    assert [row["status"] for row in rows] == ["failed", "cancelled"]
    assert marker.read_text(encoding="utf-8") == ""
