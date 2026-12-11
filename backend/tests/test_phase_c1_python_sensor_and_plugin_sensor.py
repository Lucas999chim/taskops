"""Phase C1: the Python sensor and custom sensor plugins."""

from __future__ import annotations

import math
import time
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import update

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.dag_version import OPERATORS
from app.models.runtime_counter import RUNTIME_COUNTER_ID, RuntimeCounter
from app.services.operators.python_sensor import (
    PythonSensorRejected,
    parse_spec as parse_python_spec,
)
from app.services.operators.registry import registry
from app.worker import poll_once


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


@pytest.fixture()
def plugins(tmp_path, monkeypatch):
    directory = tmp_path / "plugins"
    directory.mkdir()
    monkeypatch.setenv("TASKOPS_PLUGINS_DIR", str(directory))
    get_settings.cache_clear()
    registry.reset()
    try:
        yield directory
    finally:
        registry.reset()
        monkeypatch.delenv("TASKOPS_PLUGINS_DIR", raising=False)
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


def _trigger(client, dag_id: int) -> int:
    response = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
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
    from app.services.logs import log_message

    return [log_message(line) for line in response.json()["content"].splitlines()]


def _xcom(client, run_id: int) -> dict:
    response = client.get(f"/runs/{run_id}/xcom")
    assert response.status_code == 200, response.text
    for row in response.json()["attempts"]:
        if row["xcom"]["status"] == "ok" and row["xcom"]["values"]:
            return row["xcom"]["values"]
    return {}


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


def _counter():
    with get_session_factory()() as session:
        return session.get(RuntimeCounter, RUNTIME_COUNTER_ID)


def _write(directory, name: str, source: str):
    path = directory / name
    path.write_text(source, encoding="utf-8")
    return path


FILE_SENSOR = """
MANIFEST = {
    "id": "wait_file",
    "label": "Wait File",
    "category": "Custom",
    "description": "Waits until a file exists.",
    "kind": "sensor",
    "params": [
        {"name": "path", "label": "Path", "type": "string", "required": True},
    ],
}


def poke(context):
    import os
    ready = os.path.exists(context.params["path"])
    if ready:
        context.push_xcom(observed=context.params["path"])
    return ready
"""


BOOM_SENSOR = """
MANIFEST = {"id": "boom_sensor", "label": "Boom Sensor", "kind": "sensor"}


def poke(context):
    raise RuntimeError("sensor exploded")
"""


SLOW_SENSOR = """
MANIFEST = {"id": "slow_sensor", "label": "Slow Sensor", "kind": "sensor"}


def poke(context):
    import time
    time.sleep(5)
    return False
"""


NO_POKE_SENSOR = """
MANIFEST = {"id": "no_poke", "label": "No Poke", "kind": "sensor"}


def run(params, ctx):
    return True
"""


