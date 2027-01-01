"""Run DAG visibility is an independent atomic permission.

Viewers and Runners read the run summary, inputs, artifacts, and output logs
without seeing the graph snapshot or node-level attempts. Node Runs requires its
own ``task.view_node_runs`` permission, independent from ``task.view_dag``.
"""

from __future__ import annotations

import json

from sqlalchemy import select

from app.database import get_session_factory
from app.models.access import RbacRole
from app.models.attempt import Attempt
from app.models.run import CLEAR_CONFIRM_TEXT
from app.models.system_setting import SystemSetting
from app.services.access import (
    ALL_PERMISSIONS,
    ATOMIC_PERMISSIONS,
    RBAC_ATOMIC_PERMISSIONS_VERSION,
    RBAC_ATOMIC_PERMISSIONS_VERSION_KEY,
    SYSTEM_ROLES,
    ensure_system_roles,
)
from app.services.job_claim import claim_queued_run
from app.services.logs import attempt_log_file
from app.services.run_files import run_directory
from tests.rbac_helpers import (
    create_folder,
    create_local_user,
    grant_task_acl,
    login,
    publish_task,
    role_id,
)

ISOLATION_DEF = {
    "nodes": [
        {
            "id": "secret_step",
            "display_name": "Confidential Node",
            "operator": "python",
            "config": {"code": "print('ok')"},
            "position": {"x": 40, "y": 80},
        },
        {
            "id": "after_step",
            "display_name": "Downstream Node",
            "operator": "bash",
            "config": {"command": "echo done"},
            "position": {"x": 320, "y": 80},
        },
    ],
    "edges": [{"source": "secret_step", "target": "after_step"}],
}


def _publish_graph(client, name: str, definition: dict = ISOLATION_DEF) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 2})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _trigger_with_files(client, dag_id: int) -> tuple[int, int]:
    triggered = client.post(f"/dags/{dag_id}/trigger", json={"inputs": {}})
    assert triggered.status_code == 201, triggered.text
    run_id = int(triggered.json()["id"])
    assert claim_queued_run(run_id) is not None
    finished = client.post(f"/runs/{run_id}/complete", json={"status": "failed"})
    assert finished.status_code == 200, finished.text
    session = get_session_factory()()
    try:
        attempt = session.scalar(
            select(Attempt)
            .where(Attempt.run_id == run_id)
            .order_by(Attempt.id.asc())
        )
        assert attempt is not None
        if attempt.node_id is None:
            attempt.node_id = "secret_step"
            session.commit()
        attempt_id = int(attempt.id)
    finally:
        session.close()
    log_path = attempt_log_file(dag_id, run_id, attempt_id)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_text(
        "[2026-12-30T08:00:00.000Z] INFO [USER] - USER_VISIBLE_OUTPUT\n"
        "[2026-12-30T08:00:01.000Z] ERROR - TECH_SECRET_TRACEBACK\n",
        encoding="utf-8",
    )
    directory = run_directory(dag_id, run_id)
    (directory / "report.csv").write_text("col1,col2\n1,2\n", encoding="utf-8")
    return run_id, attempt_id


def _user_with_role(client, username: str, dag_id: int, role_name: str) -> dict[str, str]:
    create_local_user(client, username)
    grant_task_acl(client, dag_id, username, role_name)
    return login(client, username)


def _assert_run_hidden(body: dict, text: str) -> None:
    assert "definition" not in body
    assert body["attempts"] == []
    assert "try_node_id" not in body
    assert isinstance(body["inputs"], list)
    assert body["status"]
    assert "triggered_by" in body
    assert "created_at" in body
    assert "can_view_technical_logs" in body
    assert "definition" not in text
    assert "Confidential Node" not in text
    assert "secret_step" not in text
    assert "python" not in text
    assert "attempts\":[{" not in text


def test_atomic_permission_defaults_and_marker(client) -> None:
    assert len(ATOMIC_PERMISSIONS) == 15
    assert len(ALL_PERMISSIONS) == 15
    assert "task.view_dag" in ATOMIC_PERMISSIONS
    assert "task.view_node_runs" in ATOMIC_PERMISSIONS
    assert "task.view_dag" not in SYSTEM_ROLES["Viewer"]
    assert "task.view_dag" not in SYSTEM_ROLES["Runner"]
    assert "task.view_dag" in SYSTEM_ROLES["Operator"]
    assert "task.view_dag" in SYSTEM_ROLES["Editor"]
    assert "task.view_node_runs" not in SYSTEM_ROLES["Viewer"]
    assert "task.view_node_runs" not in SYSTEM_ROLES["Runner"]
    assert "task.view_node_runs" in SYSTEM_ROLES["Operator"]
    assert "task.view_node_runs" in SYSTEM_ROLES["Editor"]

    roles = client.get("/roles")
    assert roles.status_code == 200, roles.text
    by_name = {row["name"]: row for row in roles.json()}
    for role_name, expected in (
        ("Viewer", False),
        ("Runner", False),
        ("Operator", True),
        ("Editor", True),
    ):
        assert ("task.view_dag" in by_name[role_name]["permissions"]) is expected
        assert ("task.view_node_runs" in by_name[role_name]["permissions"]) is expected
    assert "task.view_node_runs" in by_name["Operator"]["default_permissions"]
    assert "task.view_node_runs" in by_name["Editor"]["default_permissions"]

    session = get_session_factory()()
    try:
        marker = session.get(SystemSetting, RBAC_ATOMIC_PERMISSIONS_VERSION_KEY)
        assert marker is not None
        assert marker.value == RBAC_ATOMIC_PERMISSIONS_VERSION == 4
    finally:
        session.close()


