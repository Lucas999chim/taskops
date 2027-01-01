"""Atomic permissions, one-time backfill, and editable/resettable system roles."""

from __future__ import annotations

from sqlalchemy import select

from app.database import get_session_factory
from app.models.access import RbacRole
from app.models.attempt import Attempt
from app.models.run import Run
from app.models.system_setting import SystemSetting
from app.services.access import (
    ALL_PERMISSIONS,
    ATOMIC_PERMISSIONS,
    RBAC_ATOMIC_PERMISSIONS_VERSION,
    RBAC_ATOMIC_PERMISSIONS_VERSION_KEY,
    SYSTEM_ROLES,
    ensure_system_roles,
)
from app.services.run_files import run_directory
from app.services.run_logs import attempt_log_file
from app.services.job_claim import claim_queued_run
from app.services.xcom_store import store_attempt_xcom
from tests.rbac_helpers import (
    create_local_user,
    grant_task_acl,
    login,
    publish_task,
    role_id,
)


def _two_version_task(client, name: str) -> tuple[int, int, int]:
    dag_id = publish_task(client, name)
    v1_rows = client.get(f"/dags/{dag_id}/versions").json()
    v1_id = v1_rows[0]["id"]
    v2 = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "n",
                        "display_name": "Step",
                        "operator": "bash",
                        "config": {"command": "echo ok"},
                    }
                ],
                "edges": [],
            },
            "set_active": False,
        },
    )
    assert v2.status_code == 201, v2.text
    return dag_id, v1_id, v2.json()["id"]


def _seed_failed_run_with_artifacts_xcom_logs(client, dag_id: int) -> tuple[int, int]:
    queued = client.post(f"/dags/{dag_id}/trigger", json={})
    assert queued.status_code == 201, queued.text
    run_id = queued.json()["id"]
    assert claim_queued_run(run_id) is not None
    finished = client.post(f"/runs/{run_id}/complete", json={"status": "failed"})
    assert finished.status_code == 200, finished.text

    session = get_session_factory()()
    try:
        attempt = session.scalar(
            select(Attempt).where(Attempt.run_id == run_id).order_by(Attempt.id.asc())
        )
        assert attempt is not None
        node_id = attempt.node_id or "n"
        attempt_id = attempt.id
        run = session.get(Run, run_id)
        assert run is not None
        session.commit()
    finally:
        session.close()

    store_attempt_xcom(
        run_id=run_id,
        node_id=node_id,
        attempt_id=attempt_id,
        values={"secret_key": "xcom_val_42"},
        typed={"secret_key": "xcom_val_42"},
    )

    # Write both [USER] and technical lines to the attempt log.
    log_path = attempt_log_file(dag_id, run_id, attempt_id)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_text(
        "[2026-12-27T08:00:00.000Z] INFO [USER] - USER_VISIBLE_LINE\n"
        "[2026-12-27T08:00:01.000Z] ERROR - TECH_SECRET_TRACEBACK\n",
        encoding="utf-8",
    )

    # Write one artifact file.
    directory = run_directory(dag_id, run_id)
    (directory / "report.csv").write_text("col1,col2\n1,2\n", encoding="utf-8")

    return run_id, attempt_id


def test_atomic_permissions_count_and_system_role_metadata(client) -> None:
    assert len(ATOMIC_PERMISSIONS) == 15
    assert len(ALL_PERMISSIONS) == 15
    assert "task.view_node_runs" in ATOMIC_PERMISSIONS

    roles = client.get("/roles")
    assert roles.status_code == 200, roles.text
    by_name = {row["name"]: row for row in roles.json()}

    for name, expected in SYSTEM_ROLES.items():
        row = by_name[name]
        assert row["is_system"] is True
        assert row["permissions"] == sorted(expected)
        assert row["default_permissions"] == sorted(expected)
        assert row["is_customized"] is False

    custom = client.post(
        "/roles", json={"name": "Custom Meta", "permissions": ["task.view"]}
    )
    assert custom.status_code == 201, custom.text
    body = custom.json()
    assert body["is_system"] is False
    assert body["default_permissions"] is None
    assert body["is_customized"] is False


