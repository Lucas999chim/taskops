"""Node-level skipped status, trigger-rule propagation, and TaskSkipException."""

from __future__ import annotations

import threading
import time

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.models.attempt import Attempt, AttemptStatus, AttemptStatusType
from app.models.run import CLEAR_CONFIRM_TEXT
from app.services.logs import log_message
from app.services.trigger_rules import (
    TERMINAL_STATUSES,
    cancelled_by_rule,
    evaluate,
    skipped_by_rule,
)
from app.worker import poll_once
from tests.rbac_helpers import create_local_user, grant_task_acl, login


def _engine(monkeypatch, node_mode: bool) -> None:
    for key, value in {
        "NODE_LEVEL_CONCURRENCY": "1" if node_mode else "0",
        "NODE_CANCEL_POLL_MS": "50",
        "NODE_LEASE_TTL_SECONDS": "60",
        "NODE_MAX_PARALLEL_PER_RUN": "4",
        "WORKER_NODE_SLOTS": "4",
        "NODE_MAX_PARALLEL_GLOBAL": "16",
        "CANCEL_KILL_GRACE_SECONDS": "0",
        "TIMEOUT_KILL_GRACE_SECONDS": "1",
    }.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()


def _node(node_id: str, operator: str, config: dict, **extra) -> dict:
    return {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": config,
        **extra,
    }


def _publish(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 10})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int) -> int:
    response = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def _settle(client, run_id: int, *, node_mode: bool) -> dict:
    if not node_mode:
        assert poll_once() == run_id
        return client.get(f"/runs/{run_id}").json()
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        poll_once()
        body = client.get(f"/runs/{run_id}").json()
        if body["status"] not in {"queued", "running"}:
            return body
        time.sleep(0.02)
    raise AssertionError(client.get(f"/runs/{run_id}").json())


def _statuses(body: dict) -> dict[str, str]:
    return {row["node_id"]: row["status"] for row in body["attempts"] if row["node_id"]}


def _attempt(body: dict, node_id: str) -> dict:
    rows = [row for row in body["attempts"] if row["node_id"] == node_id]
    assert rows, f"missing attempt for {node_id}"
    return rows[-1]


def _messages(client, run_id: int, attempt_id: int) -> list[str]:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    return [log_message(line) for line in response.json()["content"].splitlines()]


@pytest.fixture()
def script_root(tmp_path, monkeypatch):
    root = tmp_path / "scripts"
    root.mkdir()
    monkeypatch.setenv("PYTHON_SCRIPTS_DIR", str(root))
    get_settings.cache_clear()
    yield root
    get_settings.cache_clear()


# ---------------------------------------------------------------------------
# Pure status / trigger-rule contract
# ---------------------------------------------------------------------------


def test_attempt_status_type_round_trips_skipped():
    decorator = AttemptStatusType()
    assert AttemptStatus.SKIPPED.value == "skipped"
    assert decorator.process_bind_param(AttemptStatus.SKIPPED, None) == "skipped"
    assert decorator.process_result_value("skipped", None) is AttemptStatus.SKIPPED
    assert "skipped" in TERMINAL_STATUSES


def test_trigger_rule_matrix_with_skipped_parents():
    assert evaluate("all_success", ["success", "success"]) == "run"
    assert evaluate("all_success", ["success", "skipped"]) == "skip"
    assert evaluate("all_success", ["success", "skipped", "failed"]) == "cancel"
    assert evaluate("all_success", ["success", "skipped", "cancelled"]) == "cancel"
    assert evaluate("all_success", ["skipped", "running"]) == "wait"

    assert evaluate("none_failed_min_one_success", ["success", "skipped"]) == "run"
    assert evaluate("none_failed_min_one_success", ["skipped", "skipped"]) == "skip"
    assert evaluate("none_failed_min_one_success", ["success", "cancelled"]) == "cancel"
    assert evaluate("none_failed_min_one_success", ["success", "failed"]) == "cancel"

    assert evaluate("all_done", ["failed", "skipped"]) == "run"
    assert evaluate("all_done", ["skipped", "running"]) == "wait"

    assert cancelled_by_rule("all_success", ["skipped", "failed"]) is True
    assert cancelled_by_rule("all_success", ["skipped"]) is False
    assert cancelled_by_rule("all_success", ["success", "skipped", "running"]) is False
    assert skipped_by_rule("all_success", ["success", "skipped"]) is True
    assert skipped_by_rule("all_success", ["success", "skipped", "running"]) is False
    assert skipped_by_rule("none_failed_min_one_success", ["skipped", "skipped"]) is True
    assert skipped_by_rule("none_failed_min_one_success", ["skipped", "success"]) is False
    assert skipped_by_rule("all_done", ["skipped"]) is False