def test_v2_to_v3_upgrade_preserves_customizations_and_backfills_custom_roles(client) -> None:
    session = get_session_factory()()
    try:
        marker = session.get(SystemSetting, RBAC_ATOMIC_PERMISSIONS_VERSION_KEY)
        assert marker is not None
        marker.value = 2
        roles = {
            row.name: row
            for row in session.scalars(select(RbacRole)).all()
        }
        old_viewer = ["task.view", "task.download_artifacts"]
        old_runner = ["task.view", "task.download_artifacts", "task.trigger"]
        roles["Viewer"].permissions = old_viewer
        roles["Operator"].permissions = [
            "task.view",
            "task.download_artifacts",
            "task.view_xcom",
            "task.clear",
        ]
        roles["Editor"].permissions = [
            perm
            for perm in SYSTEM_ROLES["Editor"]
            if perm not in {"task.view_dag", "task.view_node_runs"}
        ] + ["task.delete"]
        # Runner stays customized without view_dag even though it already reads logs.
        roles["Runner"].permissions = old_runner + ["task.view_logs"]

        for name, permissions in (
            ("Upgrade Clear", ["task.view", "task.clear"]),
            ("Upgrade Mark", ["task.view", "task.mark_success"]),
            ("Upgrade Edit", ["task.view", "task.edit"]),
            ("Upgrade Logs", ["task.view", "task.view_logs"]),
            ("Upgrade Viewer", ["task.view", "task.trigger"]),
        ):
            session.add(
                RbacRole(name=name, permissions=permissions, is_system=False)
            )
        session.commit()

        ensure_system_roles(session)
        session.commit()

        marker = session.get(SystemSetting, RBAC_ATOMIC_PERMISSIONS_VERSION_KEY)
        assert marker is not None and marker.value == 4

        session.expire_all()
        upgraded = {
            row.name: set(row.permissions)
            for row in session.scalars(select(RbacRole)).all()
        }
        assert upgraded["Viewer"] == set(old_viewer)
        assert upgraded["Runner"] == set(old_runner + ["task.view_logs"])
        assert "task.view_dag" not in upgraded["Runner"]
        assert "task.view_node_runs" not in upgraded["Runner"]
        assert upgraded["Operator"] == {
            "task.view",
            "task.view_dag",
            "task.view_node_runs",
            "task.download_artifacts",
            "task.view_xcom",
            "task.clear",
        }
        assert upgraded["Editor"] == set(SYSTEM_ROLES["Editor"]) | {"task.delete"}
        for name in ("Upgrade Clear", "Upgrade Mark", "Upgrade Edit", "Upgrade Logs"):
            assert "task.view_dag" in upgraded[name], name
            assert "task.view_node_runs" in upgraded[name], name
        assert "task.view_dag" not in upgraded["Upgrade Viewer"]
        assert "task.view_node_runs" not in upgraded["Upgrade Viewer"]

        # A second pass never clobbers a later admin edit.
        operator = session.scalar(select(RbacRole).where(RbacRole.name == "Operator"))
        assert operator is not None
        operator.permissions = sorted(set(operator.permissions) - {"task.view_dag"})
        session.commit()
        ensure_system_roles(session)
        session.commit()
        session.refresh(operator)
        assert "task.view_dag" not in operator.permissions
    finally:
        session.close()


def test_v3_to_v4_upgrade_backfills_view_node_runs_without_clobbering_custom_roles(client) -> None:
    session = get_session_factory()()
    try:
        marker = session.get(SystemSetting, RBAC_ATOMIC_PERMISSIONS_VERSION_KEY)
        assert marker is not None
        marker.value = 3
        roles = {row.name: row for row in session.scalars(select(RbacRole)).all()}
        roles["Viewer"].permissions = ["task.view", "task.view_logs"]
        roles["Runner"].permissions = ["task.view", "task.download_artifacts", "task.trigger"]
        roles["Operator"].permissions = ["task.view", "task.view_dag", "task.clear"]
        roles["Editor"].permissions = ["task.view", "task.edit", "task.delete"]

        custom_roles = {
            "V4 Dag Reader": ["task.view", "task.view_dag"],
            "V4 Clearer": ["task.view", "task.clear"],
            "V4 Marker": ["task.view", "task.mark_success"],
            "V4 Editor": ["task.view", "task.edit"],
            "V4 Log Reader": ["task.view", "task.view_logs"],
            "V4 Plain": ["task.view", "task.trigger"],
        }
        for name, permissions in custom_roles.items():
            session.add(RbacRole(name=name, permissions=permissions, is_system=False))
        session.commit()

        ensure_system_roles(session)
        session.commit()

        marker = session.get(SystemSetting, RBAC_ATOMIC_PERMISSIONS_VERSION_KEY)
        assert marker is not None and marker.value == 4
        session.expire_all()
        upgraded = {
            row.name: set(row.permissions)
            for row in session.scalars(select(RbacRole)).all()
        }
        # System roles: Operator and Editor gain the permission; existing
        # customizations survive. Viewer and Runner keep their saved sets.
        assert upgraded["Viewer"] == {"task.view", "task.view_logs"}
        assert upgraded["Runner"] == {
            "task.view",
            "task.download_artifacts",
            "task.trigger",
        }
        assert upgraded["Operator"] == {
            "task.view",
            "task.view_dag",
            "task.view_node_runs",
            "task.clear",
        }
        assert upgraded["Editor"] == {
            "task.view",
            "task.view_node_runs",
            "task.edit",
            "task.delete",
        }
        # Custom roles with any existing node/run workflow permission are
        # backfilled exactly once and keep their other choices.
        for name in ("V4 Dag Reader", "V4 Clearer", "V4 Marker", "V4 Editor", "V4 Log Reader"):
            assert upgraded[name] == set(custom_roles[name]) | {"task.view_node_runs"}
        assert upgraded["V4 Plain"] == {"task.view", "task.trigger"}

        # Later admin edits are never overwritten once the marker is v4.
        operator = session.scalar(select(RbacRole).where(RbacRole.name == "Operator"))
        assert operator is not None
        operator.permissions = sorted(set(operator.permissions) - {"task.view_node_runs"})
        session.commit()
        ensure_system_roles(session)
        session.commit()
        session.refresh(operator)
        assert "task.view_node_runs" not in operator.permissions
    finally:
        session.close()


