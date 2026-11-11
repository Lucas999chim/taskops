"""Per-process limits on bash, python, and the local ssh client."""

from __future__ import annotations

import resource
import threading
import time

import pytest

from app.config import get_settings
from app.services.logs import log_message
from app.worker import poll_once

_LIMITS = (resource.RLIMIT_AS, resource.RLIMIT_CPU, resource.RLIMIT_FSIZE, resource.RLIMIT_NOFILE)


def _trigger(client, name: str, node: dict) -> int:
    created = client.post("/dags", json={"name": name})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": {"nodes": [node], "edges": []}},
    )
    assert version.status_code == 201, version.text
    triggered = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert triggered.status_code == 201, triggered.text
    return triggered.json()["id"]


def _result(client, run_id: int, node_id: str) -> tuple[dict, str]:
    body = client.get(f"/runs/{run_id}").json()
    attempt = next(row for row in body["attempts"] if row["node_id"] == node_id)
    log = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log").json()["content"]
    return attempt, log


def _run_one(client, name: str, node: dict) -> tuple[dict, str]:
    run_id = _trigger(client, name, node)
    assert poll_once() == run_id
    return _result(client, run_id, node["id"])


def _node(operator: str, body: str, **config: object) -> dict:
    key = "code" if operator == "python" else "command"
    return {
        "id": "only",
        "display_name": "only",
        "operator": operator,
        "config": {key: body, **config},
    }


def _limit(monkeypatch, name: str, value: str) -> None:
    monkeypatch.setenv(name, value)
    get_settings.cache_clear()


def test_a_node_timeout_above_the_clamp_runs_with_the_clamp(client, monkeypatch):
    _limit(monkeypatch, "OPERATOR_TIMEOUT_MAX_SECONDS", "1.5")
    began = time.monotonic()
    attempt, log = _run_one(
        client,
        "clamped",
        _node("bash", "sleep 30", timeout_seconds=600),
    )
    assert attempt["status"] == "failed"
    assert "bash failed: timeout; process group killed" in log
    assert time.monotonic() - began < 15


@pytest.mark.parametrize(
    ("operator", "body"),
    [("python", "while True:\n    pass\n"), ("bash", "while :; do :; done")],
)
def test_a_busy_loop_is_a_timeout_even_though_cpu_time_equals_it(client, operator, body):
    attempt, log = _run_one(client, f"spin-{operator}", _node(operator, body, timeout_seconds=1))
    assert attempt["status"] == "failed"
    assert f"{operator} failed: timeout; process group killed" in log
    assert "resource limit exceeded" not in log


@pytest.mark.parametrize(
    ("operator", "body", "code"),
    [
        ("python", "import sys; sys.exit(1)", 1),
        ("python", "import sys; sys.exit(153)", 153),
        ("bash", "exit 153", 153),
    ],
)
def test_an_ordinary_exit_code_is_not_a_limit(client, operator, body, code):
    attempt, log = _run_one(client, f"exit-{operator}-{code}", _node(operator, body))
    assert attempt["status"] == "failed"
    assert f"{operator} exited with code {code}" in log
    assert "resource limit exceeded" not in log


@pytest.mark.parametrize(
    ("setting", "value", "operator", "body"),
    [
        (
            "OPERATOR_RLIMIT_FSIZE_BYTES",
            "1048576",
            "python",
            "open({out!r}, 'wb').write(b'x' * 2097152)",
        ),
        (
            "OPERATOR_RLIMIT_FSIZE_BYTES",
            "1048576",
            "bash",
            "exec head -c 2097152 /dev/zero > {out}",
        ),
        (
            "OPERATOR_RLIMIT_AS_BYTES",
            "268435456",
            "python",
            "hoard = bytearray(1073741824)",
        ),
        (
            "OPERATOR_RLIMIT_NOFILE",
            "32",
            "python",
            "files = [open({out!r}, 'w') for _ in range(64)]",
        ),
    ],
)
def test_a_child_over_an_rlimit_fails_and_the_worker_keeps_its_limits(
    client, monkeypatch, tmp_path, setting, value, operator, body
):
    before = [resource.getrlimit(kind) for kind in _LIMITS]
    _limit(monkeypatch, setting, value)
    out = str(tmp_path / "out.bin")
    attempt, log = _run_one(
        client,
        f"limit-{operator}-{setting.lower()}",
        _node(operator, body.format(out=out), timeout_seconds=30),
    )
    assert attempt["status"] == "failed"
    assert f"{operator} failed: resource limit exceeded" in log
    assert "timeout; process group killed" not in log
    assert [resource.getrlimit(kind) for kind in _LIMITS] == before


def test_cancel_of_a_python_sleep_stays_cancelled(client):
    run_id = _trigger(
        client,
        "cancel-python",
        _node("python", "import time; time.sleep(30)", timeout_seconds=30),
    )
    worker = threading.Thread(target=poll_once)
    worker.start()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        body = client.get(f"/runs/{run_id}").json()
        if any(row["node_id"] == "only" and row["status"] == "running" for row in body["attempts"]):
            break
        time.sleep(0.05)
    else:
        worker.join(timeout=1)
        raise AssertionError("python attempt did not start")
    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    worker.join(timeout=10)
    assert worker.is_alive() is False
    attempt, log = _result(client, run_id, "only")
    assert attempt["status"] == "cancelled"
    assert "cancelled python" in log
    assert "timeout; process group killed" not in log
    assert "resource limit exceeded" not in log


def test_python_sees_only_the_allowlisted_environment(client, tmp_path):
    key = get_settings().credential_key
    assert key
    module_dir = tmp_path / "modules"
    module_dir.mkdir()
    (module_dir / "planted_module.py").write_text("print('planted')\n", encoding="utf-8")
    attempt, log = _run_one(
        client,
        "env-python",
        _node(
            "python",
            "import os\nprint(sorted(os.environ.items()))\nimport planted_module\n",
            env={"PYTHONPATH": str(module_dir)},
        ),
    )
    assert attempt["status"] == "failed"
    assert "PYTHONPATH" in log
    assert "CREDENTIAL_KEY" not in log
    assert key not in log
    assert "ModuleNotFoundError: No module named 'planted_module'" in log
    assert "planted" not in [log_message(line) for line in log.splitlines()]
