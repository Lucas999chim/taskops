"""Mounted Python scripts and the Python Branch operator."""

from __future__ import annotations

import os
import threading
import time
from pathlib import Path

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.run import RunStatus
from app.services.lifecycle import as_status
from app.services.operators import python_script
from app.worker import poll_once


@pytest.fixture()
def scripts(tmp_path, monkeypatch):
    root = tmp_path / "scripts"
    root.mkdir()
    monkeypatch.setenv("PYTHON_SCRIPTS_DIR", str(root))
    get_settings.cache_clear()
    yield root
    get_settings.cache_clear()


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


def _version(client, name: str, definition: dict, *, concurrency: int = 5) -> int:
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


def _attempt(client, run_id: int, node_id: str) -> dict:
    body = client.get(f"/runs/{run_id}").json()
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _statuses(client, run_id: int) -> dict[str, str]:
    body = client.get(f"/runs/{run_id}").json()
    return {row["node_id"]: row["status"] for row in body["attempts"] if row["node_id"]}


def _log(client, run_id: int, node_id: str) -> str:
    body = client.get(f"/runs/{run_id}").json()
    row = next(item for item in body["attempts"] if item["node_id"] == node_id)
    return client.get(f"/runs/{run_id}/attempts/{row['id']}/log").json()["content"]


def _node(node_id: str, operator: str, config: dict, **extra) -> dict:
    return {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": config,
        **extra,
    }


# ---------------------------------------------------------------------------
# Script path safety
# ---------------------------------------------------------------------------


def test_file_mode_rejects_paths_outside_the_script_root(scripts, tmp_path):
    (scripts / "ok.py").write_text("print('ok')\n", encoding="utf-8")
    (scripts / "notes.txt").write_text("no\n", encoding="utf-8")
    outside = tmp_path / "outside.py"
    outside.write_text("print('outside')\n", encoding="utf-8")
    (scripts / "link.py").symlink_to(outside)

    cases = [
        ("../outside.py", "must not contain '..'"),
        (str(outside), "must be relative"),
        ("notes.txt", "must end in .py"),
        ("missing.py", "script file is missing"),
        ("link.py", "escapes the script root"),
    ]
    for value, reason in cases:
        with pytest.raises(python_script.ScriptError) as raised:
            python_script.resolve_script({"mode": "file", "script": value})
        assert reason in raised.value.reason, value


def test_file_mode_rejects_a_nul_byte_in_the_path(scripts):
    with pytest.raises(python_script.ScriptError) as raised:
        python_script.resolve_script({"mode": "file", "script": "bad\x00.py"})
    assert "NUL bytes" in raised.value.reason


def test_branch_output_rejects_a_node_that_is_not_a_direct_child():
    with pytest.raises(python_script.BranchOutputError) as raised:
        python_script.parse_branch_output(
            'BRANCH "other"',
            ("left", "right"),
        )
    assert "not a direct downstream node: other" in raised.value.reason


def test_branch_output_uses_the_last_marker_and_deduplicates():
    selection = python_script.parse_branch_output(
        'BRANCH "left"\nBRANCH ["right", "right", "left"]',
        ("left", "right"),
    )
    assert selection.node_ids == ("right", "left")


def test_file_mode_check_reports_missing_file(scripts):
    assert (
        python_script.check_config({"mode": "file", "script": "gone.py"}, "python")
        == "python: script file is missing"
    )
    assert python_script.check_config({"code": "print(1)"}, "python") is None


def test_symlink_inside_root_to_a_file_inside_root_is_allowed(scripts):
    real = scripts / "real.py"
    real.write_text("print('real')\n", encoding="utf-8")
    (scripts / "alias.py").symlink_to(real)
    assert python_script.resolve_script({"mode": "file", "script": "alias.py"}) == real.resolve()


# ---------------------------------------------------------------------------
# python file mode
# ---------------------------------------------------------------------------


