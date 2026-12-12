"""Backlog P2: compile pressure is a fixed failure, not an internal error.

* ``check_python_syntax`` catches the MemoryError/RecursionError CPython raises
  for very deep or very long expressions and returns the fixed "too complex"
  hint instead of propagating it.
* ``run_python`` refuses such a snippet before starting an interpreter, so the
  attempt fails once with a fixed English line and no traceback or source.
* ``/python-syntax`` answers the same input as normal JSON, never a 500.
* A source over the admission ceiling is refused the same way.
"""

from __future__ import annotations

import pytest

from app.services.logs import log_message
from app.services.operators import python as python_module
from app.services.operators.python_sensor import (
    PythonSensorRejected,
    parse_spec as parse_python_sensor_spec,
)
from app.worker import poll_once

TOO_COMPLEX_SOURCE = "not " * 20_000 + "True"
TOO_COMPLEX_LINE = f"{python_module.TOO_COMPLEX_MESSAGE} (line 1)"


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
    from app.config import get_settings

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


def test_check_python_syntax_reports_too_complex_instead_of_raising():
    found = python_module.check_python_syntax(TOO_COMPLEX_SOURCE)
    assert found is not None
    assert found.message == python_module.TOO_COMPLEX_MESSAGE
    assert found.line == 1


def test_check_python_syntax_reports_size_limit():
    source = "x = 1\n" * (python_module.MAX_PYTHON_SOURCE_BYTES // 6 + 2)
    found = python_module.check_python_syntax(source)
    assert found is not None
    assert found.message == (
        f"SyntaxError: source exceeds {python_module.MAX_PYTHON_SOURCE_BYTES} bytes"
    )


def test_syntax_route_answers_too_complex_with_json(client):
    response = client.post("/python-syntax", json={"source": TOO_COMPLEX_SOURCE})
    assert response.status_code == 200, response.text
    hint = response.json()["hint"]
    assert hint["line"] == 1
    assert hint["message"] == python_module.TOO_COMPLEX_MESSAGE


def test_syntax_route_answers_oversized_source_with_json(client):
    source = "x = 1\n" * (python_module.MAX_PYTHON_SOURCE_BYTES // 6 + 2)
    response = client.post("/python-syntax", json={"source": source})
    assert response.status_code == 200, response.text
    assert "exceeds" in response.json()["hint"]["message"]


def test_run_python_too_complex_never_starts_an_interpreter(tmp_path, monkeypatch):
    started: list[object] = []
    monkeypatch.setattr(
        python_module.subprocess, "Popen", lambda *args, **kwargs: started.append(args)
    )
    log_path = tmp_path / "too-complex.log"
    outcome = python_module.run_python(
        source=TOO_COMPLEX_SOURCE,
        log_path=log_path,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=5,
        cwd=str(tmp_path),
    )
    text = log_path.read_text(encoding="utf-8")
    assert started == []
    assert outcome.status == "failed"
    assert outcome.retryable is False
    assert outcome.message == TOO_COMPLEX_LINE
    assert TOO_COMPLEX_LINE in text
    assert "Traceback" not in text
    assert "not not" not in text


def test_python_sensor_parse_refuses_too_complex_without_source():
    with pytest.raises(PythonSensorRejected) as caught:
        parse_python_sensor_spec({"code": TOO_COMPLEX_SOURCE})
    assert str(caught.value) == TOO_COMPLEX_LINE


def test_python_too_complex_fails_once_then_worker_runs_a_normal_run(
    client, node_mode
):
    bad_dag = _publish(
        client,
        "backlog-python-too-complex",
        [_node("bad", "python", {"code": TOO_COMPLEX_SOURCE})],
    )
    bad_run = _trigger(client, bad_dag)
    poll_once()
    failed = client.get(f"/runs/{bad_run}").json()
    assert failed["status"] == "failed", failed
    attempts = [row for row in failed["attempts"] if row["node_id"] == "bad"]
    assert len(attempts) == 1
    attempt = attempts[0]
    assert attempt["status"] == "failed"
    lines = _messages(client, bad_run, attempt["id"])
    text = "\n".join(lines)
    assert TOO_COMPLEX_LINE in text
    assert "Traceback" not in text
    assert "not not" not in text

    good_dag = _publish(
        client,
        "backlog-python-after-too-complex",
        [_node("good", "python", {"code": "print('ok')\n"})],
    )
    good_run = _trigger(client, good_dag)
    poll_once()
    assert client.get(f"/runs/{good_run}").json()["status"] == "success"


def test_python_sensor_too_complex_fails_once_then_worker_runs_a_normal_run(
    client, node_mode
):
    bad_dag = _publish(
        client,
        "backlog-python-sensor-too-complex",
        [
            _node(
                "bad",
                "python_sensor",
                {"code": TOO_COMPLEX_SOURCE, "poke_interval_seconds": 30},
            )
        ],
    )
    bad_run = _trigger(client, bad_dag)
    poll_once()
    failed = client.get(f"/runs/{bad_run}").json()
    assert failed["status"] == "failed", failed
    attempts = [row for row in failed["attempts"] if row["node_id"] == "bad"]
    assert len(attempts) == 1
    attempt = attempts[0]
    assert attempt["status"] == "failed"
    lines = _messages(client, bad_run, attempt["id"])
    text = "\n".join(lines)
    assert TOO_COMPLEX_LINE in text
    assert "Traceback" not in text
    assert "not not" not in text

    good_dag = _publish(
        client,
        "backlog-python-sensor-after-too-complex",
        [
            _node(
                "good",
                "python_sensor",
                {"code": "True", "poke_interval_seconds": 30},
            )
        ],
    )
    good_run = _trigger(client, good_dag)
    poll_once()
    assert client.get(f"/runs/{good_run}").json()["status"] == "success"