def test_ensure_system_roles_one_time_upgrade_and_custom_role_backfill(client) -> None:
    session = get_session_factory()()
    try:
        # Simulate a legacy 8-permission database prior to the version marker.
        marker = session.get(SystemSetting, RBAC_ATOMIC_PERMISSIONS_VERSION_KEY)
        if marker is not None:
            session.delete(marker)
        legacy_defaults = {
            "Viewer": ["task.view"],
            "Runner": ["task.view", "task.trigger"],
            "Operator": ["task.view", "task.trigger", "task.cancel", "task.clear"],
            "Editor": [
                "task.view",
                "task.trigger",
                "task.cancel",
                "task.clear",
                "task.edit",
                "task.publish",
            ],
        }
        for name, perms in legacy_defaults.items():
            row = session.scalar(select(RbacRole).where(RbacRole.name == name))
            assert row is not None
            row.permissions = perms

        session.add_all(
            [
                RbacRole(name="Legacy Viewer", permissions=["task.view"], is_system=False),
                RbacRole(name="Legacy Clearer", permissions=["task.view", "task.clear"], is_system=False),
                RbacRole(name="Legacy Editor", permissions=["task.view", "task.edit"], is_system=False),
                RbacRole(name="Legacy Publisher", permissions=["task.view", "task.publish"], is_system=False),
            ]
        )
        session.commit()

        # First call performs the one-time upgrade.
        ensure_system_roles(session)
        session.commit()

        # Verify version marker persisted.
        saved_marker = session.get(SystemSetting, RBAC_ATOMIC_PERMISSIONS_VERSION_KEY)
        assert saved_marker is not None
        assert saved_marker.value == RBAC_ATOMIC_PERMISSIONS_VERSION

        # Verify system roles upgraded.
        for name, expected in SYSTEM_ROLES.items():
            row = session.scalar(select(RbacRole).where(RbacRole.name == name))
            assert row is not None
            assert sorted(row.permissions) == sorted(expected)

        # Verify custom role backward-compat backfill.
        by_name = {
            row.name: set(row.permissions)
            for row in session.scalars(
                select(RbacRole).where(RbacRole.name.like("Legacy %"))
            ).all()
        }
        assert by_name["Legacy Viewer"] == {"task.view", "task.download_artifacts"}
        assert by_name["Legacy Clearer"] == {
            "task.view",
            "task.download_artifacts",
            "task.clear",
            "task.mark_success",
            "task.view_dag",
            "task.view_node_runs",
        }
        assert by_name["Legacy Editor"] == {
            "task.view",
            "task.download_artifacts",
            "task.edit",
            "task.view_dag",
            "task.view_node_runs",
            "task.view_logs",
            "task.view_xcom",
            "task.select_version",
        }
        assert by_name["Legacy Publisher"] == {
            "task.view",
            "task.download_artifacts",
            "task.publish",
            "task.select_version",
        }

        # Customize Runner and ensure repeated ensure_system_roles NEVER clobbers it.
        runner = session.scalar(select(RbacRole).where(RbacRole.name == "Runner"))
        assert runner is not None
        runner.permissions = sorted(set(SYSTEM_ROLES["Runner"]) | {"task.view_logs"})
        session.commit()

        ensure_system_roles(session)
        session.commit()
        session.refresh(runner)
        assert "task.view_logs" in runner.permissions
    finally:
        session.close()