# ---------------------------------------------------------------------------
# Python TaskSkipException: inline, file, branch, sensor, previews
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("node_mode", [False, True])
def test_python_skip_exception_skips_without_retry_and_propagates(
    client, tmp_path, monkeypatch, node_mode
):
    _engine(monkeypatch, node_mode)
    downstream_marker = tmp_path / "downstream"
    cleanup_marker = tmp_path / "cleanup"
    join_marker = tmp_path / "join"
    definition = {
        "nodes": [
            _node(
                "skip",
                "python",
                {
                    "code": (
                        "from taskops import TaskSkipException\n"
                        "print('before skip')\n"
                        "raise TaskSkipException('no data')\n"
                    ),
                    "max_retries": 3,
                },
            ),
            _node(
                "downstream",
                "bash",
                {"command": f"echo downstream > {downstream_marker}"},
            ),
            _node(
                "cleanup",
                "bash",
                {"command": f"echo cleanup > {cleanup_marker}"},
                trigger_rule="all_done",
            ),
            _node("other", "bash", {"command": "true"}),
            _node(
                "join",
                "bash",
                {"command": f"echo join > {join_marker}"},
                trigger_rule="none_failed_min_one_success",
            ),
        ],
        "edges": [
            {"source": "skip", "target": "downstream"},
            {"source": "skip", "target": "cleanup"},
            {"source": "skip", "target": "join"},
            {"source": "other", "target": "join"},
        ],
    }
    dag_id = _publish(client, f"skip-propagation-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)

    assert body["status"] == "success", body
    assert _statuses(body) == {
        "skip": "skipped",
        "downstream": "skipped",
        "cleanup": "success",
        "other": "success",
        "join": "success",
    }
    skip = _attempt(body, "skip")
    assert skip["status"] == "skipped"
    assert skip["error_summary"] is None
    skip_rows = [row for row in body["attempts"] if row["node_id"] == "skip"]
    assert len(skip_rows) == 1, skip_rows
    messages = _messages(client, run_id, skip["id"])
    assert "skipped: no data" in messages
    assert any("before skip" in line for line in messages)
    assert not any("Traceback" in line for line in messages)
    assert not any("python failed" in line for line in messages)

    downstream = _attempt(body, "downstream")
    assert downstream["status"] == "skipped"
    assert downstream["error_summary"] is None
    assert any("skipped: trigger rule all_success" in line for line in _messages(client, run_id, downstream["id"]))
    assert not downstream_marker.exists()
    assert cleanup_marker.exists()
    assert join_marker.exists()

    listing = client.get("/runs", params={"kind": "formal", "dag_id": dag_id}).json()
    row = next(item for item in listing["items"] if item["id"] == run_id)
    assert row["status"] == "success"
    assert row["nodes_total"] == 5
    assert row["nodes_succeeded"] == 3
    assert row["nodes_skipped"] == 2


@pytest.mark.parametrize("node_mode", [False, True])
@pytest.mark.parametrize("mode", ["inline", "file"])
def test_python_skip_default_message_and_file_mode(
    client, script_root, tmp_path, monkeypatch, node_mode, mode
):
    _engine(monkeypatch, node_mode)
    script = script_root / "skip_default.py"
    script.write_text("from taskops import TaskSkipException\nraise TaskSkipException()\n", encoding="utf-8")
    config = (
        {"mode": "file", "script": "skip_default.py"}
        if mode == "file"
        else {"code": "from taskops import TaskSkipException\nraise TaskSkipException()\n"}
    )
    dag_id = _publish(
        client,
        f"skip-default-{mode}-{node_mode}",
        {"nodes": [_node("skip", "python", config)], "edges": []},
    )
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)
    assert body["status"] == "success", body
    skip = _attempt(body, "skip")
    assert skip["status"] == "skipped"
    assert "skipped: skipped by operator" in _messages(client, run_id, skip["id"])
    assert len([row for row in body["attempts"] if row["node_id"] == "skip"]) == 1


