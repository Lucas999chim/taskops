"""Phase B2: SQL sensor and external task sensor."""

from __future__ import annotations

import math
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import update

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.run import Run
from app.models.runtime_counter import RUNTIME_COUNTER_ID, RuntimeCounter
from app.services.logs import log_message
from app.services.operators.external_task_sensor import (
    ExternalSensorRejected,
    parse_spec as parse_external_spec,
)
from app.services.operators.sql_readonly import ReadonlySqlRejected
from app.services.operators.sql_sensor import (
    MAX_POKE_INTERVAL_SECONDS,
    SqlSensorRejected,
    parse_spec as parse_sql_spec,
)
from app.worker import poll_once
from tests.rbac_helpers import (
    create_folder,
    create_local_user,
    grant_folder_acl,
    grant_task_acl,
    login,
)


@pytest.fixture()
def node_mode(monkeypatch):
    for key, value in {
        "NODE_LEVEL_CONCURRENCY": "1",
        "NODE_CANCEL_POLL_MS": "50",
        "NODE_LEASE_TTL_SECONDS": "60",
        "NODE_MAX_PARALLEL_PER_RUN": "4",
        "WORKER_NODE_SLOTS": "4",
        "NODE_MAX_PARALLEL_GLOBAL": "16",
    }.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def _publish(client, name: str, nodes: list[dict], edges: list[dict] | None = None) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 4})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": {"nodes": nodes, "edges": edges or []}},
    )
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int, headers: dict[str, str] | None = None) -> int:
    response = client.post(
        f"/dags/{dag_id}/trigger",
        json={"triggered_by": "ada"},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def _node(node_id: str, operator: str, config: dict, **extra: object) -> dict:
    node = {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": config,
    }
    node.update(extra)
    return node


def _attempt(body: dict, node_id: str) -> dict:
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _messages(client, run_id: int, attempt_id: int) -> list[str]:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    return [log_message(line) for line in response.json()["content"].splitlines()]


def _xcom(client, run_id: int) -> dict:
    response = client.get(f"/runs/{run_id}/xcom")
    assert response.status_code == 200, response.text
    for row in response.json()["attempts"]:
        if row["xcom"]["status"] == "ok" and row["xcom"]["values"]:
            return row["xcom"]["values"]
    return {}


def _exec(pg_target, sql: str) -> None:
    with pg_target.connect() as connection:
        connection.execute(sql)
        connection.commit()


def _source(client, pg_target, name: str = "sensor-db") -> None:
    created = client.post(
        "/data-sources",
        json={
            "name": name,
            "jdbc_url": pg_target.jdbc_url,
            "driver": "postgresql",
            "username": pg_target.username,
            "password": pg_target.password,
        },
    )
    assert created.status_code == 201, created.text


def _wake_attempt(attempt_id: int, *, seconds_ago: int = 1) -> None:
    with get_session_factory()() as session:
        session.execute(
            update(Attempt)
            .where(Attempt.id == attempt_id)
            .values(
                reschedule_at=datetime.now(timezone.utc)
                - timedelta(seconds=seconds_ago)
            )
        )
        session.commit()


def _wait_for_status(client, run_id: int, statuses: set[str], polls: int = 8) -> dict:
    body = client.get(f"/runs/{run_id}").json()
    for _ in range(polls):
        if body["status"] in statuses:
            return body
        poll_once()
        body = client.get(f"/runs/{run_id}").json()
    return body


def test_sql_sensor_parks_then_succeeds_and_publishes_xcom(client, node_mode, pg_target):
    _source(client, pg_target)
    _exec(pg_target, "CREATE TABLE events (n integer)")
    dag_id = _publish(
        client,
        "b2-sql-sensor",
        [
            _node(
                "watch",
                "sql_sensor",
                {
                    "data_source": "sensor-db",
                    "sql": "SELECT n FROM events",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                },
                pass_output_to_downstream=True,
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running"
    watch = _attempt(body, "watch")
    assert watch["status"] == "rescheduled"
    assert watch["reschedule_summary"].startswith("SELECT n FROM events")

    _exec(pg_target, "INSERT INTO events VALUES (1)")
    _wake_attempt(watch["id"])
    body = _wait_for_status(client, run_id, {"success", "failed"})
    assert body["status"] == "success"
    watch = _attempt(body, "watch")
    assert watch["status"] == "success"
    messages = _messages(client, run_id, watch["id"])
    assert any("sql_sensor exited with code 0" in line for line in messages)
    values = _xcom(client, run_id)
    assert values["first_row"] == '{"n":1}'
    assert values["success_condition"] == "truthy"


def test_sql_sensor_zero_rows_with_fail_on_empty_fails(client, node_mode, pg_target):
    _source(client, pg_target)
    _exec(pg_target, "CREATE TABLE empty_events (n integer)")
    dag_id = _publish(
        client,
        "b2-sql-sensor-empty",
        [
            _node(
                "watch",
                "sql_sensor",
                {
                    "data_source": "sensor-db",
                    "sql": "SELECT n FROM empty_events",
                    "poke_interval_seconds": 5,
                    "fail_on_empty": True,
                    "timeout_seconds": 30,
                },
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    watch = _attempt(body, "watch")
    assert watch["status"] == "failed"
    messages = _messages(client, run_id, watch["id"])
    assert any("query returned no rows" in line for line in messages)


def test_sql_sensor_parse_rejects_bad_intervals_and_modes():
    base = {"data_source": "db", "sql": "SELECT 1"}
    for bad in (math.nan, math.inf, 4, MAX_POKE_INTERVAL_SECONDS + 1, True):
        with pytest.raises(SqlSensorRejected):
            parse_sql_spec({**base, "poke_interval_seconds": bad})
    with pytest.raises(SqlSensorRejected):
        parse_sql_spec({**base, "success_condition": "all_rows"})
    with pytest.raises(SqlSensorRejected):
        parse_sql_spec({**base, "fail_on_empty": "yes"})
    with pytest.raises(ReadonlySqlRejected):
        parse_sql_spec({"data_source": "db", "sql": "SELECT * INTO copy FROM events"})


def test_external_task_sensor_aligned_window_and_exact(client, node_mode):
    target = _publish(
        client,
        "b2-target",
        [_node("work", "bash", {"command": "true"})],
    )
    target_run = _trigger(client, target)
    body = _wait_for_status(client, target_run, {"success", "failed"})
    assert body["status"] == "success"

    aligned = _publish(
        client,
        "b2-watch-aligned",
        [
            _node(
                "watch",
                "external_task_sensor",
                {
                    "external_dag_id": str(target),
                    "match_mode": "aligned_schedule",
                    "tolerance_seconds": 3600,
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 60,
                },
                pass_output_to_downstream=True,
            )
        ],
    )
    aligned_run = _trigger(client, aligned)
    poll_once()
    body = client.get(f"/runs/{aligned_run}").json()
    assert body["status"] == "success"
    watch = _attempt(body, "watch")
    assert watch["status"] == "success"
    values = _xcom(client, aligned_run)
    assert values["external_run_id"] == str(target_run)
    assert values["external_status"] == "success"
    assert values["external_node_id"] == ""

    windowed = _publish(
        client,
        "b2-watch-window",
        [
            _node(
                "watch",
                "external_task_sensor",
                {
                    "external_dag_id": target,
                    "match_mode": "latest_within_window",
                    "window_seconds": 3600,
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 60,
                },
            )
        ],
    )
    window_run = _trigger(client, windowed)
    poll_once()
    assert client.get(f"/runs/{window_run}").json()["status"] == "success"

    exact = _publish(
        client,
        "b2-watch-exact",
        [
            _node(
                "watch",
                "external_task_sensor",
                {
                    "external_dag_id": target,
                    "match_mode": "exact_run_id",
                    "external_run_id": str(target_run),
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 60,
                },
            )
        ],
    )
    exact_run = _trigger(client, exact)
    poll_once()
    assert client.get(f"/runs/{exact_run}").json()["status"] == "success"


def test_external_task_sensor_failed_state_fails_fast(client, node_mode):
    target = _publish(
        client,
        "b2-target-fail",
        [_node("work", "bash", {"command": "exit 3"})],
    )
    target_run = _trigger(client, target)
    body = _wait_for_status(client, target_run, {"success", "failed"})
    assert body["status"] == "failed"

    watcher = _publish(
        client,
        "b2-watch-failed",
        [
            _node(
                "watch",
                "external_task_sensor",
                {
                    "external_dag_id": target,
                    "match_mode": "aligned_schedule",
                    "tolerance_seconds": 3600,
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 60,
                },
            )
        ],
    )
    run_id = _trigger(client, watcher)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    watch = _attempt(body, "watch")
    assert watch["status"] == "failed"
    messages = _messages(client, run_id, watch["id"])
    assert any("target is failed" in line for line in messages)


def test_external_task_sensor_node_state_waits_for_that_node(client, node_mode):
    target = _publish(
        client,
        "b2-target-node",
        [
            _node("quick", "empty", {}),
            _node("slow", "timedelta", {"seconds": 30}),
        ],
        [{"source": "quick", "target": "slow"}],
    )
    target_run = _trigger(client, target)
    poll_once()
    body = client.get(f"/runs/{target_run}").json()
    assert body["status"] == "running"
    assert _attempt(body, "quick")["status"] == "success"
    assert _attempt(body, "slow")["status"] == "rescheduled"

    watcher = _publish(
        client,
        "b2-watch-node",
        [
            _node(
                "watch",
                "external_task_sensor",
                {
                    "external_dag_id": target,
                    "external_node_id": "quick",
                    "match_mode": "aligned_schedule",
                    "tolerance_seconds": 3600,
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 60,
                },
                pass_output_to_downstream=True,
            )
        ],
    )
    run_id = _trigger(client, watcher)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    values = _xcom(client, run_id)
    assert values["external_node_id"] == "quick"
    assert values["external_status"] == "success"


def test_external_task_sensor_pending_when_target_is_running(client, node_mode):
    target = _publish(
        client,
        "b2-target-running",
        [_node("wait", "timedelta", {"seconds": 30})],
    )
    target_run = _trigger(client, target)
    poll_once()
    assert client.get(f"/runs/{target_run}").json()["status"] == "running"

    watcher = _publish(
        client,
        "b2-watch-pending",
        [
            _node(
                "watch",
                "external_task_sensor",
                {
                    "external_dag_id": target,
                    "match_mode": "aligned_schedule",
                    "tolerance_seconds": 3600,
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 60,
                },
            )
        ],
    )
    run_id = _trigger(client, watcher)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running"
    watch = _attempt(body, "watch")
    assert watch["status"] == "rescheduled"
    assert watch["reschedule_summary"].startswith("waiting for task")
    with get_session_factory()() as session:
        counter = session.get(RuntimeCounter, RUNTIME_COUNTER_ID)
        assert counter is None or counter.running_nodes == 0

    # Mark the target run success as the worker would, then wake the sensor.
    with get_session_factory()() as session:
        session.execute(
            update(Run).where(Run.id == target_run).values(status="success")
        )
        session.commit()
    _wake_attempt(watch["id"])
    body = _wait_for_status(client, run_id, {"success", "failed"})
    assert body["status"] == "success"


def test_external_task_sensor_timeout_honours_soft_fail(client, node_mode):
    target = _publish(
        client,
        "b2-target-timeout",
        [_node("wait", "timedelta", {"seconds": 60})],
    )
    _trigger(client, target)
    poll_once()
    watcher = _publish(
        client,
        "b2-watch-timeout",
        [
            _node(
                "watch",
                "external_task_sensor",
                {
                    "external_dag_id": target,
                    "match_mode": "aligned_schedule",
                    "tolerance_seconds": 3600,
                    "poke_interval_seconds": 30,
                    "timeout_seconds": 1,
                    "soft_fail": True,
                },
            )
        ],
    )
    run_id = _trigger(client, watcher)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    watch = _attempt(body, "watch")
    assert watch["status"] == "rescheduled"
    with get_session_factory()() as session:
        session.execute(
            update(Attempt)
            .where(Attempt.id == watch["id"])
            .values(
                first_started_at=datetime.now(timezone.utc) - timedelta(seconds=10),
                reschedule_at=datetime.now(timezone.utc) - timedelta(seconds=1),
            )
        )
        session.commit()
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    # soft_fail skips the node; with no other work left the run is a normal
    # success, exactly like the Wait soft_fail contract.
    assert body["status"] == "success"
    watch = _attempt(body, "watch")
    assert watch["status"] == "cancelled"
    assert watch["failure_cause"] == "timeout"
    messages = _messages(client, run_id, watch["id"])
    assert any("soft_fail cancelled the wait" in line for line in messages)


def test_external_task_sensor_cancel_clears_a_parked_wait(client, node_mode):
    target = _publish(
        client,
        "b2-target-cancel",
        [_node("wait", "timedelta", {"seconds": 60})],
    )
    _trigger(client, target)
    poll_once()
    watcher = _publish(
        client,
        "b2-watch-cancel",
        [
            _node(
                "watch",
                "external_task_sensor",
                {
                    "external_dag_id": target,
                    "match_mode": "aligned_schedule",
                    "tolerance_seconds": 3600,
                    "poke_interval_seconds": 30,
                    "timeout_seconds": 60,
                },
            )
        ],
    )
    run_id = _trigger(client, watcher)
    poll_once()
    assert client.get(f"/runs/{run_id}").json()["status"] == "running"
    cancelled = client.post(f"/runs/{run_id}/cancel", json={})
    assert cancelled.status_code == 200, cancelled.text
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "cancelled"
    assert _attempt(body, "watch")["status"] == "cancelled"


def test_external_task_sensor_can_wait_for_a_node_in_the_same_run(client, node_mode):
    created = client.post("/dags", json={"name": "b2-watch-own-node", "concurrency": 4})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    _node("prepare", "empty", {}),
                    _node(
                        "watch",
                        "external_task_sensor",
                        {
                            "external_dag_id": str(dag_id),
                            "external_node_id": "prepare",
                            "match_mode": "aligned_schedule",
                            "tolerance_seconds": 3600,
                            "poke_interval_seconds": 5,
                            "timeout_seconds": 60,
                        },
                    ),
                ],
                "edges": [{"source": "prepare", "target": "watch"}],
            }
        },
    )
    assert version.status_code == 201, version.text
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    assert _attempt(body, "prepare")["status"] == "success"
    assert _attempt(body, "watch")["status"] == "success"


def test_external_task_sensor_execution_entrances_enforce_target_read(client, node_mode):
    target = _publish(
        client,
        "b2-admission-secret-name",
        [_node("work", "bash", {"command": "true"})],
    )
    target_run = _trigger(client, target)
    assert _wait_for_status(client, target_run, {"success", "failed"})["status"] == "success"

    create_local_user(client, "sensor-admission")
    folder = create_folder(client, "Admission folder")
    grant_folder_acl(client, folder, "sensor-admission", "Editor")
    headers = login(client, "sensor-admission")
    created = client.post(
        "/dags",
        headers=headers,
        json={"name": "b2-admission-watch", "folder_id": folder},
    )
    assert created.status_code == 201, created.text
    watcher = int(created.json()["id"])
    definition = {
        "nodes": [
            _node(
                "watch",
                "external_task_sensor",
                {
                    "external_dag_id": str(target),
                    "match_mode": "aligned_schedule",
                    "tolerance_seconds": 3600,
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 60,
                },
            )
        ],
        "edges": [],
    }
    # The admin publishes the watcher so the trigger path has a real version.
    published = client.post(
        f"/dags/{watcher}/versions",
        json={"definition": definition},
    )
    assert published.status_code == 201, published.text
    version_id = int(published.json()["id"])

    def denied(response) -> None:
        assert response.status_code in (403, 422), response.text
        assert "b2-admission-secret-name" not in response.text
        assert "external_run_id" not in response.text
        assert "external_status" not in response.text

    denied(
        client.post(
            f"/dags/{watcher}/debug",
            headers=headers,
            json={"definition": definition},
        )
    )
    denied(
        client.post(
            f"/dags/{watcher}/debug",
            headers=headers,
            json={},
        )
    )
    denied(
        client.post(
            f"/dags/{watcher}/dry-run",
            headers=headers,
            json={
                "definition": {
                    "nodes": [
                        _node(
                            "watch",
                            "external_task_sensor",
                            {
                                "external_dag_id": str(target),
                                "match_mode": "exact_run_id",
                                "external_run_id": str(target_run),
                                "poke_interval_seconds": 5,
                                "timeout_seconds": 60,
                            },
                        )
                    ],
                    "edges": [],
                }
            },
        )
    )
    denied(
        client.post(
            f"/dags/{watcher}/try-run",
            headers=headers,
            json={"node_id": "watch", "definition": definition},
        )
    )
    denied(
        client.post(
            f"/dags/{watcher}/try-run",
            headers=headers,
            json={"node_id": "watch", "dag_version_id": version_id},
        )
    )
    denied(
        client.post(
            f"/dags/{watcher}/trigger",
            headers=headers,
            json={},
        )
    )

    grant_task_acl(client, target, "sensor-admission", "Viewer")
    allowed_debug = client.post(
        f"/dags/{watcher}/debug",
        headers=headers,
        json={"definition": definition},
    )
    assert allowed_debug.status_code == 201, allowed_debug.text
    allowed_debug_published = client.post(
        f"/dags/{watcher}/debug",
        headers=headers,
        json={},
    )
    assert allowed_debug_published.status_code == 201, allowed_debug_published.text
    allowed_dry = client.post(
        f"/dags/{watcher}/dry-run",
        headers=headers,
        json={"definition": definition},
    )
    assert allowed_dry.status_code == 201, allowed_dry.text
    allowed_try = client.post(
        f"/dags/{watcher}/try-run",
        headers=headers,
        json={"node_id": "watch", "dag_version_id": version_id},
    )
    assert allowed_try.status_code == 201, allowed_try.text
    allowed_trigger = client.post(
        f"/dags/{watcher}/trigger",
        headers=headers,
        json={},
    )
    assert allowed_trigger.status_code == 201, allowed_trigger.text


def test_external_task_sensor_runtime_rechecks_revoked_acl(client, node_mode):
    target = _publish(
        client,
        "b2-runtime-target",
        [_node("work", "bash", {"command": "true"})],
    )
    target_run = _trigger(client, target)
    assert _wait_for_status(client, target_run, {"success", "failed"})["status"] == "success"

    create_local_user(client, "sensor-runtime")
    folder = create_folder(client, "Runtime folder")
    grant_folder_acl(client, folder, "sensor-runtime", "Editor")
    headers = login(client, "sensor-runtime")
    created = client.post(
        "/dags",
        headers=headers,
        json={"name": "b2-runtime-watch", "folder_id": folder},
    )
    assert created.status_code == 201, created.text
    watcher = int(created.json()["id"])
    definition = {
        "nodes": [
            _node(
                "watch",
                "external_task_sensor",
                {
                    "external_dag_id": target,
                    "match_mode": "aligned_schedule",
                    "tolerance_seconds": 3600,
                    "poke_interval_seconds": 30,
                    "timeout_seconds": 60,
                },
            )
        ],
        "edges": [],
    }
    assert client.post(
        f"/dags/{watcher}/versions", json={"definition": definition}
    ).status_code == 201
    grant_task_acl(client, target, "sensor-runtime", "Viewer")
    queued = client.post(f"/dags/{watcher}/trigger", headers=headers, json={})
    assert queued.status_code == 201, queued.text
    run_id = int(queued.json()["id"])
    # Revoke the target after admission but before the worker reads it.
    client.put(f"/dags/{target}/acls", json={"entries": []})
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    watch = _attempt(body, "watch")
    assert watch["status"] == "failed"
    messages = _messages(client, run_id, watch["id"])
    assert any("not readable by this run's actor" in line for line in messages)
    joined = " ".join(messages)
    assert "external_run_id" not in joined
    assert "external_status" not in joined
    assert _xcom(client, run_id) == {}


def test_external_task_sensor_scheduled_run_keeps_publish_authorization(client, node_mode):
    from uuid import uuid4

    from app.database import immediate_transaction
    from app.services.lifecycle import utcnow
    from app.services.trigger import trigger_locked_run

    target = _publish(
        client,
        "b2-scheduled-target",
        [_node("work", "bash", {"command": "true"})],
    )
    target_run = _trigger(client, target)
    assert _wait_for_status(client, target_run, {"success", "failed"})["status"] == "success"
    watcher = _publish(
        client,
        "b2-scheduled-watch",
        [
            _node(
                "watch",
                "external_task_sensor",
                {
                    "external_dag_id": target,
                    "match_mode": "aligned_schedule",
                    "tolerance_seconds": 3600,
                    "poke_interval_seconds": 30,
                    "timeout_seconds": 60,
                },
                pass_output_to_downstream=True,
            )
        ],
    )
    with immediate_transaction() as tx:
        payload = trigger_locked_run(
            tx.session,
            watcher,
            "scheduler",
            scheduled=True,
            schedule_fire_key=f"test-{uuid4().hex}",
            scheduled_for=utcnow(),
        )
        tx.commit()
    run_id = int(payload["id"])
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    assert _xcom(client, run_id)["external_run_id"] == str(target_run)


def test_blocking_timeouts_are_not_retryable(tmp_path):
    from types import SimpleNamespace

    from app.services.operators.external_task_sensor import (
        Spec as ExternalSpec,
        _timeout as external_timeout,
    )
    from app.services.operators.sql_sensor import Spec as SqlSpec
    from app.services.operators.sql_sensor import _timeout as sql_timeout

    ctx = SimpleNamespace(log_path=tmp_path / "timeout.log")
    sql_spec = SqlSpec(
        data_source="db",
        sql="SELECT 1",
        shown_sql="SELECT 1",
        poke_interval_seconds=5,
        soft_fail=False,
        fail_on_empty=False,
        success_condition="truthy",
    )
    hard = sql_timeout(ctx, sql_spec)
    assert hard.status == "failed"
    assert hard.retryable is False
    soft_spec = SqlSpec(
        data_source="db",
        sql="SELECT 1",
        shown_sql="SELECT 1",
        poke_interval_seconds=5,
        soft_fail=True,
        fail_on_empty=False,
        success_condition="truthy",
    )
    soft = sql_timeout(ctx, soft_spec)
    assert soft.status == "cancelled"
    assert soft.retryable is False

    external_spec = ExternalSpec(
        external_dag_id=1,
        external_node_id=None,
        match_mode="aligned_schedule",
        offset_seconds=0,
        tolerance_seconds=300,
        window_seconds=86400,
        external_run_id=None,
        allowed_states=("success",),
        failed_states=("failed", "cancelled"),
        poke_interval_seconds=5,
        soft_fail=False,
    )
    hard_external = external_timeout(ctx, external_spec)
    assert hard_external.status == "failed"
    assert hard_external.retryable is False


def test_external_task_sensor_requires_read_access_to_target(client):
    target = _publish(
        client,
        "b2-secure-target",
        [_node("work", "bash", {"command": "true"})],
    )
    create_local_user(client, "sensor-editor")
    folder = create_folder(client, "Sensor folder")
    grant_folder_acl(client, folder, "sensor-editor", "Editor")
    headers = login(client, "sensor-editor")
    created = client.post(
        "/dags",
        headers=headers,
        json={"name": "b2-secure-watch", "folder_id": folder},
    )
    assert created.status_code == 201, created.text
    watcher = int(created.json()["id"])
    definition = {
        "nodes": [
            _node(
                "watch",
                "external_task_sensor",
                {
                    "external_dag_id": target,
                    "match_mode": "aligned_schedule",
                    "poke_interval_seconds": 30,
                },
            )
        ],
        "edges": [],
    }
    draft = client.put(
        f"/dags/{watcher}/draft", headers=headers, json={"definition": definition}
    )
    assert draft.status_code == 422, draft.text
    assert "task.view" in draft.text
    assert "b2-secure-target" not in draft.text
    denied = client.post(
        f"/dags/{watcher}/versions", headers=headers, json={"definition": definition}
    )
    assert denied.status_code == 422, denied.text
    assert "b2-secure-target" not in denied.text

    grant_task_acl(client, target, "sensor-editor", "Viewer")
    allowed = client.post(
        f"/dags/{watcher}/versions", headers=headers, json={"definition": definition}
    )
    assert allowed.status_code == 201, allowed.text


def test_external_task_sensor_parse_rejects_bad_values():
    base = {"external_dag_id": 1}
    for bad in (math.nan, math.inf, 4, MAX_POKE_INTERVAL_SECONDS + 1, True):
        with pytest.raises(ExternalSensorRejected):
            parse_external_spec({**base, "poke_interval_seconds": bad})
    with pytest.raises(ExternalSensorRejected):
        parse_external_spec({**base, "match_mode": "nearest"})
    with pytest.raises(ExternalSensorRejected):
        parse_external_spec(
            {**base, "match_mode": "latest_within_window", "window_seconds": 10}
        )
    with pytest.raises(ExternalSensorRejected):
        parse_external_spec(
            {**base, "match_mode": "exact_run_id", "external_run_id": "abc"}
        )
    with pytest.raises(ExternalSensorRejected):
        parse_external_spec({**base, "allowed_states": ["bogus"]})
    with pytest.raises(ExternalSensorRejected):
        parse_external_spec({**base, "allowed_states": []})


def test_legacy_blocking_poll_single_worker_deadlock_guard(client, tmp_path, monkeypatch):
    from types import SimpleNamespace

    from app.models.worker_heartbeat import WorkerHeartbeat
    from app.services.heartbeat import current_worker_id, record_worker_heartbeat
    from app.services.operators.external_task_sensor import (
        _SINGLE_WORKER_DEADLOCK_MESSAGE,
        _blocking_poll,
    )

    monkeypatch.setenv("NODE_LEVEL_CONCURRENCY", "0")
    monkeypatch.setenv("WORKER_STALE_TIMEOUT_SECONDS", "60")
    get_settings.cache_clear()

    class _CancelSpy:
        def __init__(self, *, cancel_on_wait: bool = False) -> None:
            self.cancelled = False
            self.wait_calls: list[float] = []
            self._cancel_on_wait = cancel_on_wait

        def wait(self, seconds: float) -> bool:
            self.wait_calls.append(seconds)
            return self._cancel_on_wait

    def _ctx(dag_id: int, run_id: int, target_id: int, cancel: _CancelSpy, log_name: str):
        return SimpleNamespace(
            config={
                "external_dag_id": target_id,
                "match_mode": "aligned_schedule",
                "tolerance_seconds": 3600,
                "poke_interval_seconds": 30,
            },
            log_path=tmp_path / log_name,
            cancel=cancel,
            first_started_at=datetime.now(timezone.utc),
            timeout_seconds=120,
            run_id=run_id,
            dag_id=dag_id,
            run_scheduled_for=datetime.now(timezone.utc),
            run_created_at=datetime.now(timezone.utc),
            run_triggered_by="local-admin",
            run_scheduled=False,
        )

    def _spec(target_id: int):
        return parse_external_spec(
            {
                "external_dag_id": target_id,
                "match_mode": "aligned_schedule",
                "tolerance_seconds": 3600,
                "poke_interval_seconds": 30,
            }
        )

    # Target with an unfinished run
    pending_target = _publish(
        client,
        "b2-legacy-pending-target",
        [_node("wait", "timedelta", {"seconds": 60})],
    )
    _trigger(client, pending_target)
    watcher = _publish(client, "b2-legacy-watcher", [_node("work", "empty", {})])
    watcher_run = _trigger(client, watcher)

    # (a) Single live worker + unfinished target -> immediate fail-fast without sleeping
    record_worker_heartbeat(current_worker_id())
    cancel_a = _CancelSpy()
    outcome_a = _blocking_poll(
        _ctx(watcher, watcher_run, pending_target, cancel_a, "case-a.log"),
        _spec(pending_target),
    )
    assert outcome_a.status == "failed"
    assert outcome_a.retryable is False
    assert outcome_a.message == _SINGLE_WORKER_DEADLOCK_MESSAGE
    assert cancel_a.wait_calls == []

    # (b) Single live worker + already-completed target -> succeeds on first poke
    done_target = _publish(
        client,
        "b2-legacy-done-target",
        [_node("work", "empty", {})],
    )
    done_run = _trigger(client, done_target)
    with get_session_factory()() as session:
        session.execute(update(Run).where(Run.id == done_run).values(status="success"))
        session.commit()
    cancel_b = _CancelSpy()
    outcome_b = _blocking_poll(
        _ctx(watcher, watcher_run, done_target, cancel_b, "case-b.log"),
        _spec(done_target),
    )
    assert outcome_b.status == "success"
    assert cancel_b.wait_calls == []

    # (c) >=2 live workers (one other fresh heartbeat) + unfinished target -> waits normally
    other_id = "other-worker:9999"
    record_worker_heartbeat(other_id)
    cancel_c = _CancelSpy(cancel_on_wait=True)
    outcome_c = _blocking_poll(
        _ctx(watcher, watcher_run, pending_target, cancel_c, "case-c.log"),
        _spec(pending_target),
    )
    assert outcome_c.status == "cancelled"
    assert len(cancel_c.wait_calls) == 1

    # (d) Stale other worker heartbeat -> counts as dead and triggers fail-fast
    with get_session_factory()() as session:
        row = session.get(WorkerHeartbeat, other_id)
        assert row is not None
        row.last_seen_at = datetime.now(timezone.utc) - timedelta(seconds=120)
        session.commit()
    cancel_d = _CancelSpy()
    outcome_d = _blocking_poll(
        _ctx(watcher, watcher_run, pending_target, cancel_d, "case-d.log"),
        _spec(pending_target),
    )
    assert outcome_d.status == "failed"
    assert outcome_d.retryable is False
    assert outcome_d.message == _SINGLE_WORKER_DEADLOCK_MESSAGE
    assert cancel_d.wait_calls == []
    get_settings.cache_clear()
