"""W4-PR1: Task Master Enable/Disable Switch."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import func, select, text

from app.config import get_settings
from app.database import get_engine, get_session_factory
from app.models.dag import Dag
from app.models.run import Run
from app.models.schedule_fire import ScheduleFire
from app.services.schedule import tick_schedules
from app.worker import poll_once
from tests.rbac_helpers import (
    create_local_user,
    grant_task_acl,
    login,
)

BASH = {
    "nodes": [
        {
            "id": "n",
            "display_name": "n",
            "operator": "bash",
            "config": {"command": "true"},
        }
    ],
    "edges": [],
}


def _create_published(client, name: str, *, concurrency: int = 4) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": concurrency})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": BASH})
    assert version.status_code == 201, version.text
    return dag_id


def _audits(client, action: str) -> list[dict]:
    response = client.get("/audits", params={"action": action, "limit": 100})
    assert response.status_code == 200, response.text
    return list(response.json()["items"])


def _toggle(client, dag_id: int, enabled: bool, *, headers: dict[str, str] | None = None):
    return client.patch(
        f"/dags/{dag_id}",
        json={"is_enabled": enabled},
        headers=headers,
    )


def _db_dag(dag_id: int) -> Dag:
    with get_session_factory()() as session:
        row = session.get(Dag, dag_id)
        assert row is not None
        session.expunge(row)
        return row


def _set_schedule(client, dag_id: int, *, catch_up: bool = True) -> None:
    saved = client.put(
        f"/dags/{dag_id}/schedule",
        json={
            "enabled": True,
            "cron": "* * * * *",
            "timezone": "UTC",
            "catch_up": catch_up,
        },
    )
    assert saved.status_code == 200, saved.text


def _fire_count(dag_id: int) -> int:
    with get_session_factory()() as session:
        return int(
            session.scalar(
                select(func.count(ScheduleFire.id)).where(ScheduleFire.dag_id == dag_id)
            )
            or 0
        )


def _seed_pending_fire(dag_id: int, when: datetime) -> None:
    with get_session_factory()() as session:
        session.add(
            ScheduleFire(
                dag_id=dag_id,
                fire_key=f"{dag_id}:cron:{when.strftime('%Y-%m-%dT%H:%M:%SZ')}",
                kind="cron",
                scheduled_for=when,
                run_id=None,
                created_at=when,
            )
        )
        session.commit()


def _service_account(client, name: str, dag_ids: list[int]) -> tuple[dict, dict[str, str]]:
    created = client.post("/service-accounts", json={"name": name, "dag_ids": dag_ids})
    assert created.status_code == 201, created.text
    payload = created.json()
    token = client.post(
        "/auth/token",
        json={"client_id": payload["client_id"], "client_secret": payload["client_secret"]},
    )
    assert token.status_code == 200, token.text
    return payload, {"Authorization": f"Bearer {token.json()['access_token']}"}


def test_patch_disable_enable_writes_audits_and_preserves_schedule(client):
    dag_id = _create_published(client, "enabled-switch-basic")
    _set_schedule(client, dag_id)

    disabled = _toggle(client, dag_id, False)
    assert disabled.status_code == 200, disabled.text
    body = disabled.json()
    assert body["is_enabled"] is False
    assert body["published"] is True
    # Saved schedule rules stay intact while the effective schedule pauses.
    assert body["schedule_enabled"] is False
    assert body["schedule_next_run_at"] is None
    stored = _db_dag(dag_id)
    assert stored.is_enabled is False
    assert stored.schedule_enabled is True
    assert stored.schedule_cron == "* * * * *"
    assert stored.schedule_timezone == "UTC"

    detail = client.get(f"/dags/{dag_id}").json()
    assert detail["is_enabled"] is False
    schedule = client.get(f"/dags/{dag_id}/schedule")
    assert schedule.status_code == 200, schedule.text
    schedule_body = schedule.json()
    assert schedule_body["enabled"] is True
    assert schedule_body["cron"] == "* * * * *"
    assert schedule_body["next_run_at"] is None

    disabled_audits = _audits(client, "task_disabled")
    assert len(disabled_audits) == 1
    assert disabled_audits[0]["resource_type"] == "dag"
    assert disabled_audits[0]["resource_id"] == str(dag_id)
    assert disabled_audits[0]["actor"] == "local-admin"

    # A repeated no-op PATCH writes no extra audit.
    again = _toggle(client, dag_id, False)
    assert again.status_code == 200, again.text
    assert len(_audits(client, "task_disabled")) == 1

    # Re-enabling advances the cursor to now and clears pending unclaimed fires
    # so missed windows while disabled are never replayed.
    old = datetime(2026, 1, 1, 8, 0, 0)
    with get_engine().begin() as connection:
        connection.execute(
            text("UPDATE dags SET schedule_cursor = :old WHERE id = :dag_id"),
            {"old": old, "dag_id": dag_id},
        )
    _seed_pending_fire(dag_id, old)
    assert _fire_count(dag_id) == 1
    before = datetime.now(timezone.utc).replace(tzinfo=None)
    enabled = _toggle(client, dag_id, True)
    after = datetime.now(timezone.utc).replace(tzinfo=None)
    assert enabled.status_code == 200, enabled.text
    enabled_body = enabled.json()
    assert enabled_body["is_enabled"] is True
    assert enabled_body["schedule_enabled"] is True
    assert enabled_body["schedule_next_run_at"] is not None
    stored = _db_dag(dag_id)
    assert stored.schedule_cron == "* * * * *"
    assert stored.schedule_enabled is True
    assert stored.schedule_cursor is not None
    assert before - timedelta(seconds=2) <= stored.schedule_cursor <= after + timedelta(seconds=2)
    assert _fire_count(dag_id) == 0

    enabled_audits = _audits(client, "task_enabled")
    assert len(enabled_audits) == 1
    assert enabled_audits[0]["resource_id"] == str(dag_id)
    assert enabled_audits[0]["detail"]["schedule_cursor_advanced"] is True

    # No-op enable writes no new audit.
    assert _toggle(client, dag_id, True).status_code == 200
    assert len(_audits(client, "task_enabled")) == 1

    # Explicit null or non-boolean is rejected.
    assert client.patch(f"/dags/{dag_id}", json={"is_enabled": None}).status_code == 422
    assert client.patch(f"/dags/{dag_id}", json={"is_enabled": "false"}).status_code == 422


def test_scheduler_skips_disabled_tasks_and_reenable_does_not_catch_up(client, monkeypatch):
    dag_id = _create_published(client, "enabled-switch-scheduler")
    t0 = datetime(2026, 12, 22, 10, 0, 0)
    monkeypatch.setattr("app.services.schedule.utcnow", lambda: t0)
    _set_schedule(client, dag_id, catch_up=True)
    assert _db_dag(dag_id).schedule_cursor == t0

    # Disable just after saving the schedule: a tick ten minutes later creates
    # zero runs and zero ScheduleFire rows.
    late = t0 + timedelta(minutes=10)
    assert _toggle(client, dag_id, False).status_code == 200
    assert tick_schedules(now=late)["created_run_ids"] == []
    assert _fire_count(dag_id) == 0
    with get_session_factory()() as session:
        assert session.scalar(select(func.count(Run.id)).where(Run.dag_id == dag_id)) == 0

    # Re-enable 30 minutes after saving: cursor moves to now and a tick at
    # that instant does not backfill any of the missed minute windows.
    reenable = t0 + timedelta(minutes=30)
    monkeypatch.setattr("app.services.schedule.utcnow", lambda: reenable)
    _seed_pending_fire(dag_id, t0 + timedelta(minutes=5))
    assert _toggle(client, dag_id, True).status_code == 200
    assert _db_dag(dag_id).schedule_cursor == reenable
    assert tick_schedules(now=reenable)["created_run_ids"] == []
    assert _fire_count(dag_id) == 0

    # The next real minute fires normally again.
    created = tick_schedules(now=reenable + timedelta(minutes=1))["created_run_ids"]
    assert len(created) == 1
    assert _fire_count(dag_id) == 1
    with get_session_factory()() as session:
        fire = session.scalars(select(ScheduleFire).where(ScheduleFire.dag_id == dag_id)).one()
        assert fire.run_id == created[0]


def test_visibility_matrix_and_formal_trigger_rejection(client):
    dag_id = _create_published(client, "enabled-switch-rbac", concurrency=8)
    runner = "enabled-runner"
    viewer = "enabled-viewer"
    editor = "enabled-editor"
    create_local_user(client, runner)
    create_local_user(client, viewer)
    create_local_user(client, editor)
    grant_task_acl(client, dag_id, runner, "Runner")
    grant_task_acl(client, dag_id, viewer, "Viewer")
    grant_task_acl(client, dag_id, editor, "Editor")
    runner_h = login(client, runner)
    viewer_h = login(client, viewer)
    editor_h = login(client, editor)
    sa, sa_h = _service_account(client, "enabled-switch-sa", [dag_id])

    # Historical formal runs exist before the switch is flipped: one by the
    # admin (readable by all viewers) and one started by the service account.
    admin_run = client.post(f"/dags/{dag_id}/trigger", json={})
    assert admin_run.status_code == 201, admin_run.text
    admin_run_id = admin_run.json()["id"]
    version_id = admin_run.json()["dag_version_id"]
    sa_run = client.post(
        f"/dags/{dag_id}/trigger",
        json={"dag_version_id": version_id, "inputs": {}},
        headers=sa_h,
    )
    assert sa_run.status_code == 201, sa_run.text
    sa_run_id = sa_run.json()["id"]

    # Before disabling, everyone sees the task in lists and detail.
    for headers in (runner_h, viewer_h, editor_h):
        listed = client.get("/dags", headers=headers)
        assert listed.status_code == 200, listed.text
        assert dag_id in {row["id"] for row in listed.json()}
        assert client.get(f"/dags/{dag_id}", headers=headers).status_code == 200
    sa_tasks = client.get("/auth/permissions", headers=sa_h).json()["tasks"]
    assert [row["id"] for row in sa_tasks] == [dag_id]

    assert _toggle(client, dag_id, False).status_code == 200

    # Admin and Editor still see it with is_enabled=false in list, dashboard,
    # and detail; Editor can still inspect, debug, dry-run, try-run, and edit.
    for headers in (None, editor_h):
        listed = client.get("/dags", headers=headers)
        assert listed.status_code == 200, listed.text
        row = next(item for item in listed.json() if item["id"] == dag_id)
        assert row["is_enabled"] is False
        dashboard = client.get("/dashboard/summary", headers=headers)
        assert dashboard.status_code == 200, dashboard.text
        dash_row = next(
            item for item in dashboard.json()["tasks"] if item["id"] == dag_id
        )
        assert dash_row["is_enabled"] is False
        detail = client.get(f"/dags/{dag_id}", headers=headers)
        assert detail.status_code == 200, detail.text
        assert detail.json()["is_enabled"] is False
        export = client.get(f"/dags/{dag_id}/export", headers=headers)
        assert export.status_code == 200, export.text
        assert export.json()["task"]["is_enabled"] is False

    debug = client.post(f"/dags/{dag_id}/debug", json={"definition": BASH}, headers=editor_h)
    assert debug.status_code == 201, debug.text
    dry = client.post(f"/dags/{dag_id}/dry-run", json={"definition": BASH}, headers=editor_h)
    assert dry.status_code == 201, dry.text
    try_run = client.post(
        f"/dags/{dag_id}/try-run", json={"definition": BASH, "node_id": "n"}, headers=editor_h
    )
    assert try_run.status_code == 201, try_run.text
    renamed = client.patch(
        f"/dags/{dag_id}",
        json={"name": "enabled-switch-rbac-edited", "concurrency": 8},
        headers=editor_h,
    )
    assert renamed.status_code == 200, renamed.text
    published = client.post(
        f"/dags/{dag_id}/versions", json={"definition": BASH}, headers=editor_h
    )
    assert published.status_code == 201, published.text

    # Runner and Viewer: hidden from task lists, dashboard, and detail/routes,
    # but historical runs remain readable.
    for headers in (runner_h, viewer_h):
        listed = client.get("/dags", headers=headers)
        assert listed.status_code == 200, listed.text
        assert dag_id not in {row["id"] for row in listed.json()}
        dashboard = client.get("/dashboard/summary", headers=headers)
        assert dashboard.status_code == 200, dashboard.text
        assert dag_id not in {row["id"] for row in dashboard.json()["tasks"]}
        assert client.get(f"/dags/{dag_id}", headers=headers).status_code == 404
        assert client.get(f"/dags/{dag_id}/versions", headers=headers).status_code == 404
        assert client.get(f"/dags/{dag_id}/schedule", headers=headers).status_code == 404
        assert client.get(f"/dags/{dag_id}/export", headers=headers).status_code == 404
        runs = client.get(f"/runs?dag_id={dag_id}", headers=headers)
        assert runs.status_code == 200, runs.text
        assert admin_run_id in {row["id"] for row in runs.json()["items"]}
        historical = client.get(f"/runs/{admin_run_id}", headers=headers)
        assert historical.status_code == 200, historical.text
        assert historical.json()["dag_id"] == dag_id

    # Runner formal trigger is refused with 409 and audited; no new run.
    rejected = client.post(f"/dags/{dag_id}/trigger", json={}, headers=runner_h)
    assert rejected.status_code == 409, rejected.text
    assert rejected.json()["detail"] == "Task is disabled."
    rows = _audits(client, "trigger_rejected")
    assert any(
        row["resource_id"] == str(dag_id)
        and row["detail"].get("reason") == "task_disabled"
        and row["actor"] == runner
        for row in rows
    )
    # Viewer cannot trigger anyway, and service account grant is hidden.
    assert client.post(f"/dags/{dag_id}/trigger", json={}, headers=viewer_h).status_code == 403
    sa_tasks = client.get("/auth/permissions", headers=sa_h).json()["tasks"]
    assert sa_tasks == []
    assert client.get(f"/dags/{dag_id}/versions", headers=sa_h).status_code == 403
    # The service account's own historical run stays readable.
    sa_historical = client.get(f"/runs/{sa_run_id}", headers=sa_h)
    assert sa_historical.status_code == 200, sa_historical.text
    # A granted service account gets the formal 409, not a silent success.
    sa_trigger = client.post(
        f"/dags/{dag_id}/trigger",
        json={"dag_version_id": version_id, "inputs": {}},
        headers=sa_h,
    )
    assert sa_trigger.status_code == 409, sa_trigger.text
    assert sa_trigger.json()["detail"] == "Task is disabled."
    with get_session_factory()() as session:
        assert (
            session.scalar(
                select(func.count(Run.id)).where(
                    Run.dag_id == dag_id, Run.listed_as("formal")
                )
            )
            == 2
        )

    # A service account without a grant to a disabled task still gets 403, so
    # the 409 path does not reveal ungranted tasks.
    other_dag = _create_published(client, "enabled-switch-other")
    other_sa_run = client.post(
        f"/dags/{other_dag}/trigger", json={"dag_version_id": version_id, "inputs": {}},
        headers=sa_h,
    )
    assert other_sa_run.status_code == 403

    # Re-enabling immediately restores visibility, permissions, and triggering.
    assert _toggle(client, dag_id, True).status_code == 200
    for headers in (runner_h, viewer_h, editor_h):
        listed = client.get("/dags", headers=headers)
        assert listed.status_code == 200, listed.text
        row = next(item for item in listed.json() if item["id"] == dag_id)
        assert row["is_enabled"] is True
        assert client.get(f"/dags/{dag_id}", headers=headers).status_code == 200
    sa_tasks = client.get("/auth/permissions", headers=sa_h).json()["tasks"]
    assert [row["id"] for row in sa_tasks] == [dag_id]
    after_enable = client.post(f"/dags/{dag_id}/trigger", json={}, headers=runner_h)
    assert after_enable.status_code == 201, after_enable.text


def test_trigger_task_operator_fails_cleanly_when_target_disabled(client, monkeypatch):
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
    try:
        target = _create_published(client, "enabled-switch-trigger-target")
        created = client.post(
            "/dags", json={"name": "enabled-switch-trigger-parent", "concurrency": 2}
        )
        assert created.status_code == 201, created.text
        parent = int(created.json()["id"])
        definition = {
            "nodes": [
                {
                    "id": "fire",
                    "display_name": "fire",
                    "operator": "trigger_task",
                    "config": {
                        "target_dag_id": str(target),
                        "wait_for_completion": False,
                        "poke_interval_seconds": 5,
                    },
                }
            ],
            "edges": [],
        }
        published = client.post(f"/dags/{parent}/versions", json={"definition": definition})
        assert published.status_code == 201, published.text

        assert _toggle(client, target, False).status_code == 200
        triggered = client.post(f"/dags/{parent}/trigger", json={})
        assert triggered.status_code == 201, triggered.text
        parent_run = triggered.json()["id"]
        poll_once()
        poll_once()

        body = client.get(f"/runs/{parent_run}").json()
        assert body["status"] == "failed"
        fire = next(row for row in body["attempts"] if row["node_id"] == "fire")
        assert fire["status"] == "failed"
        assert "sensor_state" not in fire or not (fire.get("sensor_state") or {}).get(
            "child_run_id"
        )
        log = client.get(f"/runs/{parent_run}/attempts/{fire['id']}/log")
        assert log.status_code == 200, log.text
        assert "Target task is disabled" in log.json()["content"]
        with get_session_factory()() as session:
            assert (
                session.scalar(select(func.count(Run.id)).where(Run.dag_id == target)) == 0
            )
        rows = _audits(client, "trigger_rejected")
        assert any(
            row["resource_id"] == str(target)
            and row["detail"].get("reason") == "task_disabled"
            and row["detail"].get("parent_run_id") == parent_run
            for row in rows
        )

        # Re-enable the target: the same operator now queues the child.
        assert _toggle(client, target, True).status_code == 200
        retriggered = client.post(f"/dags/{parent}/trigger", json={})
        assert retriggered.status_code == 201, retriggered.text
        second_run = retriggered.json()["id"]
        poll_once()
        poll_once()
        second = client.get(f"/runs/{second_run}").json()
        with get_session_factory()() as session:
            children = session.scalars(select(Run).where(Run.dag_id == target)).all()
            assert len(children) == 1
            assert children[0].parent_run_id == second_run
        assert second["status"] in {"running", "success", "failed"}
    finally:
        get_settings.cache_clear()


def test_import_and_clone_default_enabled_while_export_keeps_flag(client):
    dag_id = _create_published(client, "enabled-switch-transfer")
    _set_schedule(client, dag_id)
    assert _toggle(client, dag_id, False).status_code == 200

    exported = client.get(f"/dags/{dag_id}/export")
    assert exported.status_code == 200, exported.text
    document = exported.json()
    assert document["task"]["is_enabled"] is False

    imported = client.post(
        "/dags/import",
        json={"document": document, "name": "enabled-switch-imported", "folder_id": None},
    )
    assert imported.status_code == 201, imported.text
    imported_body = imported.json()
    assert imported_body["is_enabled"] is True
    imported_detail = client.get(f"/dags/{imported_body['id']}").json()
    assert imported_detail["is_enabled"] is True
    assert imported_detail["published"] is False
    assert imported_detail["schedule_enabled"] is False

    cloned = client.post(
        f"/dags/{dag_id}/clone",
        json={"name": "enabled-switch-cloned", "source": "active"},
    )
    assert cloned.status_code == 201, cloned.text
    assert cloned.json()["is_enabled"] is True
    cloned_detail = client.get(f"/dags/{cloned.json()['id']}").json()
    assert cloned_detail["is_enabled"] is True
    assert cloned_detail["schedule_enabled"] is False
    # The source task remains disabled.
    assert _db_dag(dag_id).is_enabled is False