def test_python_file_mode_args_templates_and_xcom(
    client, scripts, tmp_path, sequential_executor_for_legacy_tests
):
    script = scripts / "etl" / "daily.py"
    script.parent.mkdir()
    script.write_text(
        "import os, sys\n"
        "open(sys.argv[1], 'w', encoding='utf-8').write("
        "sys.argv[2] + '|' + os.environ['TASKOPS_XCOM_JSON'] + '|' "
        "+ os.environ['TASKOPS_DOWNSTREAM_IDS'])\n"
        "print('XCOM {\"rows\": 3}')\n",
        encoding="utf-8",
    )
    seen = tmp_path / "seen.txt"
    downstream = tmp_path / "rows.txt"
    definition = {
        "nodes": [
            _node(
                "up",
                "bash",
                {"command": """printf '%s\\n' 'XCOM {"token":"abc"}'"""},
                pass_output_to_downstream=True,
            ),
            _node(
                "py",
                "python",
                {
                    "mode": "file",
                    "script": "etl/daily.py",
                    "args": [str(seen), "{{ xcom.up.token }}"],
                },
                pass_output_to_downstream=True,
            ),
            _node("down", "bash", {"command": f"cat {seen} > {downstream}"}),
        ],
        "edges": [
            {"source": "up", "target": "py"},
            {"source": "py", "target": "down"},
        ],
    }
    dag_id = _version(client, "python-file", definition)
    run_id = _trigger(client, dag_id)
    assert poll_once() == run_id

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    assert _statuses(client, run_id) == {"up": "success", "py": "success", "down": "success"}
    assert seen.read_text(encoding="utf-8").startswith('abc|{"up":{"token":"abc"}}|["down"]')
    assert _log(client, run_id, "py").find("script daily.py") >= 0


def test_python_file_mode_missing_script_fails_without_retry(
    client, scripts, sequential_executor_for_legacy_tests
):
    definition = {
        "nodes": [_node("py", "python", {"mode": "file", "script": "nope.py"})],
        "edges": [],
    }
    dag_id = _version(client, "python-file-missing", definition)
    run_id = _trigger(client, dag_id)
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    assert "script file is missing" in _log(client, run_id, "py")


# ---------------------------------------------------------------------------
# python_branch: protocol, selection, pruning
# ---------------------------------------------------------------------------


def _branch_graph(marker_dir: Path, selection: str) -> dict:
    return {
        "nodes": [
            _node("start", "start", {}),
            _node("gate", "python_branch", {"code": f"print('BRANCH {selection}')"}),
            _node("left", "bash", {"command": f"echo left > {marker_dir / 'left'}"}),
            _node("right", "bash", {"command": f"echo right > {marker_dir / 'right'}"}),
            _node("after", "bash", {"command": f"echo after > {marker_dir / 'after'}"}),
        ],
        "edges": [
            {"source": "start", "target": "gate"},
            {"source": "gate", "target": "left"},
            {"source": "gate", "target": "right"},
            {"source": "left", "target": "after"},
        ],
    }


def test_python_branch_single_string_selects_one_direct_child(
    client, tmp_path, sequential_executor_for_legacy_tests
):
    dag_id = _version(client, "python-branch-single", _branch_graph(tmp_path, '"left"'))
    run_id = _trigger(client, dag_id)
    assert poll_once() == run_id
    assert client.get(f"/runs/{run_id}").json()["status"] == "success"
    statuses = _statuses(client, run_id)
    assert statuses["gate"] == "success"
    assert statuses["left"] == "success"
    assert statuses["after"] == "success"
    assert statuses["right"] == "cancelled"
    gate = _attempt(client, run_id, "gate")
    assert gate["selected_nodes"] == ["left"]
    assert (tmp_path / "left").exists()
    assert (tmp_path / "right").exists() is False
    assert "branch selected [\"left\"]" in _log(client, run_id, "gate")


def test_python_branch_empty_list_skips_every_child(
    client, tmp_path, sequential_executor_for_legacy_tests
):
    dag_id = _version(client, "python-branch-empty", _branch_graph(tmp_path, "[]"))
    run_id = _trigger(client, dag_id)
    assert poll_once() == run_id
    assert client.get(f"/runs/{run_id}").json()["status"] == "success"
    statuses = _statuses(client, run_id)
    assert statuses["gate"] == "success"
    assert statuses["left"] == "cancelled"
    assert statuses["right"] == "cancelled"
    assert statuses["after"] == "cancelled"
    assert not (tmp_path / "left").exists()
    assert not (tmp_path / "right").exists()