def test_viewer_and_runner_get_run_summary_logs_and_artifacts_without_dag(client) -> None:
    dag_id = _publish_graph(client, "dag-permission-readers")
    run_id, attempt_id = _trigger_with_files(client, dag_id)

    viewer = _user_with_role(client, "dag-viewer", dag_id, "Viewer")
    runner = _user_with_role(client, "dag-runner", dag_id, "Runner")
    operator = _user_with_role(client, "dag-operator", dag_id, "Operator")

    for headers, username in ((viewer, "dag-viewer"), (runner, "dag-runner")):
        detail = client.get(f"/runs/{run_id}", headers=headers)
        assert detail.status_code == 200, detail.text
        body = detail.json()
        _assert_run_hidden(body, detail.text)
        assert "task.view_dag" not in body["permissions"]
        assert body["can_view_technical_logs"] is False

        # Run-level output logs and artifacts stay available.
        logs = client.get(f"/runs/{run_id}/logs", headers=headers, params={"view": "all"})
        assert logs.status_code == 200, logs.text
        assert logs.json()["view"] == "output"
        assert logs.json()["can_view_technical_logs"] is False
        assert "USER_VISIBLE_OUTPUT" in logs.text
        assert "TECH_SECRET_TRACEBACK" not in logs.text
        assert "Confidential Node" not in logs.text
        assert "secret_step" not in logs.text
        log_nodes = logs.json()["nodes"]
        assert len(log_nodes) == 1
        assert log_nodes[0]["label"] == "Run output"
        assert log_nodes[0]["operator_type"] is None
        ignored_node_filter = client.get(
            f"/runs/{run_id}/logs",
            headers=headers,
            params={"node_id": "secret_step"},
        )
        assert ignored_node_filter.status_code == 200

        artifacts = client.get(f"/runs/{run_id}/artifacts", headers=headers)
        assert artifacts.status_code == 200, artifacts.text
        assert [row["path"] for row in artifacts.json()["artifacts"]] == ["report.csv"]
        assert artifacts.json()["artifacts"][0]["producer_node_id"] is None
        assert artifacts.json()["artifacts"][0]["producer_node_name"] is None
        node_artifacts = client.get(
            f"/runs/{run_id}/artifacts",
            headers=headers,
            params={"node_id": "secret_step"},
        )
        assert node_artifacts.status_code == 403

        node_runs = client.get("/node-runs", headers=headers)
        assert node_runs.status_code == 200, node_runs.text
        assert node_runs.json()["items"] == []
        assert node_runs.json()["total"] == 0

        forbidden_filter = client.get(
            "/node-runs", headers=headers, params={"dag_id": dag_id}
        )
        assert forbidden_filter.status_code == 403

        input_schema = client.get(
            f"/dags/{dag_id}/input-schema",
            headers=headers,
            params={"node_id": "secret_step"},
        )
        assert input_schema.status_code == 403

    # Runner may trigger, but the trigger response must not leak the graph.
    triggered = client.post(f"/dags/{dag_id}/trigger", headers=runner, json={})
    assert triggered.status_code == 201, triggered.text
    _assert_run_hidden(triggered.json(), triggered.text)

    # Operator keeps the full DAG and Node Runs view.
    op_detail = client.get(f"/runs/{run_id}", headers=operator)
    assert op_detail.status_code == 200, op_detail.text
    op_body = op_detail.json()
    assert op_body["definition"]["nodes"]
    assert any(row["node_id"] == "secret_step" for row in op_body["attempts"])
    assert "task.view_dag" in op_body["permissions"]

    op_nodes = client.get("/node-runs", headers=operator, params={"dag_id": dag_id})
    assert op_nodes.status_code == 200, op_nodes.text
    assert op_nodes.json()["total"] >= 1
    assert any(row["node_id"] == "secret_step" for row in op_nodes.json()["items"])

    op_artifacts = client.get(
        f"/runs/{run_id}/artifacts",
        headers=operator,
        params={"node_id": "secret_step"},
    )
    assert op_artifacts.status_code == 200
    op_schema = client.get(
        f"/dags/{dag_id}/input-schema",
        headers=operator,
        params={"node_id": "secret_step"},
    )
    assert op_schema.status_code == 200, op_schema.text

    # The Viewer cannot trigger.
    assert (
        client.post(f"/dags/{dag_id}/trigger", headers=viewer, json={}).status_code
        == 403
    )
    # The attempt log endpoint still requires task.view and remains filtered.
    attempt_log = client.get(
        f"/runs/{run_id}/attempts/{attempt_id}/log", headers=viewer
    )
    assert attempt_log.status_code == 200
    assert "USER_VISIBLE_OUTPUT" in attempt_log.json()["content"]
    assert "TECH_SECRET_TRACEBACK" not in attempt_log.json()["content"]