def test_python_sensor_parks_then_succeeds_with_xcom(client, node_mode, tmp_path):
    marker = tmp_path / "ready.flag"
    dag_id = _publish(
        client,
        "c1-python-sensor",
        [
            _node(
                "watch",
                "python_sensor",
                {
                    "code": f"import os\nos.path.exists({str(marker)!r})",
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
    assert watch["reschedule_summary"] == "condition not met yet"
    counter = _counter()
    assert counter is None or counter.running_nodes == 0

    marker.write_text("yes", encoding="utf-8")
    _wake_attempt(watch["id"])
    body = _wait_for_status(client, run_id, {"success", "failed"})
    assert body["status"] == "success", body
    watch = _attempt(body, "watch")
    assert watch["status"] == "success"
    messages = _messages(client, run_id, watch["id"])
    assert messages.count("started python_sensor") == 1
    assert any("python_sensor exited with code 0: condition met" in line for line in messages)
    assert any("next check at" in line for line in messages)
    assert all("os.path.exists" not in line for line in messages)
    values = _xcom(client, run_id)
    assert values["ready"] is True
    assert values["result_type"] == "bool"
    assert values["result"] is True


def test_python_sensor_exception_fails_without_logging_the_snippet(client, node_mode):
    dag_id = _publish(
        client,
        "c1-python-sensor-boom",
        [
            _node(
                "watch",
                "python_sensor",
                {
                    "code": 'raise RuntimeError("secret-code-token")',
                    "poke_interval_seconds": 5,
                },
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    watch = _attempt(body, "watch")
    assert watch["status"] == "failed"
    messages = _messages(client, run_id, watch["id"])
    assert any("python_sensor failed: snippet raised an exception" in line for line in messages)
    log = client.get(f"/runs/{run_id}/attempts/{watch['id']}/log").json()["content"]
    assert "raise RuntimeError" not in log


def test_python_sensor_soft_fail_timeout_is_cancelled(client, node_mode):
    dag_id = _publish(
        client,
        "c1-python-sensor-timeout",
        [
            _node(
                "watch",
                "python_sensor",
                {
                    "code": "def poke(context):\n    import time\n    time.sleep(5)\n    return False",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 1,
                    "soft_fail": True,
                },
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    watch = _attempt(body, "watch")
    assert watch["status"] == "cancelled"
    assert watch["failure_cause"] == "timeout"


def test_python_sensor_debug_preview_pokes_once(client):
    dag_id = _publish(
        client,
        "c1-python-sensor-preview",
        [
            _node(
                "watch",
                "python_sensor",
                {
                    "code": "def poke(context):\n    return False",
                    "poke_interval_seconds": 5,
                },
            )
        ],
    )
    started = time.monotonic()
    debug = client.post(f"/dags/{dag_id}/debug", json={})
    assert debug.status_code == 201, debug.text
    assert time.monotonic() - started < 3
    body = debug.json()
    assert body["status"] == "success", body
    run_id = body["id"]
    watch = _attempt(body, "watch")
    assert watch["status"] == "success"
    messages = _messages(client, run_id, watch["id"])
    assert any("preview: reschedule requested" in line for line in messages)


def test_python_sensor_parse_rejects_bad_controls():
    for config in [
        {},
        {"code": ""},
        {"code": "True", "poke_interval_seconds": 4},
        {"code": "True", "poke_interval_seconds": 86_401},
        {"code": "True", "poke_interval_seconds": math.nan},
        {"code": "True", "poke_interval_seconds": math.inf},
        {"code": "True", "poke_interval_seconds": True},
        {"code": "True", "soft_fail": "yes"},
    ]:
        with pytest.raises(PythonSensorRejected):
            parse_python_spec(config)


def test_python_sensor_old_snapshot_gets_defaults():
    spec = parse_python_spec({"code": "True"})
    assert spec.poke_interval_seconds == 30
    assert spec.soft_fail is False


def test_python_sensor_cancel_stops_a_parked_wait(client, node_mode):
    dag_id = _publish(
        client,
        "c1-python-sensor-cancel",
        [
            _node(
                "watch",
                "python_sensor",
                {"code": "False", "poke_interval_seconds": 30},
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    poll_once()
    assert client.get(f"/runs/{run_id}").json()["status"] == "running"
    cancelled = client.post(f"/runs/{run_id}/cancel", json={})
    assert cancelled.status_code == 200, cancelled.text
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "cancelled"
    assert _attempt(body, "watch")["status"] == "cancelled"


def test_plugin_sensor_loads_parks_then_succeeds(client, plugins, node_mode, tmp_path):
    _write(plugins, "wait_file.py", FILE_SENSOR)
    marker = tmp_path / "plugin-ready.flag"

    catalog = client.get("/operators/catalog").json()
    plugin = next(row for row in catalog["operators"] if row["id"] == "wait_file")
    assert plugin["kind"] == "sensor"
    assert plugin["builtin"] is False
    assert [param["name"] for param in plugin["params"]] == ["path"]
    assert len(catalog["operators"]) == len(OPERATORS) + 1

    dag_id = _publish(
        client,
        "c1-plugin-sensor",
        [
            _node(
                "watch",
                "wait_file",
                {
                    "path": str(marker),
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
    counter = _counter()
    assert counter is None or counter.running_nodes == 0

    marker.write_text("yes", encoding="utf-8")
    _wake_attempt(watch["id"])
    body = _wait_for_status(client, run_id, {"success", "failed"})
    assert body["status"] == "success", body
    watch = _attempt(body, "watch")
    assert watch["status"] == "success"
    messages = _messages(client, run_id, watch["id"])
    assert messages.count("started wait_file") == 1
    assert any("wait_file exited with code 0: condition met" in line for line in messages)
    values = _xcom(client, run_id)
    assert values["observed"] == str(marker)


def test_plugin_sensor_exception_fails(client, plugins, node_mode):
    _write(plugins, "boom_sensor.py", BOOM_SENSOR)
    dag_id = _publish(
        client,
        "c1-plugin-sensor-boom",
        [
            _node(
                "watch",
                "boom_sensor",
                {"poke_interval_seconds": 5, "timeout_seconds": 30},
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    watch = _attempt(body, "watch")
    assert watch["status"] == "failed"
    messages = _messages(client, run_id, watch["id"])
    assert any("sensor poke raised an exception" in line for line in messages)


def test_plugin_sensor_soft_fail_timeout_is_cancelled(client, plugins, node_mode):
    _write(plugins, "slow_sensor.py", SLOW_SENSOR)
    dag_id = _publish(
        client,
        "c1-plugin-sensor-timeout",
        [
            _node(
                "watch",
                "slow_sensor",
                {
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 1,
                    "soft_fail": True,
                },
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    watch = _attempt(body, "watch")
    assert watch["status"] == "cancelled"
    assert watch["failure_cause"] == "timeout"


def test_plugin_sensor_requires_poke(client, plugins, node_mode):
    _write(plugins, "no_poke.py", NO_POKE_SENSOR)
    dag_id = _publish(
        client,
        "c1-plugin-sensor-no-poke",
        [
            _node(
                "watch",
                "no_poke",
                {"poke_interval_seconds": 5, "timeout_seconds": 30},
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    watch = _attempt(body, "watch")
    assert watch["status"] == "failed"
    messages = _messages(client, run_id, watch["id"])
    assert any("sensor plugin must define poke(context)" in line for line in messages)


def test_plugin_sensor_debug_preview_pokes_once(client, plugins):
    _write(plugins, "wait_file.py", FILE_SENSOR)
    dag_id = _publish(
        client,
        "c1-plugin-sensor-preview",
        [
            _node(
                "watch",
                "wait_file",
                {"path": "/never-there", "poke_interval_seconds": 5},
            )
        ],
    )
    started = time.monotonic()
    debug = client.post(f"/dags/{dag_id}/debug", json={})
    assert debug.status_code == 201, debug.text
    assert time.monotonic() - started < 3
    body = debug.json()
    assert body["status"] == "success", body
    watch = _attempt(body, "watch")
    assert watch["status"] == "success"
    messages = _messages(client, body["id"], watch["id"])
    assert any("preview: reschedule requested" in line for line in messages)


def test_legacy_plugin_without_kind_stays_standard(client, plugins):
    _write(
        plugins,
        "legacy.py",
        'MANIFEST = {"id": "legacy_op", "label": "Legacy"}\n'
        "def run(params, ctx):\n    print('legacy')\n",
    )
    catalog = client.get("/operators/catalog").json()
    plugin = next(row for row in catalog["operators"] if row["id"] == "legacy_op")
    assert plugin["kind"] == "standard"
