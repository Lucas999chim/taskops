"""Backlog P2 fixes: syntax-error masking, timeout grace, draft timeout.

* A snippet that cannot compile never starts an interpreter, so the attempt
  log carries the fixed ``SyntaxError: <msg> (line N)`` line and none of the
  source text (``python`` and ``python_sensor``).
* A node-mode timeout sends SIGKILL at most one second after SIGTERM even if
  the configured grace is larger, so the worker slot is not held for the old
  five seconds.
* The frontend draft timeout rules live in vitest (``dagDefinition.test.ts``);
  the backend still refuses a string at admission.
"""

from __future__ import annotations

import threading
import time

import pytest

from app.config import get_settings
from app.services.operators import python as python_module
from app.services.operators.python_sensor import (
    PythonSensorRejected,
    parse_spec as parse_python_sensor_spec,
)
from app.services.logs import log_message
from app.worker import poll_once


class _Cancel:
    cancelled = False

    def wait(self, _timeout: float) -> bool:
        return False

    def bind_process_group(self, _pid: int) -> None:
        return None

    def bind_sql(self, _connection: object) -> None:
        return None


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


def _publish(client, name: str, nodes: list[dict]) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": {"nodes": nodes, "edges": []}},
    )
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int) -> int:
    response = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def _node(node_id: str, operator: str, config: dict) -> dict:
    return {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": config,
    }


def _attempt(body: dict, node_id: str) -> dict:
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _messages(client, run_id: int, attempt_id: int) -> list[str]:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    return [log_message(line) for line in response.json()["content"].splitlines()]


def _wait_until(predicate, timeout: float = 30.0) -> bool:
    # Spawning a node runner starts a fresh Python interpreter that imports the
    # app before its operator runs; loaded CI runners can need far longer than
    # an idle machine.
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return False


def test_run_python_syntax_error_never_logs_the_snippet(tmp_path):
    source = "DO_NOT_LEAK_ABC = (\n"
    log_path = tmp_path / "syntax.log"
    outcome = python_module.run_python(
        source=source,
        log_path=log_path,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=5,
        cwd=str(tmp_path),
    )
    text = log_path.read_text(encoding="utf-8")
    assert outcome.status == "failed"
    assert outcome.retryable is False
    assert "SyntaxError" in text
    assert "(line 1)" in text
    assert "DO_NOT_LEAK_ABC" not in text


def test_syntax_check_keeps_placeholder_masking():
    # A recognized template compiles after masking, so the pre-check must not
    # report a false syntax error.
    assert python_module.check_python_syntax("print({{ input.file }})") is None
    assert python_module.check_python_syntax("for {{ foo }} in items:\n    pass\n") is not None


def test_python_sensor_parse_refuses_syntax_error_without_source():
    with pytest.raises(PythonSensorRejected) as caught:
        parse_python_sensor_spec({"code": "DO_NOT_LEAK_ABC = (\n"})
    reason = str(caught.value)
    assert "SyntaxError" in reason
    assert "(line 1)" in reason
    assert "DO_NOT_LEAK_ABC" not in reason