def test_mixed_permissions_only_list_node_runs_from_tasks_with_view_dag(client) -> None:
    task_a = _publish_graph(client, "dag-permission-task-a")
    task_b = _publish_graph(client, "dag-permission-task-b")
    run_a, _ = _trigger_with_files(client, task_a)
    run_b, _ = _trigger_with_files(client, task_b)

    mixed = _user_with_role(client, "dag-mixed", task_a, "Operator")
    grant_task_acl(client, task_b, "dag-mixed", "Runner")

    listed = client.get("/node-runs", headers=mixed)
    assert listed.status_code == 200, listed.text
    body = listed.json()
    assert body["total"] >= 1
    dag_ids = {row["dag_id"] for row in body["items"]}
    assert dag_ids == {task_a}

    filtered_a = client.get("/node-runs", headers=mixed, params={"dag_id": task_a})
    assert filtered_a.status_code == 200
    assert all(row["dag_id"] == task_a for row in filtered_a.json()["items"])

    filtered_b = client.get("/node-runs", headers=mixed, params={"dag_id": task_b})
    assert filtered_b.status_code == 403

    detail_a = client.get(f"/runs/{run_a}", headers=mixed)
    assert detail_a.status_code == 200
    assert detail_a.json()["definition"]["nodes"]

    detail_b = client.get(f"/runs/{run_b}", headers=mixed)
    assert detail_b.status_code == 200
    _assert_run_hidden(detail_b.json(), detail_b.text)

    logs_b = client.get(f"/runs/{run_b}/logs", headers=mixed)
    assert logs_b.status_code == 200
    assert "USER_VISIBLE_OUTPUT" in logs_b.text
    artifacts_b = client.get(f"/runs/{run_b}/artifacts", headers=mixed)
    assert artifacts_b.status_code == 200
    assert [row["path"] for row in artifacts_b.json()["artifacts"]] == ["report.csv"]

    # Triggering task B as Runner returns a node-free payload; task A as
    # Operator still keeps its snapshot.
    trig_b = client.post(f"/dags/{task_b}/trigger", headers=mixed, json={})
    assert trig_b.status_code == 201, trig_b.text
    _assert_run_hidden(trig_b.json(), trig_b.text)
    trig_a = client.post(f"/dags/{task_a}/trigger", headers=mixed, json={})
    assert trig_a.status_code == 201, trig_a.text
    assert trig_a.json()["definition"]["nodes"]


def test_toggling_runner_view_dag_and_view_node_runs_are_independent_live(client) -> None:
    dag_id = _publish_graph(client, "dag-permission-live-toggle")
    run_id, _ = _trigger_with_files(client, dag_id)
    runner = _user_with_role(client, "dag-live-runner", dag_id, "Runner")
    runner_role_id = role_id(client, "Runner")

    hidden = client.get(f"/runs/{run_id}", headers=runner)
    assert hidden.status_code == 200
    _assert_run_hidden(hidden.json(), hidden.text)
    assert client.get("/node-runs", headers=runner).json()["total"] == 0

    # task.view_dag alone shows the DAG on the run page but never unlocks
    # Node Runs: unspecified lists stay empty and a named task returns 403.
    enabled_dag = client.patch(
        f"/roles/{runner_role_id}",
        json={
            "permissions": sorted(
                set(SYSTEM_ROLES["Runner"]) | {"task.view_dag"}
            )
        },
    )
    assert enabled_dag.status_code == 200, enabled_dag.text
    visible = client.get(f"/runs/{run_id}", headers=runner)
    assert visible.status_code == 200, visible.text
    assert visible.json()["definition"]["nodes"]
    assert visible.json()["attempts"]
    listed_without_node_runs = client.get("/node-runs", headers=runner)
    assert listed_without_node_runs.status_code == 200
    assert listed_without_node_runs.json()["total"] == 0
    assert (
        client.get("/node-runs", headers=runner, params={"dag_id": dag_id}).status_code
        == 403
    )

    # Adding task.view_node_runs unlocks Node Runs while the DAG stays visible.
    enabled_both = client.patch(
        f"/roles/{runner_role_id}",
        json={
            "permissions": sorted(
                set(SYSTEM_ROLES["Runner"]) | {"task.view_dag", "task.view_node_runs"}
            )
        },
    )
    assert enabled_both.status_code == 200, enabled_both.text
    listed_both = client.get("/node-runs", headers=runner)
    assert listed_both.status_code == 200
    assert listed_both.json()["total"] >= 1
    assert any(row["dag_id"] == dag_id for row in listed_both.json()["items"])

    # task.view_node_runs alone keeps Node Runs and its node data available,
    # while the single-run detail hides the DAG graph again.
    enabled_nodes_only = client.patch(
        f"/roles/{runner_role_id}",
        json={
            "permissions": sorted(
                set(SYSTEM_ROLES["Runner"]) | {"task.view_node_runs"}
            )
        },
    )
    assert enabled_nodes_only.status_code == 200, enabled_nodes_only.text
    nodes_only_detail = client.get(f"/runs/{run_id}", headers=runner)
    assert nodes_only_detail.status_code == 200, nodes_only_detail.text
    _assert_run_hidden(nodes_only_detail.json(), nodes_only_detail.text)
    listed_nodes_only = client.get("/node-runs", headers=runner)
    assert listed_nodes_only.status_code == 200
    assert listed_nodes_only.json()["total"] >= 1
    assert any(row["node_id"] == "secret_step" for row in listed_nodes_only.json()["items"])

    reset = client.post(f"/roles/{runner_role_id}/reset")
    assert reset.status_code == 200, reset.text
    hidden_again = client.get(f"/runs/{run_id}", headers=runner)
    assert hidden_again.status_code == 200
    _assert_run_hidden(hidden_again.json(), hidden_again.text)
    assert client.get("/node-runs", headers=runner).json()["total"] == 0


