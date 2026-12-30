"""Run DAG visibility is an independent atomic permission.

Viewers and Runners read the run summary, inputs, artifacts, and output logs
without seeing the graph snapshot or node-level attempts. Node Runs only lists
tasks where the caller effectively holds ``task.view_dag``.
"""

from __future__ import annotations

from sqlalchemy import select

from app.database import get_session_factory
from app.models.access import RbacRole
from app.models.attempt import Attempt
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
    assert len(ATOMIC_PERMISSIONS) == 14
    assert len(ALL_PERMISSIONS) == 14
    assert "task.view_dag" in ATOMIC_PERMISSIONS
    assert "task.view_dag" not in SYSTEM_ROLES["Viewer"]
    assert "task.view_dag" not in SYSTEM_ROLES["Runner"]
    assert "task.view_dag" in SYSTEM_ROLES["Operator"]
    assert "task.view_dag" in SYSTEM_ROLES["Editor"]

    roles = client.get("/roles")
    assert roles.status_code == 200, roles.text
    by_name = {row["name"]: row for row in roles.json()}
    assert "task.view_dag" not in by_name["Viewer"]["permissions"]
    assert "task.view_dag" not in by_name["Runner"]["permissions"]
    assert "task.view_dag" in by_name["Operator"]["permissions"]
    assert "task.view_dag" in by_name["Operator"]["default_permissions"]
    assert "task.view_dag" in by_name["Editor"]["permissions"]

    session = get_session_factory()()
    try:
        marker = session.get(SystemSetting, RBAC_ATOMIC_PERMISSIONS_VERSION_KEY)
        assert marker is not None
        assert marker.value == RBAC_ATOMIC_PERMISSIONS_VERSION == 3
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
            if perm != "task.view_dag"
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
        assert marker is not None and marker.value == 3

        session.expire_all()
        upgraded = {
            row.name: set(row.permissions)
            for row in session.scalars(select(RbacRole)).all()
        }
        assert upgraded["Viewer"] == set(old_viewer)
        assert upgraded["Runner"] == set(old_runner + ["task.view_logs"])
        assert "task.view_dag" not in upgraded["Runner"]
        assert upgraded["Operator"] == {
            "task.view",
            "task.view_dag",
            "task.download_artifacts",
            "task.view_xcom",
            "task.clear",
        }
        assert upgraded["Editor"] == set(SYSTEM_ROLES["Editor"]) | {"task.delete"}
        for name in ("Upgrade Clear", "Upgrade Mark", "Upgrade Edit", "Upgrade Logs"):
            assert "task.view_dag" in upgraded[name], name
        assert "task.view_dag" not in upgraded["Upgrade Viewer"]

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


def test_toggling_runner_view_dag_applies_on_next_request_without_relogin(client) -> None:
    dag_id = _publish_graph(client, "dag-permission-live-toggle")
    run_id, _ = _trigger_with_files(client, dag_id)
    runner = _user_with_role(client, "dag-live-runner", dag_id, "Runner")
    runner_role_id = role_id(client, "Runner")

    hidden = client.get(f"/runs/{run_id}", headers=runner)
    assert hidden.status_code == 200
    _assert_run_hidden(hidden.json(), hidden.text)
    assert client.get("/node-runs", headers=runner).json()["total"] == 0

    enabled = client.patch(
        f"/roles/{runner_role_id}",
        json={
            "permissions": sorted(
                set(SYSTEM_ROLES["Runner"]) | {"task.view_dag"}
            )
        },
    )
    assert enabled.status_code == 200, enabled.text

    visible = client.get(f"/runs/{run_id}", headers=runner)
    assert visible.status_code == 200, visible.text
    assert visible.json()["definition"]["nodes"]
    assert visible.json()["attempts"]
    listed = client.get("/node-runs", headers=runner)
    assert listed.status_code == 200
    assert listed.json()["total"] >= 1
    assert any(row["dag_id"] == dag_id for row in listed.json()["items"])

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
    assert "definition" not in triggered.json()
    run_id = int(triggered.json()["id"])
    detail = client.get(f"/runs/{run_id}", headers=headers)
    assert detail.status_code == 200, detail.text
    assert "definition" not in detail.json()
    assert "Confidential Node" not in detail.text
    # Node Runs remains human-only for API clients.
    assert client.get("/node-runs", headers=headers).status_code == 403