def test_python_sensor_syntax_error_fails_the_attempt_without_payload(
    client, node_mode
):
    dag_id = _publish(
        client,
        "backlog-python-sensor-syntax",
        [
            _node(
                "bad",
                "python_sensor",
                {"code": "DO_NOT_LEAK_ABC = (\n", "poke_interval_seconds": 30},
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed", body
    attempt = _attempt(body, "bad")
    assert attempt["status"] == "failed"
    lines = _messages(client, run_id, attempt["id"])
    text = "\n".join(lines)
    assert "SyntaxError" in text
    assert "(line 1)" in text
    assert "DO_NOT_LEAK_ABC" not in text


def test_python_syntax_error_then_worker_runs_a_normal_run(client, node_mode):
    bad_dag = _publish(
        client,
        "backlog-python-syntax",
        [_node("bad", "python", {"code": "DO_NOT_LEAK_ABC = (\n"})],
    )
    bad_run = _trigger(client, bad_dag)
    poll_once()
    failed = client.get(f"/runs/{bad_run}").json()
    assert failed["status"] == "failed", failed
    attempt = _attempt(failed, "bad")
    lines = _messages(client, bad_run, attempt["id"])
    text = "\n".join(lines)
    assert "SyntaxError" in text
    assert "(line 1)" in text
    assert "DO_NOT_LEAK_ABC" not in text

    good_dag = _publish(
        client,
        "backlog-python-good",
        [_node("good", "python", {"code": "print('ok')\n"})],
    )
    good_run = _trigger(client, good_dag)
    poll_once()
    good = client.get(f"/runs/{good_run}").json()
    assert good["status"] == "success", good


def test_node_timeout_kill_grace_is_capped_at_one_second(
    client, node_mode, monkeypatch, tmp_path
):
    # Simulate the old default (five seconds): the timeout path must clamp it.
    monkeypatch.setenv("TIMEOUT_KILL_GRACE_SECONDS", "5")
    get_settings.cache_clear()
    marker = tmp_path / "timeout.pid"
    dag_id = _publish(
        client,
        "backlog-timeout-grace",
        [
            _node(
                "slow",
                "bash",
                {
                    # Ignore SIGTERM so the node only ends at SIGKILL: without
                    # the clamp it would wait the full 5 s grace, while the
                    # clamped path kills it after 1 s. The trailing command
                    # keeps bash as the parent so its sleep child outlives the
                    # runner's parent-death SIGKILL and still ignores SIGTERM.
                    # The marker is written after the trap is installed, and
                    # the deadline leaves room for the node runner's Python
                    # startup under parallel CI load; 1 s could expire before
                    # bash reached the trap.
                    "command": f"trap '' TERM; echo $$ > {marker}; sleep 30; echo done",
                    "timeout_seconds": 5,
                },
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    started = time.monotonic()
    thread = threading.Thread(target=poll_once, daemon=True)
    thread.start()
    marker_seen = _wait_until(
        lambda: marker.exists() and marker.read_text(encoding="utf-8").strip().isdigit()
    )
    thread.join(timeout=20)
    elapsed = time.monotonic() - started
    assert not thread.is_alive(), "poll_once did not return after the node timeout"
    assert marker_seen, "bash did not install the SIGTERM trap before the deadline"

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed", body
    assert len([row for row in body["attempts"] if row["node_id"] == "slow"]) == 1
    attempt = _attempt(body, "slow")
    assert attempt["status"] == "failed"
    assert attempt["failure_cause"] == "timeout"
    # deadline 5 s + clamped 1 s grace + scheduling margin under parallel runs
    # (old behaviour: ~10 s). The lower bound proves SIGTERM was ignored, and
    # the upper bound still separates the clamped path from the old grace.
    assert elapsed >= 5.7, f"node exited before the clamp window: {elapsed:.2f}s"
    assert elapsed <= 8.5, f"timeout path took {elapsed:.2f}s"

    good_dag = _publish(
        client,
        "backlog-timeout-worker-alive",
        [_node("ok", "bash", {"command": "true"})],
    )
    good_run = _trigger(client, good_dag)
    poll_once()
    assert client.get(f"/runs/{good_run}").json()["status"] == "success"


def test_cancel_kill_grace_is_not_capped(tmp_path, monkeypatch):
    # The cancellation path keeps its own setting; only the timeout call site
    # clamps. Pin the setting default here so a later edit cannot change it
    # silently.
    from app.config import Settings

    monkeypatch.delenv("CANCEL_KILL_GRACE_SECONDS", raising=False)
    monkeypatch.delenv("TIMEOUT_KILL_GRACE_SECONDS", raising=False)
    settings = Settings()
    assert settings.cancel_kill_grace_seconds == 2
    assert settings.timeout_kill_grace_seconds == 1