def test_api_client_never_receives_graph_even_with_view_dag_role(client) -> None:
    dag_id = _publish_graph(client, "dag-permission-service-client")
    role = client.post(
        "/roles",
        json={
            "name": "Integration DAG Reader",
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
            "name": "dag-permission-client",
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
    headers = {"Authorization": f"Bearer {exchanged.json()['access_token']}"}
    version_id = client.get(f"/dags/{dag_id}/versions").json()[0]["id"]
    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": version_id},
    )
    assert triggered.status_code == 201, triggered.text
    triggered_body = triggered.json()
    assert "definition" not in triggered_body
    assert "try_node_id" not in triggered_body
    assert all(
        attempt["node_id"] is None and attempt["operator"] is None
        for attempt in triggered_body["attempts"]
    )
    assert "secret_step" not in triggered.text
    run_id = int(triggered_body["id"])
    detail = client.get(f"/runs/{run_id}", headers=headers)
    assert detail.status_code == 200, detail.text
    detail_body = detail.json()
    assert "definition" not in detail_body
    assert "try_node_id" not in detail_body
    assert all(
        attempt["node_id"] is None and attempt["operator"] is None
        for attempt in detail_body["attempts"]
    )
    assert "Confidential Node" not in detail.text
    assert "secret_step" not in detail.text
    # Node Runs remains human-only for API clients.
    assert client.get("/node-runs", headers=headers).status_code == 403


def _create_role(client, name: str, permissions: list[str]) -> int:
    created = client.post("/roles", json={"name": name, "permissions": permissions})
    assert created.status_code == 201, created.text
    return int(created.json()["id"])


def _service_headers(client, name: str, dag_ids: list[int], role_id_value: int) -> dict[str, str]:
    created = client.post(
        "/service-accounts",
        json={"name": name, "dag_ids": dag_ids, "role_id": role_id_value},
    )
    assert created.status_code == 201, created.text
    account = created.json()
    exchanged = client.post(
        "/auth/token",
        json={
            "client_id": account["client_id"],
            "client_secret": account["client_secret"],
        },
    )
    assert exchanged.status_code == 200, exchanged.text
    return {"Authorization": f"Bearer {exchanged.json()['access_token']}"}


def _write_report_log(dag_id: int, run_id: int, attempt_id: int) -> None:
    log_path = attempt_log_file(dag_id, run_id, attempt_id)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_text(
        "[2026-12-30T08:00:00.000Z] INFO - started python\n"
        "[2026-12-30T08:00:00.100Z] INFO - operator python node secret_step\n"
        "[2026-12-30T08:00:00.200Z] INFO - running python: inline interpreter\n"
        "[2026-12-30T08:00:00.300Z] INFO [USER] - QA215_USER_OUTPUT\n"
        "[2026-12-30T08:00:00.400Z] INFO - operator bash node after_step\n"
        "[2026-12-30T08:00:00.500Z] INFO - running bash: echo QA215A_AFTER_STEP_USER_OUTPUT; true\n"
        "[2026-12-30T08:00:00.600Z] INFO - bash exited with code 0: QA215A_AFTER_STEP_USER_OUTPUT\n"
        "[2026-12-30T08:00:00.700Z] ERROR - SAFE_TECHNICAL_DETAIL\n"
        "[2026-12-30T08:00:00.800Z] ERROR - File \"/srv/app/logs/17/12/34.log\" missing\n"
        "[2026-12-30T08:00:00.900Z] ERROR - failure on secret_step: boom\n",
        encoding="utf-8",
    )


def test_no_view_dag_with_view_logs_sanitizes_technical_logs(client) -> None:
    dag_id = _publish_graph(client, "dag-permission-logs-no-dag")
    run_id, attempt_id = _trigger_with_files(client, dag_id)
    _write_report_log(dag_id, run_id, attempt_id)

    _create_role(
        client,
        "Logs Without Dag",
        ["task.view", "task.view_logs"],
    )
    logs_reader = _user_with_role(client, "dag-logs-reader", dag_id, "Logs Without Dag")
    operator = _user_with_role(client, "dag-logs-operator", dag_id, "Operator")

    logs = client.get(
        f"/runs/{run_id}/logs", headers=logs_reader, params={"view": "all"}
    )
    assert logs.status_code == 200, logs.text
    body = logs.json()
    assert body["view"] == "all"
    assert body["can_view_technical_logs"] is True
    assert "QA215_USER_OUTPUT" in logs.text
    assert "SAFE_TECHNICAL_DETAIL" in logs.text
    for leaked in (
        "secret_step",
        "after_step",
        "Confidential Node",
        "operator python",
        "operator bash",
        "running bash",
        "running python",
        "QA215A_AFTER_STEP_USER_OUTPUT",
        "/srv/app/logs",
        "File \"/",
        "bash exited with code",
        "started python",
    ):
        assert leaked not in logs.text, leaked
    assert len(body["nodes"]) == 1
    assert body["nodes"][0]["label"] == "Run output"
    assert body["nodes"][0]["operator_type"] is None

    attempt = client.get(
        f"/runs/{run_id}/attempts/{attempt_id}/log",
        headers=logs_reader,
        params={"view": "all"},
    )
    assert attempt.status_code == 200, attempt.text
    assert attempt.json()["view"] == "all"
    assert "QA215_USER_OUTPUT" in attempt.text
    assert "SAFE_TECHNICAL_DETAIL" in attempt.text
    assert attempt.json()["log_path"] is None
    for leaked in (
        "secret_step",
        "after_step",
        "operator python",
        "operator bash",
        "running bash",
        "QA215A_AFTER_STEP_USER_OUTPUT",
        "/srv/app/logs",
    ):
        assert leaked not in attempt.text, leaked

    download = client.get(
        f"/runs/{run_id}/attempts/{attempt_id}/log",
        headers=logs_reader,
        params={"download": "true", "view": "all"},
    )
    assert download.status_code == 200
    assert "QA215_USER_OUTPUT" in download.text
    assert "SAFE_TECHNICAL_DETAIL" in download.text
    for leaked in (
        "secret_step",
        "after_step",
        "operator python",
        "operator bash",
        "running bash",
        "QA215A_AFTER_STEP_USER_OUTPUT",
        "/srv/app/logs",
    ):
        assert leaked not in download.text, leaked

    # An Operator with task.view_dag keeps the full technical detail.
    op_logs = client.get(
        f"/runs/{run_id}/logs", headers=operator, params={"view": "all"}
    )
    assert op_logs.status_code == 200, op_logs.text
    assert "operator python node secret_step" in op_logs.text
    assert "running bash: echo QA215A_AFTER_STEP_USER_OUTPUT" in op_logs.text
    op_attempt = client.get(
        f"/runs/{run_id}/attempts/{attempt_id}/log",
        headers=operator,
        params={"view": "all"},
    )
    assert op_attempt.status_code == 200
    assert "operator python node secret_step" in op_attempt.json()["content"]


def test_no_view_dag_hides_try_node_id_in_debug_lists(client) -> None:
    dag_id = _publish_graph(client, "dag-permission-debug-lists")
    tried = client.post(
        f"/dags/{dag_id}/try-run",
        json={"node_id": "secret_step", "definition": ISOLATION_DEF},
    )
    assert tried.status_code == 201, tried.text
    tried_body = tried.json()
    assert tried_body["try_node_id"] == "secret_step"
    debug_run_id = int(tried_body["id"])

    runner = _user_with_role(client, "dag-debug-runner", dag_id, "Runner")
    operator = _user_with_role(client, "dag-debug-operator", dag_id, "Operator")

    runner_debug = client.get(
        f"/dags/{dag_id}/debug-runs", headers=runner, params={"limit": 50}
    )
    assert runner_debug.status_code == 200, runner_debug.text
    rows = runner_debug.json()["items"]
    assert any(row["id"] == debug_run_id for row in rows)
    target = next(row for row in rows if row["id"] == debug_run_id)
    assert target["try_node_id"] is None
    assert "secret_step" not in runner_debug.text

    runner_global = client.get(
        "/runs", headers=runner, params={"kind": "debug", "limit": 50}
    )
    assert runner_global.status_code == 200, runner_global.text
    target = next(
        row for row in runner_global.json()["items"] if row["id"] == debug_run_id
    )
    assert target["try_node_id"] is None
    assert "secret_step" not in runner_global.text

    runner_detail = client.get(f"/runs/{debug_run_id}", headers=runner)
    assert runner_detail.status_code == 200, runner_detail.text
    assert "try_node_id" not in runner_detail.json()
    assert "secret_step" not in runner_detail.text

    operator_debug = client.get(f"/dags/{dag_id}/debug-runs", headers=operator)
    assert operator_debug.status_code == 200
    op_target = next(
        row for row in operator_debug.json()["items"] if row["id"] == debug_run_id
    )
    assert op_target["try_node_id"] == "secret_step"


def test_self_read_audits_strip_node_identifiers_without_view_dag(client) -> None:
    task_a = _publish_graph(client, "dag-permission-audit-a")
    task_b = _publish_graph(client, "dag-permission-audit-b")
    _create_role(
        client,
        "Audit Ops No Dag",
        [
            "task.view",
            "task.edit",
            "task.trigger",
            "task.clear",
            "task.mark_success",
        ],
    )
    create_local_user(client, "dag-audit-mixed")
    grant_task_acl(client, task_a, "dag-audit-mixed", "Operator")
    grant_task_acl(client, task_b, "dag-audit-mixed", "Audit Ops No Dag")
    user_headers = login(client, "dag-audit-mixed")

    clear_a, _ = _trigger_with_files(client, task_a)
    mark_a, _ = _trigger_with_files(client, task_a)
    clear_b, _ = _trigger_with_files(client, task_b)
    mark_b, _ = _trigger_with_files(client, task_b)
    for run_id in (clear_a, clear_b):
        cleared = client.post(
            f"/runs/{run_id}/clear",
            headers=user_headers,
            json={
                "confirm_text": CLEAR_CONFIRM_TEXT,
                "node_id": "secret_step",
                "cascade": True,
            },
        )
        assert cleared.status_code == 200, cleared.text
    for run_id in (mark_a, mark_b):
        marked = client.post(f"/runs/{run_id}/mark-success", headers=user_headers)
        assert marked.status_code == 200, marked.text
        node_marked = client.post(
            f"/runs/{run_id}/nodes/secret_step/mark-success", headers=user_headers
        )
        assert node_marked.status_code == 200, node_marked.text
    tried_b = client.post(
        f"/dags/{task_b}/try-run",
        headers=user_headers,
        json={"node_id": "secret_step", "definition": ISOLATION_DEF},
    )
    assert tried_b.status_code == 201, tried_b.text

    audits = client.get("/audits", headers=user_headers, params={"limit": 100})
    assert audits.status_code == 200, audits.text
    rows = audits.json()["items"]
    assert rows
    serialized = json.dumps(rows)

    clear_rows = {
        int(row["resource_id"]): row
        for row in rows
        if row["action"] == "clear" and row["resource_type"] == "run"
    }
    mark_rows = [
        row
        for row in rows
        if row["action"] == "mark_success" and row["resource_type"] == "run"
    ]
    run_marks = {
        int(row["resource_id"]): row
        for row in mark_rows
        if row["detail"].get("scope") == "run"
    }
    node_marks = {
        int(row["resource_id"]): row
        for row in mark_rows
        if row["detail"].get("scope") == "node"
    }
    # Task A grants task.view_dag (Operator): node detail stays.
    assert clear_rows[clear_a]["detail"]["node_ids"]
    assert "secret_step" in clear_rows[clear_a]["detail"]["node_ids"]
    assert node_marks[mark_a]["detail"]["node_id"] == "secret_step"
    assert "secret_step" in node_marks[mark_a]["detail"]["node_id"]
    assert run_marks[mark_a]["detail"]["scope"] == "run"
    # Task B has no task.view_dag: every node identifier is stripped, while
    # unrelated run fields stay readable.
    detail_b = clear_rows[clear_b]["detail"]
    assert "node_id" not in detail_b
    assert "node_ids" not in detail_b
    assert detail_b["cascade"] is True
    assert detail_b["previous_status"]
    run_mark_b = run_marks[mark_b]["detail"]
    assert "marked_node_ids" not in run_mark_b
    assert "dispatched_node_ids" not in run_mark_b
    assert run_mark_b["scope"] == "run"
    node_mark_b = node_marks[mark_b]["detail"]
    assert "node_id" not in node_mark_b
    assert node_mark_b["scope"] == "node"
    try_rows = [
        row
        for row in rows
        if row["action"] == "trigger" and row["resource_id"] == str(tried_b.json()["id"])
    ]
    assert try_rows
    assert "node_id" not in try_rows[0]["detail"]
    assert "try_node_id" not in try_rows[0]["detail"]
    allowed_resource_ids = {str(clear_a), str(mark_a)}
    # No node id from task B leaks through any of the caller's audit rows,
    # while task A's allowed node detail remains present.
    assert "secret_step" not in json.dumps(
        [row for row in rows if row["resource_id"] not in allowed_resource_ids]
    )
    assert "secret_step" in serialized

    # Global Admin still receives the full detail for task B.
    admin_audits = client.get("/audits", params={"limit": 100})
    assert admin_audits.status_code == 200
    admin_clear_b = next(
        row
        for row in admin_audits.json()["items"]
        if row["action"] == "clear" and row["resource_id"] == str(clear_b)
    )
    assert "secret_step" in admin_clear_b["detail"]["node_ids"]

    # Granted task.view_dag on task B, the same user's audit detail returns.
    _create_role(client, "Audit Dag Reader", ["task.view", "task.view_dag"])
    grant_task_acl(client, task_b, "dag-audit-mixed", "Audit Dag Reader")
    granted = client.get("/audits", headers=user_headers, params={"limit": 100})
    assert granted.status_code == 200
    granted_clear_b = next(
        row
        for row in granted.json()["items"]
        if row["action"] == "clear" and row["resource_id"] == str(clear_b)
    )
    assert "secret_step" in granted_clear_b["detail"]["node_ids"]


def test_version_definition_endpoints_require_view_dag_or_edit(client) -> None:
    dag_id = _publish_graph(
        client,
        "dag-permission-versions",
        {
            "nodes": [
                {
                    "id": "secret_step",
                    "display_name": "Confidential Node",
                    "operator": "python",
                    "config": {"code": "print('QA215_SECRET_CODE')"},
                },
                {
                    "id": "after_step",
                    "display_name": "Downstream Node",
                    "operator": "bash",
                    "config": {"command": "echo QA215_SECRET_COMMAND"},
                },
            ],
            "edges": [{"source": "secret_step", "target": "after_step"}],
        },
    )
    version_rows = client.get(f"/dags/{dag_id}/versions").json()
    version_id = int(version_rows[0]["id"])
    saved = client.put(
        f"/dags/{dag_id}/draft",
        json={"definition": ISOLATION_DEF},
    )
    assert saved.status_code == 200, saved.text

    viewer = _user_with_role(client, "dag-version-viewer", dag_id, "Viewer")
    viewer_list = client.get(f"/dags/{dag_id}/versions", headers=viewer)
    assert viewer_list.status_code == 200, viewer_list.text
    assert isinstance(viewer_list.json(), list) and viewer_list.json()
    assert all("definition" not in row for row in viewer_list.json())
    assert {"id", "version", "is_active", "archived", "created_at"} <= set(
        viewer_list.json()[0]
    )
    for leaked in ("secret_step", "after_step", "QA215_SECRET_CODE", "definition"):
        assert leaked not in viewer_list.text, leaked

    viewer_detail = client.get(
        f"/dags/{dag_id}/versions/{version_id}", headers=viewer
    )
    assert viewer_detail.status_code == 200, viewer_detail.text
    detail_body = viewer_detail.json()
    assert "definition" not in detail_body
    assert detail_body["id"] == version_id
    assert detail_body["version"] == 1
    assert "is_active" in detail_body and "archived" in detail_body
    assert "secret_step" not in viewer_detail.text
    assert "QA215_SECRET_CODE" not in viewer_detail.text

    viewer_draft = client.get(f"/dags/{dag_id}/draft", headers=viewer)
    assert viewer_draft.status_code == 200
    assert "definition" not in viewer_draft.json()
    assert "secret_step" not in viewer_draft.text

    assert client.get(f"/dags/{dag_id}/export", headers=viewer).status_code == 403
    assert (
        client.post(
            f"/dags/{dag_id}/clone",
            headers=viewer,
            json={"name": "Viewer Clone", "source": "active"},
        ).status_code
        == 403
    )

    # task.edit without task.view_dag keeps Design and export working.
    edit_role = client.post(
        "/roles",
        json={"name": "Editor Without Dag", "permissions": ["task.view", "task.edit"]},
    )
    assert edit_role.status_code == 201, edit_role.text
    editor = _user_with_role(client, "dag-version-editor-no-dag", dag_id, "Editor Without Dag")
    editor_list = client.get(f"/dags/{dag_id}/versions", headers=editor)
    assert editor_list.status_code == 200
    assert isinstance(editor_list.json()[0].get("definition"), dict)
    editor_detail = client.get(
        f"/dags/{dag_id}/versions/{version_id}", headers=editor
    )
    assert editor_detail.status_code == 200
    assert isinstance(editor_detail.json().get("definition"), dict)
    editor_draft = client.get(f"/dags/{dag_id}/draft", headers=editor)
    assert editor_draft.status_code == 200
    assert isinstance(editor_draft.json().get("definition"), dict)
    editor_export = client.get(f"/dags/{dag_id}/export", headers=editor)
    assert editor_export.status_code == 200, editor_export.text
    assert isinstance(editor_export.json().get("definition"), dict)

    # task.view_dag without task.edit can read definitions but not write.
    _create_role(client, "Dag Reader No Edit", ["task.view", "task.view_dag"])
    reader = _user_with_role(client, "dag-version-reader", dag_id, "Dag Reader No Edit")
    reader_list = client.get(f"/dags/{dag_id}/versions", headers=reader)
    assert reader_list.status_code == 200
    assert isinstance(reader_list.json()[0].get("definition"), dict)
    reader_detail = client.get(
        f"/dags/{dag_id}/versions/{version_id}", headers=reader
    )
    assert reader_detail.status_code == 200
    assert isinstance(reader_detail.json().get("definition"), dict)
    reader_draft = client.get(f"/dags/{dag_id}/draft", headers=reader)
    assert reader_draft.status_code == 200
    assert isinstance(reader_draft.json().get("definition"), dict)
    assert "workdir_root" not in reader_draft.json()
    reader_export = client.get(f"/dags/{dag_id}/export", headers=reader)
    assert reader_export.status_code == 200, reader_export.text
    assert isinstance(reader_export.json().get("definition"), dict)

    # Mixed permissions: view_dag on A only.
    other_dag = _publish_graph(client, "dag-permission-versions-other")
    create_local_user(client, "dag-version-mixed")
    grant_task_acl(client, dag_id, "dag-version-mixed", "Operator")
    grant_task_acl(client, other_dag, "dag-version-mixed", "Viewer")
    mixed = login(client, "dag-version-mixed")
    mixed_a = client.get(f"/dags/{dag_id}/versions", headers=mixed)
    mixed_b = client.get(f"/dags/{other_dag}/versions", headers=mixed)
    assert mixed_a.status_code == 200 and mixed_a.json()[0].get("definition")
    assert mixed_b.status_code == 200 and "definition" not in mixed_b.json()[0]
    other_version = int(mixed_b.json()[0]["id"])
    mixed_b_detail = client.get(
        f"/dags/{other_dag}/versions/{other_version}", headers=mixed
    )
    assert mixed_b_detail.status_code == 200
    assert "definition" not in mixed_b_detail.json()

    # Service accounts keep their existing no-definition boundary.
    client_role = _create_role(
        client,
        "Version Client Role",
        ["task.view", "task.view_dag", "task.trigger", "task.download_artifacts"],
    )
    service = _service_headers(client, "version-client", [dag_id], client_role)
    service_versions = client.get(f"/dags/{dag_id}/versions", headers=service)
    assert service_versions.status_code == 200, service_versions.text
    assert all("definition" not in row for row in service_versions.json())
    assert client.get(f"/dags/{dag_id}/export", headers=service).status_code == 403
    assert (
        client.get(f"/dags/{dag_id}/versions/{version_id}", headers=service).status_code
        == 403
    )