def test_python_branch_unknown_or_non_direct_id_fails(
    client, tmp_path, sequential_executor_for_legacy_tests
):
    dag_id = _version(client, "python-branch-unknown", _branch_graph(tmp_path, '"nope"'))
    run_id = _trigger(client, dag_id)
    assert poll_once() == run_id
    assert client.get(f"/runs/{run_id}").json()["status"] == "failed"
    assert (
        "branch output is not a direct downstream node: nope"
        in _log(client, run_id, "gate")
    )
    assert _statuses(client, run_id)["gate"] == "failed"
    assert _statuses(client, run_id)["left"] == "cancelled"


def test_python_branch_missing_output_fails(
    client, tmp_path, sequential_executor_for_legacy_tests
):
    definition = {
        "nodes": [
            _node("gate", "python_branch", {"code": "print('no marker')"}),
            _node("left", "bash", {"command": "true"}),
        ],
        "edges": [{"source": "gate", "target": "left"}],
    }
    dag_id = _version(client, "python-branch-missing", definition)
    run_id = _trigger(client, dag_id)
    assert poll_once() == run_id
    assert client.get(f"/runs/{run_id}").json()["status"] == "failed"
    assert "branch output is missing" in _log(client, run_id, "gate")


def test_python_branch_multi_select_runs_in_parallel_node_mode(
    client, node_mode, tmp_path
):
    dag_id = _version(client, "python-branch-multi", _branch_graph(tmp_path, '["left", "right"]'))
    run_id = _trigger(client, dag_id)
    poll_once()
    assert client.get(f"/runs/{run_id}").json()["status"] == "success"
    statuses = _statuses(client, run_id)
    assert statuses["left"] == "success"
    assert statuses["right"] == "success"
    assert statuses["after"] == "success"
    assert (tmp_path / "left").exists()
    assert (tmp_path / "right").exists()
    assert _attempt(client, run_id, "gate")["selected_nodes"] == ["left", "right"]


def test_python_branch_file_mode(
    client, scripts, tmp_path, sequential_executor_for_legacy_tests
):
    script = scripts / "branches" / "pick.py"
    script.parent.mkdir()
    script.write_text(
        "import json, os, sys\n"
        "down = json.loads(os.environ['TASKOPS_DOWNSTREAM_IDS'])\n"
        "print('BRANCH ' + json.dumps([down[1]]))\n",
        encoding="utf-8",
    )
    definition = {
        "nodes": [
            _node("gate", "python_branch", {"mode": "file", "script": "branches/pick.py"}),
            _node("a", "bash", {"command": f"echo a > {tmp_path / 'a'}"}),
            _node("b", "bash", {"command": f"echo b > {tmp_path / 'b'}"}),
        ],
        "edges": [
            {"source": "gate", "target": "a"},
            {"source": "gate", "target": "b"},
        ],
    }
    dag_id = _version(client, "python-branch-file", definition)
    run_id = _trigger(client, dag_id)
    assert poll_once() == run_id
    assert client.get(f"/runs/{run_id}").json()["status"] == "success"
    assert _statuses(client, run_id)["b"] == "success"
    assert _statuses(client, run_id)["a"] == "cancelled"
    assert (tmp_path / "b").exists()


def test_python_branch_dry_run_checks_without_running(client, scripts, monkeypatch):
    (scripts / "ok.py").write_text("print('BRANCH []')\n", encoding="utf-8")

    def _forbid(*_args, **_kwargs):
        raise AssertionError("dry-run executed python")

    monkeypatch.setattr("app.services.operators.python.run_python", _forbid)
    monkeypatch.setattr("app.services.operators.python_script.run_file", _forbid)
    definition = {
        "nodes": [
            _node("py", "python", {"mode": "file", "script": "ok.py"}),
            _node("gate", "python_branch", {"mode": "file", "script": "ok.py"}),
            _node("down", "bash", {"command": "true"}),
        ],
        "edges": [
            {"source": "py", "target": "gate"},
            {"source": "gate", "target": "down"},
        ],
    }
    dag_id = _version(client, "python-branch-dry", definition)
    dried = client.post(f"/dags/{dag_id}/dry-run", json={})
    assert dried.status_code == 201, dried.text
    body = dried.json()
    assert body["status"] == "success", body
    logs = "\n".join(
        client.get(f"/runs/{body['id']}/attempts/{row['id']}/log").json()["content"]
        for row in body["attempts"]
    )
    assert "dry-run: python checked; not executed" in logs
    assert "dry-run: python_branch checked; not executed" in logs