def test_five_new_permissions_are_strictly_independent(client) -> None:
    dag_id, _v1_id, v2_id = _two_version_task(client, "five-perms-independence")
    run_id, attempt_id = _seed_failed_run_with_artifacts_xcom_logs(client, dag_id)

    # 1. View-only (no download_artifacts, no view_xcom, no view_logs, no select_version, no mark_success).
    view_only = client.post(
        "/roles", json={"name": "View Only Strict", "permissions": ["task.view"]}
    )
    assert view_only.status_code == 201, view_only.text
    create_local_user(client, "u-view-only")
    grant_task_acl(client, dag_id, "u-view-only", "View Only Strict")
    h_view = login(client, "u-view-only")

    assert client.get(f"/runs/{run_id}", headers=h_view).status_code == 200
    assert client.get(f"/runs/{run_id}/artifacts", headers=h_view).status_code == 403
    assert client.get(f"/runs/{run_id}/artifacts/report.csv", headers=h_view).status_code == 403
    assert client.get(f"/runs/{run_id}/xcom", headers=h_view).status_code == 403
    assert client.post(f"/runs/{run_id}/mark-success", headers=h_view).status_code == 403
    assert client.post(f"/runs/{run_id}/nodes/n/mark-success", headers=h_view).status_code == 403
    log_res = client.get(
        f"/runs/{run_id}/attempts/{attempt_id}/log",
        headers=h_view,
        params={"view": "all"},
    )
    assert log_res.status_code == 200
    assert log_res.json()["can_view_technical_logs"] is False
    assert "USER_VISIBLE_LINE" in log_res.json()["content"]
    assert "TECH_SECRET_TRACEBACK" not in log_res.json()["content"]

    # 2. task.clear WITHOUT task.mark_success cannot mark success.
    clear_only = client.post(
        "/roles",
        json={"name": "Clear No Mark", "permissions": ["task.view", "task.clear"]},
    )
    assert clear_only.status_code == 201
    create_local_user(client, "u-clear-only")
    grant_task_acl(client, dag_id, "u-clear-only", "Clear No Mark")
    h_clear = login(client, "u-clear-only")
    assert client.post(f"/runs/{run_id}/mark-success", headers=h_clear).status_code == 403
    assert client.post(f"/runs/{run_id}/nodes/n/mark-success", headers=h_clear).status_code == 403

    # 3. task.download_artifacts only grants artifacts (not xcom/logs).
    art_role = client.post(
        "/roles",
        json={"name": "Artifacts Only", "permissions": ["task.view", "task.download_artifacts"]},
    )
    assert art_role.status_code == 201
    create_local_user(client, "u-art")
    grant_task_acl(client, dag_id, "u-art", "Artifacts Only")
    h_art = login(client, "u-art")
    assert client.get(f"/runs/{run_id}/artifacts", headers=h_art).status_code == 200
    assert client.get(f"/runs/{run_id}/artifacts/report.csv", headers=h_art).status_code == 200
    assert client.get(f"/runs/{run_id}/xcom", headers=h_art).status_code == 403

    # 4. task.view_xcom only grants xcom (not artifacts/logs).
    xcom_role = client.post(
        "/roles",
        json={"name": "XCom Only", "permissions": ["task.view", "task.view_xcom"]},
    )
    assert xcom_role.status_code == 201
    create_local_user(client, "u-xcom")
    grant_task_acl(client, dag_id, "u-xcom", "XCom Only")
    h_xcom = login(client, "u-xcom")
    xcom_body = client.get(f"/runs/{run_id}/xcom", headers=h_xcom)
    assert xcom_body.status_code == 200
    assert xcom_body.json()["attempts"][0]["xcom"]["values"]["secret_key"] == "xcom_val_42"
    assert client.get(f"/runs/{run_id}/artifacts", headers=h_xcom).status_code == 403

    # 5. task.select_version alone (without task.edit/task.publish) enables non-active version.
    sel_role = client.post(
        "/roles",
        json={
            "name": "Select Version Only",
            "permissions": ["task.view", "task.trigger", "task.select_version"],
        },
    )
    assert sel_role.status_code == 201
    create_local_user(client, "u-sel")
    grant_task_acl(client, dag_id, "u-sel", "Select Version Only")
    h_sel = login(client, "u-sel")
    assert client.get(f"/dags/{dag_id}", headers=h_sel).json()["can_select_version"] is True
    trig = client.post(
        f"/dags/{dag_id}/trigger", headers=h_sel, json={"dag_version_id": v2_id}
    )
    assert trig.status_code == 201, trig.text
    assert trig.json()["dag_version_id"] == v2_id

    # 6. task.view_logs alone unlocks technical logs without artifacts/xcom.
    logs_role = client.post(
        "/roles",
        json={"name": "Logs Only", "permissions": ["task.view", "task.view_logs"]},
    )
    assert logs_role.status_code == 201
    create_local_user(client, "u-logs")
    grant_task_acl(client, dag_id, "u-logs", "Logs Only")
    h_logs = login(client, "u-logs")
    tech_log = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log", headers=h_logs)
    assert tech_log.status_code == 200
    assert tech_log.json()["can_view_technical_logs"] is True
    assert "TECH_SECRET_TRACEBACK" in tech_log.json()["content"]
    assert client.get(f"/runs/{run_id}/xcom", headers=h_logs).status_code == 403
    assert client.get(f"/runs/{run_id}/artifacts", headers=h_logs).status_code == 403

    # 7. task.mark_success alone (without task.clear) allows Mark Success!
    ms_role = client.post(
        "/roles",
        json={"name": "Mark Only", "permissions": ["task.view", "task.mark_success"]},
    )
    assert ms_role.status_code == 201
    create_local_user(client, "u-ms")
    grant_task_acl(client, dag_id, "u-ms", "Mark Only")
    h_ms = login(client, "u-ms")
    assert client.post(f"/runs/{run_id}/mark-success", headers=h_ms).status_code == 200