@pytest.mark.parametrize("mode", ["inline", "file"])
@pytest.mark.parametrize(
    ("argument", "expected"),
    [
        ("None", "skipped by operator"),
        ('""', "skipped by operator"),
        ('"   "', "skipped by operator"),
        ("0", "0"),
        ('"custom reason"', "custom reason"),
    ],
)
def test_python_skip_message_normalization_runs_end_to_end(
    client, script_root, monkeypatch, mode, argument, expected
):
    _engine(monkeypatch, node_mode=False)
    source = f"from taskops import TaskSkipException\nraise TaskSkipException({argument})\n"
    script = script_root / "skip_message.py"
    script.write_text(source, encoding="utf-8")
    config = (
        {"mode": "file", "script": "skip_message.py"}
        if mode == "file"
        else {"code": source}
    )
    dag_id = _publish(
        client,
        f"skip-message-{mode}-{abs(hash((argument, expected)))}",
        {"nodes": [_node("skip", "python", config)], "edges": []},
    )
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=False)
    assert body["status"] == "success", body
    skip = _attempt(body, "skip")
    assert skip["status"] == "skipped"
    messages = _messages(client, run_id, skip["id"])
    assert f"skipped: {expected}" in messages
    assert "skipped: None" not in "\n".join(messages)
    assert len([row for row in body["attempts"] if row["node_id"] == "skip"]) == 1


def test_normalize_skip_message_handles_blank_and_non_string_values() -> None:
    from app.services.operators.python_skip import normalize_skip_message

    assert normalize_skip_message(None) == "skipped by operator"
    assert normalize_skip_message("") == "skipped by operator"
    assert normalize_skip_message("   \n\t") == "skipped by operator"
    assert normalize_skip_message(0) == "0"
    assert normalize_skip_message("  custom reason  ") == "custom reason"


