"""Built-in examples: seed, idempotency, visibility switch, and real runs.

The examples are part of the product: they must appear on a fresh database,
survive a restart without duplicates, hide and return with the admin switch,
and actually execute with no external connection.
"""

from __future__ import annotations

import io
import time
import zipfile
from pathlib import Path

import pytest
from sqlalchemy import delete, select

from app.config import get_settings
from app.database import get_session_factory
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run
from app.models.system_setting import SystemSetting
from app.services.builtin_examples import (
    CROSS_TASK_EXAMPLE_KEY,
    EXAMPLES,
    HELLO_PARAMETERS_KEY,
    seed_builtin_examples,
)
from app.services.operators.registry import registry
from app.worker import poll_once

from tests.rbac_helpers import create_local_user, login

NODE_ENV = {
    "NODE_LEVEL_CONCURRENCY": "1",
    "NODE_CANCEL_POLL_MS": "50",
    "CANCEL_KILL_GRACE_SECONDS": "1",
    "TIMEOUT_KILL_GRACE_SECONDS": "1",
    "NODE_LEASE_TTL_SECONDS": "60",
    "NODE_MAX_PARALLEL_PER_RUN": "4",
    "WORKER_NODE_SLOTS": "4",
    "NODE_MAX_PARALLEL_GLOBAL": "16",
    "NODE_DEFAULT_MAX_RETRIES": "0",
}


@pytest.fixture()
def node_env(monkeypatch):
    for key, value in NODE_ENV.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture()
def plugin_dir(monkeypatch):
    """Point the registry at the repository's read-only demo plugins."""
    plugins = Path(__file__).resolve().parents[2] / "plugins"
    monkeypatch.setenv("TASKOPS_PLUGINS_DIR", str(plugins))
    get_settings.cache_clear()
    registry.reset()
    try:
        yield
    finally:
        registry.reset()
        get_settings.cache_clear()


def _tasks(client) -> dict[str, dict]:
    response = client.get("/dags")
    assert response.status_code == 200, response.text
    return {row["name"]: row for row in response.json()}


def _example_tasks(client) -> dict[str, dict]:
    return {
        name: row
        for name, row in _tasks(client).items()
        if name in {spec.name for spec in EXAMPLES}
    }