# ---------------------------------------------------------------------------
# python_branch: timeout and cancel
# ---------------------------------------------------------------------------


def _wait_until(check, timeout: float = 8.0) -> bool:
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


def _db_attempt(attempt_id: int) -> Attempt:
    with get_session_factory()() as session:
        row = session.get(Attempt, attempt_id)
        assert row is not None
        session.expunge(row)
        return row


def test_python_branch_timeout_kills_the_group(client, node_mode, tmp_path):
    definition = {
        "nodes": [
            _node(
                "gate",
                "python_branch",
                {
                    "code": "import time\ntime.sleep(30)\nprint('BRANCH []')\n",
                    "timeout_seconds": 1,
                },
            ),
            _node("down", "bash", {"command": "true"}),
        ],
        "edges": [{"source": "gate", "target": "down"}],
    }
    dag_id = _version(client, "python-branch-timeout", definition)
    run_id = _trigger(client, dag_id)
    thread = threading.Thread(target=poll_once, daemon=True)
    thread.start()
    thread.join(timeout=20)
    assert not thread.is_alive()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    row = _db_attempt(_attempt(client, run_id, "gate")["id"])
    assert as_status(row.status) is RunStatus.FAILED
    assert row.failure_cause == "timeout"


def test_python_branch_cancel_kills_the_process(client, node_mode, tmp_path):
    marker = tmp_path / "branch.pid"
    code = (
        "import os, time\n"
        f"open({str(marker)!r}, 'w').write(str(os.getpid()))\n"
        "time.sleep(30)\n"
        "print('BRANCH []')\n"
    )
    definition = {
        "nodes": [_node("gate", "python_branch", {"code": code})],
        "edges": [],
    }
    dag_id = _version(client, "python-branch-cancel", definition)
    run_id = _trigger(client, dag_id)
    thread = threading.Thread(target=poll_once, daemon=True)
    thread.start()
    assert _wait_until(
        lambda: marker.exists()
        and marker.read_text().strip().isdigit()
        and _db_attempt(_attempt(client, run_id, "gate")["id"]).lease_owner is not None
    )
    pid = int(marker.read_text().strip())
    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    thread.join(timeout=15)
    assert not thread.is_alive()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "cancelled"
    row = _db_attempt(_attempt(client, run_id, "gate")["id"])
    assert as_status(row.status) is RunStatus.CANCELLED
    assert row.failure_cause == "cancelled"
    assert _wait_until(lambda: _gone(pid), timeout=5)


# ---------------------------------------------------------------------------
# GET /operators/scripts listing endpoint
# ---------------------------------------------------------------------------


def test_list_scripts_discovers_nested_py_and_excludes_unsafe_entries(
    client, scripts, tmp_path
):
    (scripts / "z_top.py").write_text("print('z')\n", encoding="utf-8")
    (scripts / "a_top.py").write_text("print('a')\n", encoding="utf-8")
    (scripts / "README.md").write_text("ignore\n", encoding="utf-8")
    (scripts / ".hidden.py").write_text("print('hidden')\n", encoding="utf-8")

    hidden_dir = scripts / ".secret"
    hidden_dir.mkdir()
    (hidden_dir / "leak.py").write_text("print('leak')\n", encoding="utf-8")

    pycache = scripts / "__pycache__"
    pycache.mkdir()
    (pycache / "cached.py").write_text("print('cache')\n", encoding="utf-8")
    (pycache / "cached.pyc").write_bytes(b"\x00")

    nested = scripts / "etl" / "daily"
    nested.mkdir(parents=True)
    (nested / "load.py").write_text("print('load')\n", encoding="utf-8")
    (nested / "notes.txt").write_text("ignore\n", encoding="utf-8")
    (nested / "__pycache__").mkdir()
    (nested / "__pycache__" / "mod.py").write_text("print('no')\n", encoding="utf-8")

    # Symlinks: escaping file, escaping directory, and in-root alias must all be ignored.
    outside_dir = tmp_path / "outside_dir"
    outside_dir.mkdir()
    outside_file = outside_dir / "escape.py"
    outside_file.write_text("print('escape')\n", encoding="utf-8")
    (scripts / "escape_file.py").symlink_to(outside_file)
    (scripts / "escape_dir").symlink_to(outside_dir)
    (scripts / "in_root_link.py").symlink_to(scripts / "a_top.py")

    response = client.get("/operators/scripts")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body == {
        "root_configured": True,
        "scripts": ["a_top.py", "etl/daily/load.py", "z_top.py"],
        "truncated": False,
    }
    raw = response.text
    assert str(scripts) not in raw
    assert str(outside_dir) not in raw


