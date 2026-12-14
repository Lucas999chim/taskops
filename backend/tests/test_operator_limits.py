from __future__ import annotations

import os
import pwd
import resource
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from app.config import Settings, get_settings
from app.services.logs import log_message
from app.services.operators.process_group import Budget, _nproc_limit, rlimit_preexec
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

_LIMITS = (resource.RLIMIT_AS, resource.RLIMIT_CPU, resource.RLIMIT_FSIZE, resource.RLIMIT_NOFILE)


def _dag(client, name: str, nodes: list[dict]) -> int:
    created = client.post("/dags", json={"name": name})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": {"nodes": nodes, "edges": []}},
    )
    assert version.status_code == 201, version.text
    return dag_id


def _queue(client, dag_id: int) -> int:
    triggered = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert triggered.status_code == 201, triggered.text
    return triggered.json()["id"]


def _trigger(client, name: str, node: dict) -> int:
    return _queue(client, _dag(client, name, [node]))


def _result(client, run_id: int, node_id: str) -> tuple[dict, str]:
    body = client.get(f"/runs/{run_id}").json()
    attempt = next(row for row in body["attempts"] if row["node_id"] == node_id)
    log = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log").json()["content"]
    return attempt, log


def _run_one(client, name: str, node: dict) -> tuple[dict, str]:
    run_id = _trigger(client, name, node)
    assert poll_once() == run_id
    return _result(client, run_id, node["id"])


def _node(operator: str, body: str, *, node_id: str = "only", **config: object) -> dict:
    key = "code" if operator == "python" else "command"
    return {
        "id": node_id,
        "display_name": "only",
        "operator": operator,
        "config": {key: body, **config},
    }


def _messages(log: str) -> list[str]:
    return [log_message(line) for line in log.splitlines()]


def _cwd(log: str) -> Path:
    found = [message[len("cwd=") :] for message in _messages(log) if message.startswith("cwd=")]
    assert len(found) == 1, log
    return Path(found[0])


_PRINT_CWD = {"python": "import os; print('cwd=' + os.getcwd())", "bash": "echo cwd=$(pwd -P)"}


def _limit(monkeypatch, name: str, value: str) -> None:
    monkeypatch.setenv(name, value)
    get_settings.cache_clear()


def test_a_node_timeout_above_the_clamp_runs_with_the_clamp(client, monkeypatch):
    # Admission uses the default ceiling; the runtime setting may clamp lower
    # for snapshots that were already published.
    dag_id = _dag(
        client,
        "clamped",
        [_node("bash", "sleep 30", timeout_seconds=600)],
    )
    _limit(monkeypatch, "OPERATOR_TIMEOUT_MAX_SECONDS", "1.5")
    began = time.monotonic()
    run_id = _queue(client, dag_id)
    assert poll_once() == run_id
    attempt, log = _result(client, run_id, "only")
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


def test_python_can_connect_to_a_local_socket(client):
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.bind(("127.0.0.1", 0))
    server.listen(1)
    port = server.getsockname()[1]
    try:
        attempt, log = _run_one(
            client,
            "socket",
            _node(
                "python",
                "import socket\n"
                f"s = socket.create_connection(('127.0.0.1', {port}), timeout=5)\n"
                "s.sendall(b'ok')\n"
                "s.close()\n",
            ),
        )
        conn, _addr = server.accept()
        try:
            data = conn.recv(8)
        finally:
            conn.close()
    finally:
        server.close()
    assert data == b"ok"
    assert attempt["status"] == "success", log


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
    assert "planted" not in _messages(log)


def test_output_past_the_log_cap_is_dropped_and_the_attempt_still_succeeds(client, monkeypatch):
    cap = 4096
    _limit(monkeypatch, "OPERATOR_LOG_MAX_BYTES", str(cap))
    attempt, log = _run_one(
        client,
        "flood",
        _node("python", "for n in range(5000):\n    print(f'line-{n}', 'x' * 80)\n"),
    )
    messages = _messages(log)
    assert attempt["status"] == "success"
    assert messages.count("Log truncated; further output dropped.") == 1
    assert "python exited with code 0: inline interpreter" in messages
    assert not any(message.startswith("line-4999") for message in messages)
    assert len(log.encode("utf-8")) < cap + 1024


def test_a_timeout_after_a_flood_still_writes_its_result_line(client, monkeypatch):
    _limit(monkeypatch, "OPERATOR_LOG_MAX_BYTES", "4096")
    attempt, log = _run_one(
        client,
        "flood-then-spin",
        _node("bash", "yes flood | head -n 20000; sleep 30", timeout_seconds=1),
    )
    messages = _messages(log)
    assert attempt["status"] == "failed"
    assert messages.count("Log truncated; further output dropped.") == 1
    assert messages[-1] == "bash failed: timeout; process group killed"