def _run(client, dag_id: int, inputs: dict | None = None) -> int:
    body: dict = {"triggered_by": "ada"}
    if inputs is not None:
        body["inputs"] = inputs
    response = client.post(f"/dags/{dag_id}/trigger", json=body)
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def _drain(client, run_id: int, timeout: float = 90.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        body = client.get(f"/runs/{run_id}").json()
        if body["status"] in {"success", "failed", "cancelled"}:
            return body
        worked = poll_once()
        if not worked:
            time.sleep(0.1)
    raise AssertionError(f"run {run_id} did not finish: {body}")


def _attempt(client, run_id: int, node_id: str) -> dict:
    body = client.get(f"/runs/{run_id}").json()
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _log(client, run_id: int, node_id: str) -> str:
    row = _attempt(client, run_id, node_id)
    response = client.get(f"/runs/{run_id}/attempts/{row['id']}/log")
    assert response.status_code == 200, response.text
    return response.json()["content"]


def test_seed_creates_the_folder_and_twelve_published_examples(client):
    folders = {row["name"]: row for row in client.get("/folders").json()}
    assert "Examples" in folders
    assert folders["Examples"]["task_count"] == 12

    with get_session_factory()() as session:
        setting = session.get(SystemSetting, "show_builtin_examples")
        assert setting is not None and setting.value is True

    tasks = _example_tasks(client)
    assert set(tasks) == {spec.name for spec in EXAMPLES}
    for name, row in tasks.items():
        assert row["published"] is True, name
        versions = client.get(f"/dags/{row['id']}/versions").json()
        assert [version["version"] for version in versions] == [1]


def test_all_examples_pass_dry_run_validation(client, plugin_dir):
    tasks = _example_tasks(client)
    assert len(tasks) == 12
    for name, row in tasks.items():
        response = client.post(
            f"/dags/{row['id']}/dry-run",
            json={"triggered_by": "ada"},
        )
        assert response.status_code in (200, 201), (name, response.text)
        body = response.json()
        assert body["status"] == "success", (name, body)


def test_seed_is_idempotent_and_never_duplicates_a_renamed_example(client):
    before = len(_tasks(client))
    assert seed_builtin_examples() == 0
    assert len(_tasks(client)) == before

    first = _example_tasks(client)[EXAMPLES[0].name]
    renamed = client.patch(
        f"/dags/{first['id']}",
        json={"name": "My edited Hello Parameters", "concurrency": first["concurrency"]},
    )
    assert renamed.status_code == 200, renamed.text
    assert seed_builtin_examples() == 0
    tasks = _tasks(client)
    assert len(tasks) == before
    assert "My edited Hello Parameters" in tasks
    assert EXAMPLES[0].name not in tasks


def test_switch_hides_and_restores_examples_without_restart(client):
    assert client.get("/admin/settings/examples").json() == {"show_builtin_examples": True}
    first_example_id = _example_tasks(client)[EXAMPLES[0].name]["id"]

    hidden = client.patch(
        "/admin/settings/examples", json={"show_builtin_examples": False}
    )
    assert hidden.status_code == 200, hidden.text
    assert hidden.json() == {"show_builtin_examples": False}

    assert _example_tasks(client) == {}
    assert "Examples" not in {row["name"] for row in client.get("/folders").json()}
    dashboard = client.get("/dashboard/summary").json()
    assert not any(
        row["name"] in {spec.name for spec in EXAMPLES} for row in dashboard["tasks"]
    )
    assert dashboard["folders"] == []

    # The rows are hidden, not deleted: a direct detail read still works.
    assert client.get(f"/dags/{first_example_id}").status_code == 200

    shown = client.patch(
        "/admin/settings/examples", json={"show_builtin_examples": True}
    )
    assert shown.status_code == 200
    assert len(_example_tasks(client)) == 12
    assert "Examples" in {row["name"] for row in client.get("/folders").json()}


def test_non_admin_cannot_read_or_change_the_switch(client):
    create_local_user(client, "example-viewer", "secret")
    headers = login(client, "example-viewer", "secret")
    read = client.get("/admin/settings/examples", headers=headers)
    assert read.status_code == 403
    write = client.patch(
        "/admin/settings/examples",
        headers=headers,
        json={"show_builtin_examples": False},
    )
    assert write.status_code == 403


def test_hello_parameters_uses_the_input_form(client, node_env):
    tasks = _example_tasks(client)
    run_id = _run(
        client,
        tasks["01 Hello Parameters"]["id"],
        {"name": "Grace", "greeting": "Welcome", "repeat": 1, "excited": False},
    )
    body = _drain(client, run_id)
    assert body["status"] == "success", body
    log = _log(client, run_id, "render")
    assert "Welcome, Grace." in log
    assert f"run_id={run_id}" in log
    assert "dag=01 Hello Parameters" in log
    assert "ds=" in log


def test_xcom_etl_pipeline_passes_values_between_nodes(client, node_env):
    tasks = _example_tasks(client)
    task = tasks["02 XCom ETL Pipeline"]
    detail = client.get(f"/dags/{task['id']}")
    assert detail.status_code == 200, detail.text
    version_id = detail.json()["active_version_id"]
    version = client.get(f"/dags/{task['id']}/versions/{version_id}")
    assert version.status_code == 200, version.text
    nodes = {n["id"]: n for n in version.json()["definition"]["nodes"]}
    assert "echo 'XCOM {\"rows\": \"3\", \"source\": \"orders.csv\"}'" in nodes["extract"]["config"]["command"]
    assert "printf" not in nodes["extract"]["config"]["command"]
    run_id = _run(client, task["id"])
    body = _drain(client, run_id)
    assert body["status"] == "success", body
    assert "orders.csv normalized" in _log(client, run_id, "load")
    assert _attempt(client, run_id, "transform")["status"] == "success"
    xcom = client.get(f"/runs/{run_id}/xcom")
    assert xcom.status_code == 200, xcom.text
    by_node = {row["node_id"]: row["xcom"]["values"] for row in xcom.json()["attempts"] if row["node_id"]}
    assert by_node["extract"] == {"rows": "3", "source": "orders.csv"}
    assert by_node["load"] == {"loaded": "6"}


def test_fan_out_fan_in_waits_for_every_shard(client, node_env):
    tasks = _example_tasks(client)
    run_id = _run(client, tasks["03 Fan-out Fan-in"]["id"])
    body = _drain(client, run_id)
    assert body["status"] == "success", body
    for node_id in ("plan", "shard-a", "shard-b", "shard-c", "collect"):
        assert _attempt(client, run_id, node_id)["status"] == "success"
    assert "60 rows from three shards" in _log(client, run_id, "collect")


def test_branch_and_diamond_join_runs_both_lanes(client, node_env):
    tasks = _example_tasks(client)
    run_id = _run(
        client, tasks["04 Branch and Diamond Join"]["id"], {"lane": "both"}
    )
    body = _drain(client, run_id)
    assert body["status"] == "success", body
    assert _attempt(client, run_id, "left")["status"] == "success"
    assert _attempt(client, run_id, "right")["status"] == "success"
    assert _attempt(client, run_id, "join")["status"] == "success"


def test_partial_failure_still_runs_the_all_done_cleanup(client, node_env):
    tasks = _example_tasks(client)
    run_id = _run(client, tasks["05 Partial Failure and Cleanup"]["id"])
    body = _drain(client, run_id)
    assert body["status"] == "failed", body
    assert _attempt(client, run_id, "branch-a")["status"] == "failed"
    assert _attempt(client, run_id, "branch-b")["status"] == "success"
    assert _attempt(client, run_id, "cleanup")["status"] == "success"
    assert "Cleanup: runs even though Branch A failed" in _log(client, run_id, "cleanup")


def test_retry_and_context_reads_the_attempt_number(client, node_env):
    tasks = _example_tasks(client)
    run_id = _run(client, tasks["06 Retry and Context"]["id"])
    body = _drain(client, run_id)
    assert body["status"] == "success", body
    rows = [row for row in body["attempts"] if row["node_id"] == "flaky"]
    assert [row["retry_index"] for row in rows] == [0, 1]
    assert [row["status"] for row in rows] == ["failed", "success"]
    retried = client.get(f"/runs/{run_id}/attempts/{rows[1]['id']}/log").json()
    assert "Attempt 2" in retried["content"]


def test_shell_and_python_hybrid_passes_stdout_data(client, node_env):
    tasks = _example_tasks(client)
    run_id = _run(client, tasks["07 Shell and Python Hybrid"]["id"])
    body = _drain(client, run_id)
    assert body["status"] == "success", body
    assert "received 4 lines from the shell node" in _log(client, run_id, "python")


def test_retry_and_context_works_without_node_mode(client, monkeypatch):
    """The sequential executor still retries when NODE_LEVEL_CONCURRENCY=0.

    Node mode is the shipped default since RFC-1 PR #3, so this test pins the
    rollback flag explicitly. Example 06 must keep the same attempt rows,
    retry_index, logs, and taskops.get_context() contract on that path.
    """
    monkeypatch.setenv("NODE_LEVEL_CONCURRENCY", "0")
    get_settings.cache_clear()
    tasks = _example_tasks(client)
    run_id = _run(client, tasks["06 Retry and Context"]["id"])
    body = _drain(client, run_id)
    assert body["status"] == "success", body
    rows = [row for row in body["attempts"] if row["node_id"] == "flaky"]
    assert [row["retry_index"] for row in rows] == [0, 1]
    assert [row["status"] for row in rows] == ["failed", "success"]
    retried = client.get(f"/runs/{run_id}/attempts/{rows[1]['id']}/log").json()
    assert "Attempt 2" in retried["content"]


def test_custom_plugin_demo_runs_the_mounted_plugin(client, node_env, plugin_dir):
    tasks = _example_tasks(client)
    run_id = _run(client, tasks["08 Custom Plugin Demo"]["id"])
    body = _drain(client, run_id)
    assert body["status"] == "success", body
    log = _log(client, run_id, "report")
    assert "Hello from a custom operator" in log


@pytest.mark.parametrize(
    ("inputs", "expected_nodes"),
    [
        (
            {"proceed": True, "row_count": 25},
            {
                "gate": "success",
                "prepare": "success",
                "route": "success",
                "batch-path": "success",
                "light-path": "skipped",
                "join": "success",
                "audit-tail": "success",
            },
        ),
        (
            {"proceed": True, "row_count": 5},
            {
                "gate": "success",
                "prepare": "success",
                "route": "success",
                "batch-path": "skipped",
                "light-path": "success",
                "join": "success",
                "audit-tail": "success",
            },
        ),
        (
            {"proceed": False, "row_count": 25},
            {
                "gate": "success",
                "prepare": "skipped",
                "route": "skipped",
                "batch-path": "skipped",
                "light-path": "skipped",
                "join": "skipped",
                "audit-tail": "success",
            },
        ),
    ],
)
def test_branch_and_short_circuit_routes_and_skips(
    client, node_env, inputs, expected_nodes
):
    tasks = _example_tasks(client)
    run_id = _run(client, tasks["09 Branch and Short Circuit"]["id"], inputs)
    body = _drain(client, run_id)
    assert body["status"] == "success", body
    for node_id, expected_status in expected_nodes.items():
        assert _attempt(client, run_id, node_id)["status"] == expected_status, node_id
    assert "Audit tail executed (all_done)" in _log(client, run_id, "audit-tail")


def test_date_macros_and_file_archive_produces_zip_artifact(client, node_env):
    tasks = _example_tasks(client)
    run_id = _run(
        client,
        tasks["10 Date Macros and File Archive"]["id"],
        {"prefix": "sales-export"},
    )
    body = _drain(client, run_id)
    assert body["status"] == "success", body
    assert "Verified ZIP round-trip" in _log(client, run_id, "verify")

    listing = client.get(f"/runs/{run_id}/artifacts")
    assert listing.status_code == 200, listing.text
    items = listing.json()["artifacts"]
    zips = [item for item in items if item["path"].endswith(".zip")]
    assert len(zips) == 1, items
    zip_path = zips[0]["path"]
    assert zip_path.startswith("artifacts/sales-export-"), zip_path

    download = client.get(f"/runs/{run_id}/artifacts/{zip_path}")
    assert download.status_code == 200, download.text
    with zipfile.ZipFile(io.BytesIO(download.content)) as archive:
        names = set(archive.namelist())
    assert any(name.startswith("sales-export-") and name.endswith(".csv") for name in names)
    assert any(name.startswith("manifest-") and name.endswith(".json") for name in names)


def test_wait_and_python_sensor_reschedules_and_publishes_xcom(client, node_env):
    tasks = _example_tasks(client)
    run_id = _run(client, tasks["11 Wait and Python Sensor"]["id"])
    body = _drain(client, run_id)
    assert body["status"] == "success", body
    for node_id in ("brief-wait", "write-marker", "wait-marker", "finish"):
        assert _attempt(client, run_id, node_id)["status"] == "success", node_id
    log = _log(client, run_id, "finish")
    assert "Sensor confirmed marker=ready-" in log
    assert "ready=True" in log


def test_cross_task_orchestration_triggers_and_waits_for_child(client, node_env):
    tasks = _example_tasks(client)
    parent_run_id = _run(
        client,
        tasks["12 Cross-Task Orchestration"]["id"],
        {"callee_name": "Grace"},
    )
    body = _drain(client, parent_run_id)
    assert body["status"] == "success", body
    for node_id in ("trigger-child", "wait-child", "summarize"):
        assert _attempt(client, parent_run_id, node_id)["status"] == "success", node_id

    hello_id = tasks["01 Hello Parameters"]["id"]
    with get_session_factory()() as session:
        child = session.scalar(
            select(Run).where(
                Run.parent_run_id == parent_run_id,
                Run.dag_id == hello_id,
            )
        )
        assert child is not None
        child_id = child.id
    summary_log = _log(client, parent_run_id, "summarize")
    assert f"child_run_id={child_id}" in summary_log
    assert "status=success" in summary_log
    assert "Welcome, Grace!" in _log(client, child_id, "render")


def test_seed_skips_cross_task_example_when_prerequisite_is_missing(client, caplog):
    with get_session_factory()() as session:
        dag_ids = list(
            session.scalars(
                select(Dag.id).where(
                    Dag.example_key.in_((CROSS_TASK_EXAMPLE_KEY, HELLO_PARAMETERS_KEY))
                )
            ).all()
        )
        if dag_ids:
            session.execute(delete(DagVersion).where(DagVersion.dag_id.in_(dag_ids)))
            session.execute(delete(Dag).where(Dag.id.in_(dag_ids)))
        # Occupy the display name with a non-example DAG so seeding skips 01-hello-parameters.
        session.add(Dag(name="01 Hello Parameters", is_example=False, example_key=None))
        session.commit()

    caplog.clear()
    with caplog.at_level("WARNING", logger="task_orchestrator.builtin_examples"):
        created = seed_builtin_examples()

    assert created == 0
    with get_session_factory()() as session:
        cross_task = session.scalar(
            select(Dag).where(Dag.example_key == CROSS_TASK_EXAMPLE_KEY)
        )
        assert cross_task is None
    assert any(
        CROSS_TASK_EXAMPLE_KEY in record.getMessage()
        and HELLO_PARAMETERS_KEY in record.getMessage()
        for record in caplog.records
    )