def test_list_scripts_missing_or_file_root_returns_empty_200(client, tmp_path, monkeypatch):
    missing = tmp_path / "does-not-exist"
    monkeypatch.setenv("PYTHON_SCRIPTS_DIR", str(missing))
    get_settings.cache_clear()
    try:
        response = client.get("/operators/scripts")
        assert response.status_code == 200, response.text
        assert response.json() == {
            "root_configured": False,
            "scripts": [],
            "truncated": False,
        }

        not_a_dir = tmp_path / "file.txt"
        not_a_dir.write_text("not a dir\n", encoding="utf-8")
        monkeypatch.setenv("PYTHON_SCRIPTS_DIR", str(not_a_dir))
        get_settings.cache_clear()
        response = client.get("/operators/scripts")
        assert response.status_code == 200, response.text
        assert response.json() == {
            "root_configured": False,
            "scripts": [],
            "truncated": False,
        }
    finally:
        get_settings.cache_clear()


def test_list_scripts_enforces_script_count_and_depth_caps(client, scripts, monkeypatch):
    for index in range(python_script.LIST_MAX_SCRIPTS + 12):
        (scripts / f"job_{index:04d}.py").write_text("pass\n", encoding="utf-8")

    response = client.get("/operators/scripts")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["root_configured"] is True
    assert len(body["scripts"]) == python_script.LIST_MAX_SCRIPTS
    assert body["truncated"] is True
    assert body["scripts"] == sorted(body["scripts"])

    # Depth cap check using a fresh directory.
    deep_root = scripts.parent / "deep_scripts"
    current = deep_root
    for level in range(python_script.LIST_MAX_DEPTH + 2):
        current = current / f"d{level}"
        current.mkdir(parents=True)
        (current / f"level_{level}.py").write_text("pass\n", encoding="utf-8")
    monkeypatch.setenv("PYTHON_SCRIPTS_DIR", str(deep_root))
    get_settings.cache_clear()
    try:
        response = client.get("/operators/scripts")
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["root_configured"] is True
        assert body["truncated"] is True
        assert all(path.count("/") <= python_script.LIST_MAX_DEPTH for path in body["scripts"])
        assert len(body["scripts"]) == python_script.LIST_MAX_DEPTH
    finally:
        get_settings.cache_clear()


def test_list_scripts_skips_unreadable_subdir_gracefully(client, scripts):
    if os.geteuid() == 0:
        pytest.skip("root bypasses POSIX directory permissions")
    (scripts / "ok.py").write_text("pass\n", encoding="utf-8")
    locked = scripts / "locked"
    locked.mkdir()
    (locked / "secret.py").write_text("pass\n", encoding="utf-8")
    os.chmod(locked, 0o000)
    try:
        response = client.get("/operators/scripts")
        assert response.status_code == 200, response.text
        assert response.json() == {
            "root_configured": True,
            "scripts": ["ok.py"],
            "truncated": False,
        }
    finally:
        os.chmod(locked, 0o755)


def test_list_scripts_requires_authentication(client, scripts):
    (scripts / "ok.py").write_text("pass\n", encoding="utf-8")
    client.headers.pop("Authorization", None)
    response = client.get("/operators/scripts")
    assert response.status_code == 401, response.text
    assert response.json()["detail"] == "not authenticated"