@pytest.mark.parametrize("operator", ["python", "bash"])
def test_keep_off_runs_in_a_temp_folder_under_the_root_and_removes_it(client, operator):
    root = get_settings().operator_workdir_path()
    attempt, log = _run_one(
        client,
        f"temp-{operator}",
        _node(operator, _PRINT_CWD[operator], cwd="/"),
    )
    assert attempt["status"] == "success", log
    cwd = _cwd(log)
    assert cwd.parent == root
    assert cwd.name.startswith(f"to-work-{attempt['id']}-")
    assert not cwd.exists()


def test_keep_off_removes_the_temp_folder_after_a_failure(client):
    root = get_settings().operator_workdir_path()
    attempt, log = _run_one(
        client,
        "temp-fail",
        _node("bash", "echo cwd=$(pwd -P); touch left-behind; exit 4"),
    )
    assert attempt["status"] == "failed"
    cwd = _cwd(log)
    assert cwd.parent == root
    assert not cwd.exists()


def test_keep_on_uses_task_and_node_ids_and_keeps_the_folder(client):
    root = get_settings().operator_workdir_path()
    nodes = [
        _node("python", _PRINT_CWD["python"], node_id=node_id, keep_working_directory=True)
        for node_id in ("first-id", "second-id")
    ]
    dag_id = _dag(client, "kept", nodes)
    run_id = _queue(client, dag_id)
    assert poll_once() == run_id
    first, first_log = _result(client, run_id, "first-id")
    second, second_log = _result(client, run_id, "second-id")
    assert first["status"] == "success", first_log
    assert second["status"] == "success", second_log
    assert _cwd(first_log) == root / str(dag_id) / "first-id"
    assert _cwd(second_log) == root / str(dag_id) / "second-id"
    assert _cwd(first_log).is_dir()
    assert _cwd(second_log).is_dir()


def test_a_symlink_out_of_the_root_fails_before_the_child_starts(client, tmp_path):
    root = get_settings().operator_workdir_path()
    outside = tmp_path / "outside"
    outside.mkdir()
    dag_id = _dag(
        client,
        "escape",
        [_node("bash", "touch escaped", keep_working_directory=True)],
    )
    root.mkdir(parents=True, exist_ok=True)
    (root / str(dag_id)).symlink_to(outside, target_is_directory=True)
    run_id = _queue(client, dag_id)
    assert poll_once() == run_id
    attempt, log = _result(client, run_id, "only")
    assert attempt["status"] == "failed"
    assert "Working directory is outside the allowed workdir tree." in _messages(log)
    assert "started bash" not in _messages(log)
    assert list(outside.iterdir()) == []


def test_a_node_id_that_is_not_one_path_segment_fails_before_the_child_starts(client):
    root = get_settings().operator_workdir_path()
    attempt, log = _run_one(
        client,
        "dotdot",
        _node("bash", "touch escaped", node_id="../x", keep_working_directory=True),
    )
    assert attempt["status"] == "failed"
    assert "Working directory is outside the allowed workdir tree." in _messages(log)
    assert "started bash" not in _messages(log)
    assert not (root / "x").exists()


_LIMIT_NAMES = ("nproc", "nofile", "fsize", "as", "cpu")

_FORK_HELPER = """\
import resource
import subprocess
import sys

for name, kind in (
    ("nproc", resource.RLIMIT_NPROC),
    ("nofile", resource.RLIMIT_NOFILE),
    ("fsize", resource.RLIMIT_FSIZE),
    ("as", resource.RLIMIT_AS),
    ("cpu", resource.RLIMIT_CPU),
):
    soft, hard = resource.getrlimit(kind)
    print(f"{name} {soft} {hard}")
try:
    subprocess.run(["/bin/true"], check=True)
except OSError as err:
    print(f"fork failed {err.errno}")
    sys.exit(1)
print("fork ok")
"""


def _clamped(kind: int, wanted: int) -> int:
    _soft, hard = resource.getrlimit(kind)
    if hard == resource.RLIM_INFINITY:
        return wanted
    return min(wanted, hard)


def _printed_limits(stdout: str) -> dict[str, tuple[int, int]]:
    printed: dict[str, tuple[int, int]] = {}
    for line in stdout.splitlines():
        parts = line.split()
        if len(parts) != 3 or parts[0] not in _LIMIT_NAMES:
            continue
        printed[parts[0]] = (int(parts[1]), int(parts[2]))
    return printed


_LIMITS_ONLY = """\
import resource

for name, kind in (
    ("nproc", resource.RLIMIT_NPROC),
    ("nofile", resource.RLIMIT_NOFILE),
    ("fsize", resource.RLIMIT_FSIZE),
    ("as", resource.RLIMIT_AS),
    ("cpu", resource.RLIMIT_CPU),
):
    soft, hard = resource.getrlimit(kind)
    print(f"{name} {soft} {hard}")
"""