def test_system_role_edit_persist_and_reset_audited(client) -> None:
    dag_id = publish_task(client, "runner-custom-persist")
    run_id, attempt_id = _seed_failed_run_with_artifacts_xcom_logs(client, dag_id)

    create_local_user(client, "runner-editable")
    grant_task_acl(client, dag_id, "runner-editable", "Runner")
    runner_headers = login(client, "runner-editable")

    # Initially Runner cannot see technical logs.
    before = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log", headers=runner_headers)
    assert before.status_code == 200
    assert before.json()["can_view_technical_logs"] is False
    assert "TECH_SECRET_TRACEBACK" not in before.json()["content"]

    rid = role_id(client, "Runner")

    # Renaming system role is refused with 409.
    rename = client.patch(f"/roles/{rid}", json={"name": "CustomRunner"})
    assert rename.status_code == 409
    assert rename.json()["detail"] == "system role name cannot be changed"

    # Deleting system role is refused with 409.
    deleted = client.delete(f"/roles/{rid}")
    assert deleted.status_code == 409
    assert deleted.json()["detail"] == "system role is protected"

    # Non-admin cannot reset system role.
    assert client.post(f"/roles/{rid}/reset", headers=runner_headers).status_code == 403

    # Custom role cannot be reset (400); missing role returns 404.
    custom = client.post(
        "/roles", json={"name": "No Reset Custom", "permissions": ["task.view"]}
    )
    assert custom.status_code == 201
    assert client.post(f"/roles/{custom.json()['id']}/reset").status_code == 400
    assert client.post("/roles/999999/reset").status_code == 404

    # Global Admin edits Runner to add task.view_logs (sending same name is allowed).
    new_perms = sorted(set(SYSTEM_ROLES["Runner"]) | {"task.view_logs"})
    patched = client.patch(
        f"/roles/{rid}", json={"name": "Runner", "permissions": new_perms}
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["is_customized"] is True
    assert patched.json()["default_permissions"] == sorted(SYSTEM_ROLES["Runner"])
    assert patched.json()["permissions"] == new_perms

    # Audit log includes is_system=True.
    updated_audits = client.get("/audits", params={"action": "role_updated"}).json()["items"]
    sys_audit = next(row for row in updated_audits if row["resource_id"] == str(rid))
    assert sys_audit["detail"]["is_system"] is True

    # GET /roles and ensure_system_roles preserve the customization.
    listed = {row["name"]: row for row in client.get("/roles").json()}
    assert listed["Runner"]["is_customized"] is True
    assert "task.view_logs" in listed["Runner"]["permissions"]

    # Runner immediately sees technical logs.
    during = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log", headers=runner_headers)
    assert during.status_code == 200
    assert during.json()["can_view_technical_logs"] is True
    assert "TECH_SECRET_TRACEBACK" in during.json()["content"]

    # Reset restores defaults and writes role_reset audit.
    reset_res = client.post(f"/roles/{rid}/reset")
    assert reset_res.status_code == 200, reset_res.text
    assert reset_res.json()["is_customized"] is False
    assert reset_res.json()["permissions"] == sorted(SYSTEM_ROLES["Runner"])

    reset_audits = client.get("/audits", params={"action": "role_reset"}).json()["items"]
    assert any(
        row["resource_id"] == str(rid)
        and row["detail"]["is_system"] is True
        and "task.view_logs" in row["detail"]["previous_permissions"]
        and "task.view_logs" not in row["detail"]["permissions"]
        for row in reset_audits
    )

    # Runner is immediately isolated again.
    after = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log", headers=runner_headers)
    assert after.status_code == 200
    assert after.json()["can_view_technical_logs"] is False
    assert "TECH_SECRET_TRACEBACK" not in after.json()["content"]


def test_list_dags_can_select_version_uses_atomic_permission(client) -> None:
    dag_id, _v1_id, _v2_id = _two_version_task(client, "list-dags-select-version")

    cases = [
        (
            "qa_sel_only",
            ["task.view", "task.trigger", "task.select_version"],
            True,
        ),
        (
            "qa_edit_no_sel",
            ["task.view", "task.trigger", "task.edit"],
            False,
        ),
        (
            "qa_pub_no_sel",
            ["task.view", "task.trigger", "task.publish"],
            False,
        ),
    ]
    for name, perms, expected in cases:
        role_res = client.post("/roles", json={"name": name, "permissions": perms})
        assert role_res.status_code == 201, role_res.text
        create_local_user(client, name)
        grant_task_acl(client, dag_id, name, name)
        headers = login(client, name)

        listed = client.get("/dags", headers=headers)
        assert listed.status_code == 200, listed.text
        by_id = {row["id"]: row for row in listed.json()}
        assert dag_id in by_id, f"{name} missing dag {dag_id} in GET /dags"
        assert by_id[dag_id]["can_select_version"] is expected, (name, by_id[dag_id])

        detail = client.get(f"/dags/{dag_id}", headers=headers)
        assert detail.status_code == 200, detail.text
        assert detail.json()["can_select_version"] is expected, (name, detail.json())