@pytest.mark.parametrize("node_mode", [False, True])
@pytest.mark.parametrize("mode", ["inline", "file"])
def test_python_branch_skip_exception(
    client, script_root, monkeypatch, node_mode, mode
):
    _engine(monkeypatch, node_mode)
    script = script_root / "branch_skip.py"
    script.write_text(
        "from taskops import TaskSkipException\nraise TaskSkipException('no new files')\n",
        encoding="utf-8",
    )
    config = (
        {"mode": "file", "script": "branch_skip.py"}
        if mode == "file"
        else {"code": "from taskops import TaskSkipException\nraise TaskSkipException('no new files')\n"}
    )
    definition = {
        "nodes": [
            _node("gate", "python_branch", {**config, "max_retries": 2}),
            _node("left", "bash", {"command": "true"}),
            _node("right", "bash", {"command": "true"}),
        ],
        "edges": [
            {"source": "gate", "target": "left"},
            {"source": "gate", "target": "right"},
        ],
    }
    dag_id = _publish(client, f"branch-skip-{mode}-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)
    assert body["status"] == "success", body
    assert _statuses(body) == {"gate": "skipped", "left": "skipped", "right": "skipped"}
    gate = _attempt(body, "gate")
    assert len([row for row in body["attempts"] if row["node_id"] == "gate"]) == 1
    assert "skipped: no new files" in _messages(client, run_id, gate["id"])


@pytest.mark.parametrize("node_mode", [False, True])
def test_python_sensor_skip_exception(client, monkeypatch, node_mode):
    _engine(monkeypatch, node_mode)
    definition = {
        "nodes": [
            _node(
                "watch",
                "python_sensor",
                {
                    "code": (
                        "from taskops import TaskSkipException\n"
                        "def poke(context):\n"
                        "    raise TaskSkipException('no checks')\n"
                    ),
                    "poke_interval_seconds": 5,
                    "max_retries": 3,
                },
            )
        ],
        "edges": [],
    }
    dag_id = _publish(client, f"sensor-skip-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)
    assert body["status"] == "success", body
    watch = _attempt(body, "watch")
    assert watch["status"] == "skipped"
    assert len([row for row in body["attempts"] if row["node_id"] == "watch"]) == 1
    messages = _messages(client, run_id, watch["id"])
    assert "skipped: no checks" in messages
    assert not any("python_sensor failed" in line for line in messages)


@pytest.mark.parametrize("node_mode", [False, True])
@pytest.mark.parametrize(
    ("operator", "mode"),
    [
        ("python_branch", "inline"),
        ("python_branch", "file"),
        ("python_sensor", "inline"),
    ],
)
@pytest.mark.parametrize(
    "argument",
    ["None", '""', '"   "'],
    ids=["none", "empty", "whitespace"],
)
def test_python_branch_and_sensor_blank_skip_message_uses_default(
    client, script_root, monkeypatch, node_mode, operator, mode, argument
):
    _engine(monkeypatch, node_mode)
    if operator == "python_branch":
        node_id = "gate"
        source = (
            "from taskops import TaskSkipException\n"
            f"raise TaskSkipException({argument})\n"
        )
        if mode == "file":
            script = script_root / "branch_skip_message.py"
            script.write_text(source, encoding="utf-8")
            config = {
                "mode": "file",
                "script": "branch_skip_message.py",
                "max_retries": 2,
            }
        else:
            config = {"code": source, "max_retries": 2}
    else:
        node_id = "watch"
        config = {
            "code": (
                "from taskops import TaskSkipException\n"
                "def poke(context):\n"
                f"    raise TaskSkipException({argument})\n"
            ),
            "poke_interval_seconds": 5,
            "max_retries": 3,
        }
    definition = {"nodes": [_node(node_id, operator, config)], "edges": []}
    label = argument.replace('"', "q").replace(" ", "_")
    dag_id = _publish(
        client,
        f"blank-skip-{operator}-{mode}-{node_mode}-{label}",
        definition,
    )
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)
    assert body["status"] == "success", body
    skipped = _attempt(body, node_id)
    assert skipped["status"] == "skipped"
    assert len([row for row in body["attempts"] if row["node_id"] == node_id]) == 1
    messages = _messages(client, run_id, skipped["id"])
    assert "skipped: skipped by operator" in messages
    assert "skipped: None" not in "\n".join(messages)
    assert not any(line.strip() == "skipped:" for line in messages)


def test_python_skip_in_debug_and_try_run_previews(client, monkeypatch):
    _engine(monkeypatch, False)
    code = "from taskops import TaskSkipException\nraise TaskSkipException('preview skip')\n"
    dag_id = _publish(
        client,
        "skip-preview",
        {"nodes": [_node("py", "python", {"code": code, "max_retries": 2})], "edges": []},
    )

    debugged = client.post(f"/dags/{dag_id}/debug", json={})
    assert debugged.status_code == 201, debugged.text
    debug_body = debugged.json()
    assert debug_body["status"] == "success", debug_body
    assert _attempt(debug_body, "py")["status"] == "skipped"
    assert len([row for row in debug_body["attempts"] if row["node_id"] == "py"]) == 1
    assert "skipped: preview skip" in _messages(client, debug_body["id"], _attempt(debug_body, "py")["id"])

    tried = client.post(
        f"/dags/{dag_id}/try-run",
        json={
            "node_id": "py",
            "definition": {
                "nodes": [_node("py", "python", {"code": code, "max_retries": 2})],
                "edges": [],
            },
        },
    )
    assert tried.status_code == 201, tried.text
    try_id = int(tried.json()["id"])
    if tried.json()["status"] in {"queued", "running"}:
        assert poll_once() == try_id
    try_body = client.get(f"/runs/{try_id}").json()
    assert try_body["status"] == "success", try_body
    assert _attempt(try_body, "py")["status"] == "skipped"
    assert len([row for row in try_body["attempts"] if row["node_id"] == "py"]) == 1


def test_python_branch_and_sensor_skip_in_debug_preview(client, monkeypatch):
    _engine(monkeypatch, False)
    branch_dag = _publish(
        client,
        "skip-branch-preview",
        {
            "nodes": [
                _node(
                    "gate",
                    "python_branch",
                    {
                        "code": (
                            "from taskops import TaskSkipException\n"
                            "raise TaskSkipException('preview branch skip')\n"
                        )
                    },
                ),
                _node("left", "bash", {"command": "true"}),
            ],
            "edges": [{"source": "gate", "target": "left"}],
        },
    )
    debugged = client.post(f"/dags/{branch_dag}/debug", json={})
    assert debugged.status_code == 201, debugged.text
    branch_body = debugged.json()
    assert branch_body["status"] == "success", branch_body
    assert _statuses(branch_body) == {"gate": "skipped", "left": "skipped"}
    assert "skipped: preview branch skip" in _messages(
        client, branch_body["id"], _attempt(branch_body, "gate")["id"]
    )

    sensor_dag = _publish(
        client,
        "skip-sensor-preview",
        {
            "nodes": [
                _node(
                    "watch",
                    "python_sensor",
                    {
                        "code": (
                            "from taskops import TaskSkipException\n"
                            "raise TaskSkipException('preview sensor skip')\n"
                        ),
                        "poke_interval_seconds": 5,
                    },
                )
            ],
            "edges": [],
        },
    )
    sensor_debug = client.post(f"/dags/{sensor_dag}/debug", json={})
    assert sensor_debug.status_code == 201, sensor_debug.text
    sensor_body = sensor_debug.json()
    assert sensor_body["status"] == "success", sensor_body
    assert _statuses(sensor_body) == {"watch": "skipped"}
    assert "skipped: preview sensor skip" in _messages(
        client, sensor_body["id"], _attempt(sensor_body, "watch")["id"]
    )


# ---------------------------------------------------------------------------
# Soft-fail timeout, cancel, Mark Node Success, Clear, permissions
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("node_mode", [False, True])
def test_sql_branch_unselected_child_is_skipped(client, pg_target, monkeypatch, node_mode):
    _engine(monkeypatch, node_mode)
    created = client.post(
        "/data-sources",
        json={
            "name": "warehouse",
            "jdbc_url": pg_target.jdbc_url,
            "driver": "postgresql",
            "username": pg_target.username,
            "password": pg_target.password,
        },
    )
    assert created.status_code == 201, created.text
    definition = {
        "nodes": [
            _node(
                "route",
                "sql_branch",
                {"data_source": "warehouse", "sql": "SELECT 'true'::text"},
            ),
            _node("yes", "bash", {"command": "true"}),
            _node("no", "bash", {"command": "true"}),
        ],
        "edges": [
            {"source": "route", "target": "yes", "label": "true"},
            {"source": "route", "target": "no", "label": "false"},
        ],
    }
    dag_id = _publish(client, f"sql-branch-skip-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)
    assert body["status"] == "success", body
    assert _statuses(body) == {"route": "success", "yes": "success", "no": "skipped"}
    assert _attempt(body, "no")["error_summary"] is None
    assert any(
        "skipped: branch" in line
        for line in _messages(client, run_id, _attempt(body, "no")["id"])
    )


def test_cancel_keeps_running_and_queued_nodes_cancelled(client, monkeypatch):
    _engine(monkeypatch, True)
    definition = {
        "nodes": [
            _node("start", "start", {}),
            _node("slow", "bash", {"command": "sleep 30"}),
            _node("later", "bash", {"command": "true"}),
        ],
        "edges": [
            {"source": "start", "target": "slow"},
            {"source": "slow", "target": "later"},
        ],
    }
    dag_id = _publish(client, "cancel-stays-cancelled", definition)
    run_id = _trigger(client, dag_id)
    thread = threading.Thread(target=poll_once, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        body = client.get(f"/runs/{run_id}").json()
        slow = next(
            (row for row in body["attempts"] if row["node_id"] == "slow"),
            None,
        )
        if slow is not None and slow["status"] == "running":
            break
        time.sleep(0.02)
    else:
        raise AssertionError("slow node never started")
    assert client.post(f"/runs/{run_id}/cancel").status_code == 200
    thread.join(timeout=10)
    assert not thread.is_alive()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "cancelled", body
    assert _statuses(body)["slow"] == "cancelled"
    assert _statuses(body)["later"] == "cancelled"
    assert "skipped" not in _statuses(body).values()


def test_mark_node_success_and_clear_with_skipped_nodes(
    client, tmp_path, monkeypatch
):
    _engine(monkeypatch, True)
    downstream_marker = tmp_path / "cleared"
    definition = {
        "nodes": [
            _node("start", "start", {}),
            _node(
                "skip",
                "python",
                {"code": "from taskops import TaskSkipException\nraise TaskSkipException('no data')"},
            ),
            _node(
                "downstream",
                "bash",
                {"command": f"echo cleared > {downstream_marker}"},
            ),
            _node("fail", "bash", {"command": "exit 1"}),
            _node("ok", "bash", {"command": "true"}),
        ],
        "edges": [
            {"source": "start", "target": "skip"},
            {"source": "skip", "target": "downstream"},
            {"source": "start", "target": "fail"},
            {"source": "start", "target": "ok"},
        ],
    }
    dag_id = _publish(client, "mark-clear-skipped", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=True)
    assert body["status"] == "failed", body
    assert _statuses(body) == {
        "start": "success",
        "skip": "skipped",
        "downstream": "skipped",
        "fail": "failed",
        "ok": "success",
    }

    marked_skip = client.post(f"/runs/{run_id}/nodes/skip/mark-success")
    assert marked_skip.status_code == 200, marked_skip.text
    after_skip = marked_skip.json()
    assert after_skip["status"] == "failed"
    assert _attempt(after_skip, "skip")["status"] == "success"
    assert _attempt(after_skip, "skip")["marked_success_by"] == "local-admin"
    assert _attempt(after_skip, "downstream")["status"] == "skipped"

    marked_fail = client.post(f"/runs/{run_id}/nodes/fail/mark-success")
    assert marked_fail.status_code == 200, marked_fail.text
    after_fail = marked_fail.json()
    assert after_fail["status"] == "success", after_fail
    assert _attempt(after_fail, "fail")["status"] == "success"
    assert _attempt(after_fail, "downstream")["status"] == "skipped"
    assert _statuses(after_fail) == {
        "start": "success",
        "skip": "success",
        "downstream": "skipped",
        "fail": "success",
        "ok": "success",
    }

    cleared = client.post(
        f"/runs/{run_id}/clear",
        json={
            "confirm_text": CLEAR_CONFIRM_TEXT,
            "node_id": "downstream",
            "cascade": False,
        },
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["status"] == "queued"
    rerun = _settle(client, run_id, node_mode=True)
    assert rerun["status"] == "success", rerun
    assert _attempt(rerun, "downstream")["status"] == "success"
    assert downstream_marker.exists()


def test_skipped_nodes_do_not_leak_to_viewers_or_api_clients(client, monkeypatch):
    _engine(monkeypatch, True)
    definition = {
        "nodes": [
            _node(
                "secret_skip",
                "python",
                {
                    "code": (
                        "from taskops import TaskSkipException\n"
                        "raise TaskSkipException('no new files')\n"
                    )
                },
                display_name="Confidential Skip",
            ),
            _node(
                "hidden_child",
                "bash",
                {"command": "true"},
                display_name="Hidden Child",
            ),
        ],
        "edges": [{"source": "secret_skip", "target": "hidden_child"}],
    }
    dag_id = _publish(client, "skip-dag-permission", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=True)
    assert body["status"] == "success", body
    assert _statuses(body) == {"secret_skip": "skipped", "hidden_child": "skipped"}

    admin_filtered = client.get(
        "/node-runs", params={"dag_id": dag_id, "status": "skipped"}
    )
    assert admin_filtered.status_code == 200, admin_filtered.text
    admin_rows = admin_filtered.json()["items"]
    assert admin_filtered.json()["total"] == 2
    assert {row["node_id"] for row in admin_rows} == {"secret_skip", "hidden_child"}
    assert all(row["status"] == "skipped" for row in admin_rows)
    assert all(row["finished_at"] is not None for row in admin_rows)
    assert all(row["error_summary"] is None for row in admin_rows)

    create_local_user(client, "skip-viewer")
    grant_task_acl(client, dag_id, "skip-viewer", "Viewer")
    viewer = login(client, "skip-viewer")
    detail = client.get(f"/runs/{run_id}", headers=viewer)
    assert detail.status_code == 200, detail.text
    hidden = detail.json()
    assert hidden["attempts"] == []
    assert "definition" not in hidden
    assert "secret_skip" not in detail.text
    assert "Confidential Skip" not in detail.text
    assert "hidden_child" not in detail.text
    assert "skipped" not in detail.text

    filtered = client.get(
        "/node-runs",
        headers=viewer,
        params={"status": "skipped"},
    )
    assert filtered.status_code == 200, filtered.text
    assert filtered.json()["items"] == []
    assert filtered.json()["total"] == 0
    hidden_task_filter = client.get(
        "/node-runs",
        headers=viewer,
        params={"dag_id": dag_id, "status": "skipped"},
    )
    assert hidden_task_filter.status_code == 403
    logs = client.get(f"/runs/{run_id}/logs", headers=viewer, params={"view": "all"})
    assert logs.status_code == 200, logs.text
    assert len(logs.json()["nodes"]) == 1
    assert logs.json()["nodes"][0]["label"] == "Run output"
    assert "secret_skip" not in logs.text
    assert "Confidential Skip" not in logs.text
    assert "hidden_child" not in logs.text
    assert "skipped:" not in logs.text
    assert "trigger rule" not in logs.text

    role = client.post(
        "/roles",
        json={
            "name": "Skipped Integration Reader",
            "permissions": [
                "task.view",
                "task.view_dag",
                "task.trigger",
                "task.download_artifacts",
            ],
        },
    )
    assert role.status_code == 201, role.text
    account = client.post(
        "/service-accounts",
        json={
            "name": "skipped-integration-client",
            "dag_ids": [dag_id],
            "role_id": role.json()["id"],
        },
    )
    assert account.status_code == 201, account.text
    exchanged = client.post(
        "/auth/token",
        json={
            "client_id": account.json()["client_id"],
            "client_secret": account.json()["client_secret"],
        },
    )
    assert exchanged.status_code == 200, exchanged.text
    api_headers = {"Authorization": f"Bearer {exchanged.json()['access_token']}"}
    version_id = client.get(f"/dags/{dag_id}/versions").json()[0]["id"]
    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        headers=api_headers,
        json={"dag_version_id": version_id},
    )
    assert triggered.status_code == 201, triggered.text
    api_run_id = int(triggered.json()["id"])
    _settle(client, api_run_id, node_mode=True)
    api_detail = client.get(f"/runs/{api_run_id}", headers=api_headers)
    assert api_detail.status_code == 200, api_detail.text
    api_body = api_detail.json()
    assert "definition" not in api_body
    assert all(
        attempt["node_id"] is None and attempt["operator"] is None
        for attempt in api_body["attempts"]
    )
    assert "skipped" in {attempt["status"] for attempt in api_body["attempts"]}
    assert "secret_skip" not in api_detail.text
    assert "hidden_child" not in api_detail.text
    assert "Confidential Skip" not in api_detail.text
    assert client.get("/node-runs", headers=api_headers).status_code == 403


def test_historical_cancelled_attempt_row_stays_cancelled(client, monkeypatch):
    _engine(monkeypatch, False)
    dag_id = _publish(
        client,
        "historical-cancelled",
        {"nodes": [_node("a", "bash", {"command": "true"})], "edges": []},
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() == run_id
    from app.database import get_session_factory

    with get_session_factory()() as session:
        attempt = session.scalar(select(Attempt).where(Attempt.run_id == run_id))
        assert attempt is not None
        attempt.status = "cancelled"
        session.commit()
    body = client.get(f"/runs/{run_id}").json()
    assert _attempt(body, "a")["status"] == "cancelled"