def _printed_nproc(env: dict[str, str | None], monkeypatch) -> tuple[int, int]:
    for key, value in env.items():
        if value is None:
            monkeypatch.delenv(key, raising=False)
        else:
            monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    completed = subprocess.run(
        [sys.executable, "-c", _LIMITS_ONLY],
        capture_output=True,
        text=True,
        preexec_fn=rlimit_preexec(Budget.start(8)),
    )
    assert completed.returncode == 0, completed.stderr
    return _printed_limits(completed.stdout)["nproc"]


def test_an_explicit_operator_max_procs_is_applied(monkeypatch):
    """An explicit cap is honoured even when the operator shares the worker UID."""
    parent_nproc = resource.getrlimit(resource.RLIMIT_NPROC)
    printed = _printed_nproc({"OPERATOR_MAX_PROCS": "5000"}, monkeypatch)
    assert resource.getrlimit(resource.RLIMIT_NPROC) == parent_nproc
    assert printed == (5000, 5000)


def test_operator_max_procs_zero_disables_the_limit(monkeypatch):
    parent_nproc = resource.getrlimit(resource.RLIMIT_NPROC)
    assert _printed_nproc({"OPERATOR_MAX_PROCS": "0"}, monkeypatch) == parent_nproc


def test_the_default_cap_applies_to_a_dedicated_operator_account(monkeypatch):
    """A dedicated account is the deployment where the per-UID cap is safe."""
    try:
        entry = pwd.getpwnam("nobody")
    except KeyError:
        pytest.skip("no separate account to test the dedicated-account path")
    if entry.pw_uid in {0, os.getuid()}:
        pytest.skip("the test account must differ from the worker account")
    printed = _printed_nproc(
        {"OPERATOR_RUN_AS_USER": entry.pw_name, "OPERATOR_MAX_PROCS": None}, monkeypatch
    )
    assert printed == (256, 256)


def test_the_default_cap_is_skipped_when_the_uid_is_shared(monkeypatch):
    """Without OPERATOR_RUN_AS_USER the cap would throttle the worker's own account."""
    monkeypatch.delenv("OPERATOR_MAX_PROCS", raising=False)
    monkeypatch.delenv("OPERATOR_RUN_AS_USER", raising=False)
    get_settings.cache_clear()
    parent_nproc = resource.getrlimit(resource.RLIMIT_NPROC)
    assert _printed_nproc({}, monkeypatch) == parent_nproc


def test_a_child_forks_a_helper_under_an_explicit_nproc_limit(monkeypatch):
    monkeypatch.setenv("OPERATOR_MAX_PROCS", "5000")
    get_settings.cache_clear()
    parent_nproc = resource.getrlimit(resource.RLIMIT_NPROC)
    completed = subprocess.run(
        [sys.executable, "-c", _FORK_HELPER],
        capture_output=True,
        text=True,
        preexec_fn=rlimit_preexec(Budget.start(8)),
    )
    assert resource.getrlimit(resource.RLIMIT_NPROC) == parent_nproc
    printed = _printed_limits(completed.stdout)
    assert printed["nproc"] == (_clamped(resource.RLIMIT_NPROC, 5000),) * 2
    assert "fork ok" in completed.stdout.splitlines()
    assert completed.returncode == 0
    settings = get_settings()
    assert printed["nofile"][0] == _clamped(resource.RLIMIT_NOFILE, settings.operator_rlimit_nofile)
    assert printed["fsize"][0] == _clamped(resource.RLIMIT_FSIZE, settings.operator_rlimit_fsize_bytes)
    assert printed["as"][0] == _clamped(resource.RLIMIT_AS, settings.operator_rlimit_as_bytes)
    assert printed["cpu"][0] == _clamped(resource.RLIMIT_CPU, 8)
    assert "operator_rlimit_nproc" not in Settings.model_fields


def test_an_env_file_value_counts_as_an_explicit_operator_max_procs(tmp_path, monkeypatch):
    """`.env` reaches pydantic, not os.environ; it must still honour the cap."""
    monkeypatch.delenv("OPERATOR_MAX_PROCS", raising=False)
    env_file = tmp_path / "ops.env"
    env_file.write_text("OPERATOR_MAX_PROCS=5000\n")
    settings = Settings(_env_file=str(env_file))
    assert "operator_max_procs" in settings.model_fields_set
    assert _nproc_limit(settings) == 5000


def test_the_default_value_is_not_treated_as_an_explicit_choice(monkeypatch):
    """compose always passes 256; that must not pin the cap onto a shared UID."""
    monkeypatch.delenv("OPERATOR_RUN_AS_USER", raising=False)
    monkeypatch.setenv("OPERATOR_MAX_PROCS", "256")
    get_settings.cache_clear()
    settings = get_settings()
    assert "operator_max_procs" in settings.model_fields_set
    assert _nproc_limit(settings) == 0
