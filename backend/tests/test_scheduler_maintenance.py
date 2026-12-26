"""Admin scheduler maintenance switch: pause, resume, banner, RBAC, audit.

Pausing must stop scheduled fires while leaving manual triggers and runs
already in progress alone. Resuming with skip-missed enabled advances every
enabled schedule cursor so missed windows do not backfill-storm; resuming with
it disabled lets catch-up tasks queue their missed fires normally.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import text

from app.database import get_engine, get_session_factory
from app.services.system_settings import SCHEDULER_MAINTENANCE, set_setting
from tests.rbac_helpers import create_local_user, login

BASH = {
    "nodes": [{"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "true"}}],
    "edges": [],
}


def _clock(monkeypatch, moment: datetime) -> dict[str, datetime]:
    state = {"now": moment}

    def current() -> datetime:
        return state["now"]

    monkeypatch.setattr("app.services.schedule.utcnow", current)
    monkeypatch.setattr("app.api.admin_routes.utcnow", current)
    return state


def _publish(client, name: str, *, concurrency: int = 1) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": concurrency})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": BASH})
    assert published.status_code == 201, published.text
    return dag_id


def _save(client, dag_id: int, body: dict):
    return client.put(f"/dags/{dag_id}/schedule", json=body)


def _sql_datetime(value: object) -> datetime:
    if isinstance(value, datetime):
        return value.replace(microsecond=0)
    return datetime.fromisoformat(str(value)).replace(microsecond=0)


def _cursor_at(dag_id: int) -> datetime | None:
    with get_engine().connect() as connection:
        value = connection.execute(
            text("SELECT schedule_cursor FROM dags WHERE id = :dag_id"),
            {"dag_id": dag_id},
        ).scalar_one()
    if value is None:
        return None
    return _sql_datetime(value)


def _fire_rows(dag_id: int) -> list[dict]:
    with get_engine().connect() as connection:
        rows = connection.execute(
            text(
                "SELECT fire_key, kind, scheduled_for, run_id "
                "FROM schedule_fires WHERE dag_id = :dag_id "
                "ORDER BY scheduled_for, id"
            ),
            {"dag_id": dag_id},
        ).mappings().all()
    return [
        {
            "fire_key": row["fire_key"],
            "kind": row["kind"],
            "scheduled_for": _sql_datetime(row["scheduled_for"]),
            "run_id": row["run_id"],
        }
        for row in rows
    ]


def _audits(client) -> list[dict]:
    response = client.get("/audits?limit=100")
    assert response.status_code == 200, response.text
    return response.json()["items"]


def test_pause_and_resume_round_trip_with_audit_and_me_banner(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    assert client.get("/admin/settings/scheduler").json() == {
        "paused": False,
        "reason": "",
        "paused_by": None,
        "paused_at": None,
        "block_manual_triggers": False,
    }
    assert client.get("/auth/me").json()["scheduler_paused"] == {
        "paused": False,
        "reason": "",
        "paused_at": None,
        "block_manual_triggers": False,
    }

    pause = client.put(
        "/admin/settings/scheduler", json={"paused": True, "reason": "  DB upgrade  "}
    )
    assert pause.status_code == 200, pause.text
    expected_paused = {
        "paused": True,
        "reason": "DB upgrade",
        "paused_by": "local-admin",
        "paused_at": "2026-10-15T08:00:00+00:00",
        "block_manual_triggers": False,
    }
    assert pause.json() == expected_paused
    assert client.get("/admin/settings/scheduler").json() == expected_paused
    assert client.get("/auth/me").json()["scheduler_paused"] == {
        "paused": True,
        "reason": "DB upgrade",
        "paused_at": "2026-10-15T08:00:00+00:00",
        "block_manual_triggers": False,
    }

    paused_row = next(row for row in _audits(client) if row["action"] == "scheduler_paused")
    assert paused_row["actor"] == "local-admin"
    assert paused_row["resource_type"] == "system_setting"
    assert paused_row["resource_id"] == SCHEDULER_MAINTENANCE
    assert paused_row["detail"] == {"reason": "DB upgrade", "block_manual_triggers": False}

    clock["now"] = datetime(2026, 10, 15, 9, 30, 0)
    resumed = client.put("/admin/settings/scheduler", json={"paused": False})
    assert resumed.status_code == 200, resumed.text
    assert resumed.json() == {
        "paused": False,
        "reason": "",
        "paused_by": None,
        "paused_at": None,
        "block_manual_triggers": False,
    }
    assert client.get("/admin/settings/scheduler").json() == resumed.json()
    assert client.get("/auth/me").json()["scheduler_paused"] == {
        "paused": False,
        "reason": "",
        "paused_at": None,
        "block_manual_triggers": False,
    }
    resumed_row = next(row for row in _audits(client) if row["action"] == "scheduler_resumed")
    assert resumed_row["actor"] == "local-admin"
    assert resumed_row["resource_type"] == "system_setting"
    assert resumed_row["resource_id"] == SCHEDULER_MAINTENANCE
    assert resumed_row["detail"] == {
        "skip_missed_on_resume": True,
        "updated_dag_count": 0,
    }


def test_pause_blocks_scheduled_fires_but_manual_trigger_still_works(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "daily-during-maintenance", concurrency=4)
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC", "catch_up": True},
    )
    assert saved.status_code == 200, saved.text

    # A run queued before the pause stays untouched while maintenance is on.
    clock["now"] = datetime(2026, 10, 15, 8, 10, 0)
    queued = client.post(f"/dags/{dag_id}/trigger", json={})
    assert queued.status_code == 201, queued.text
    queued_id = queued.json()["id"]

    clock["now"] = datetime(2026, 10, 15, 8, 30, 0)
    paused = client.put(
        "/admin/settings/scheduler", json={"paused": True, "reason": "Upgrade window"}
    )
    assert paused.status_code == 200, paused.text

    # The 09:00 window passes while paused: no run, no fire row, cursor kept.
    clock["now"] = datetime(2026, 10, 15, 9, 0, 5)
    tick = client.post("/scheduler/tick")
    assert tick.status_code == 200, tick.text
    assert tick.json()["created_run_ids"] == []
    assert _fire_rows(dag_id) == []
    assert _cursor_at(dag_id) == datetime(2026, 10, 15, 8, 0, 0)

    held = client.get(f"/runs/{queued_id}")
    assert held.status_code == 200, held.text
    assert held.json()["status"] == "queued"
    assert held.json()["scheduled"] is False

    # Manual triggers keep working during maintenance.
    manual = client.post(f"/dags/{dag_id}/trigger", json={})
    assert manual.status_code == 201, manual.text
    manual_id = manual.json()["id"]
    detail = client.get(f"/runs/{manual_id}").json()
    assert detail["scheduled"] is False
    assert detail["status"] == "queued"

    history = client.get(f"/dags/{dag_id}/runs").json()
    assert history["total"] == 2
    assert {item["id"] for item in history["items"]} == {queued_id, manual_id}
    assert all(item["scheduled"] is False for item in history["items"])
    assert _fire_rows(dag_id) == []


def test_resume_skip_missed_advances_enabled_cursors_and_skips_backfill(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    hourly = _publish(client, "hourly-catch-up", concurrency=64)
    daily = _publish(client, "daily-catch-up", concurrency=64)
    disabled = _publish(client, "disabled-schedule")
    hourly_saved = _save(
        client,
        hourly,
        {"enabled": True, "cron": "0 * * * *", "timezone": "UTC", "catch_up": True},
    )
    daily_saved = _save(
        client,
        daily,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC", "catch_up": True},
    )
    disabled_saved = _save(
        client,
        disabled,
        {"enabled": False, "daily_time": "09:00", "timezone": "UTC", "catch_up": True},
    )
    assert hourly_saved.status_code == 200, hourly_saved.text
    assert daily_saved.status_code == 200, daily_saved.text
    assert disabled_saved.status_code == 200, disabled_saved.text
    assert _cursor_at(disabled) == datetime(2026, 10, 15, 8, 0, 0)

    clock["now"] = datetime(2026, 10, 15, 8, 30, 0)
    assert (
        client.put(
            "/admin/settings/scheduler", json={"paused": True, "reason": "DB failover"}
        ).status_code
        == 200
    )

    # Four hourly windows (09:00..12:00) and one daily window pass while paused.
    clock["now"] = datetime(2026, 10, 15, 12, 0, 5)
    paused_tick = client.post("/scheduler/tick")
    assert paused_tick.status_code == 200, paused_tick.text
    assert paused_tick.json()["created_run_ids"] == []
    assert client.get(f"/dags/{hourly}/runs").json()["total"] == 0
    assert client.get(f"/dags/{daily}/runs").json()["total"] == 0

    clock["now"] = datetime(2026, 10, 15, 12, 30, 0)
    resumed = client.put(
        "/admin/settings/scheduler",
        json={"paused": False, "skip_missed_on_resume": True},
    )
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["paused"] is False
    assert _cursor_at(hourly) == datetime(2026, 10, 15, 12, 30, 0)
    assert _cursor_at(daily) == datetime(2026, 10, 15, 12, 30, 0)
    # Disabled schedules keep their cursor even though maintenance ended.
    assert _cursor_at(disabled) == datetime(2026, 10, 15, 8, 0, 0)
    resumed_row = next(row for row in _audits(client) if row["action"] == "scheduler_resumed")
    assert resumed_row["detail"] == {
        "skip_missed_on_resume": True,
        "updated_dag_count": 2,
    }

    # Nothing backfills right after resume.
    clock["now"] = datetime(2026, 10, 15, 12, 30, 10)
    quiet = client.post("/scheduler/tick")
    assert quiet.status_code == 200, quiet.text
    assert quiet.json()["created_run_ids"] == []
    assert _fire_rows(hourly) == []
    assert _fire_rows(daily) == []

    # The next real window after the resume still fires normally.
    clock["now"] = datetime(2026, 10, 15, 13, 0, 5)
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    assert len(fired.json()["created_run_ids"]) == 1
    assert [row["scheduled_for"] for row in _fire_rows(hourly)] == [
        datetime(2026, 10, 15, 13, 0, 0)
    ]
    assert _fire_rows(daily) == []


def test_resume_skip_missed_clears_stale_pending_fires_and_queues_nothing(
    client, monkeypatch
):
    from app.models.schedule_fire import ScheduleFire

    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    hourly = _publish(client, "hourly-stale-fire", concurrency=1)
    disabled = _publish(client, "disabled-stale-fire")
    assert _save(
        client,
        hourly,
        {"enabled": True, "cron": "0 * * * *", "timezone": "UTC", "catch_up": True},
    ).status_code == 200
    assert _save(
        client,
        disabled,
        {"enabled": False, "daily_time": "09:00", "timezone": "UTC", "catch_up": True},
    ).status_code == 200

    # A queued run fills the single slot, so the 09:00 tick records a blocked
    # pending fire (run_id IS NULL) instead of creating a run.
    clock["now"] = datetime(2026, 10, 15, 8, 10, 0)
    queued = client.post(f"/dags/{hourly}/trigger", json={})
    assert queued.status_code == 201, queued.text
    manual_id = int(queued.json()["id"])
    clock["now"] = datetime(2026, 10, 15, 9, 0, 5)
    blocked_tick = client.post("/scheduler/tick")
    assert blocked_tick.status_code == 200, blocked_tick.text
    assert blocked_tick.json()["created_run_ids"] == []
    assert [row["run_id"] for row in _fire_rows(hourly)] == [None]
    assert [row["scheduled_for"] for row in _fire_rows(hourly)] == [
        datetime(2026, 10, 15, 9, 0, 0)
    ]

    # Boundary rows: a claimed fire keeps its run link; stale and future
    # pending rows on a disabled schedule are outside the cleanup scope.
    session = get_session_factory()()
    try:
        session.add_all(
            [
                ScheduleFire(
                    dag_id=hourly,
                    fire_key="resume-claimed-fire",
                    kind="cron",
                    scheduled_for=datetime(2026, 10, 15, 9, 15, 0),
                    run_id=manual_id,
                    created_at=datetime(2026, 10, 15, 9, 15, 0),
                ),
                ScheduleFire(
                    dag_id=disabled,
                    fire_key="resume-disabled-stale",
                    kind="daily",
                    scheduled_for=datetime(2026, 10, 15, 9, 30, 0),
                    run_id=None,
                    created_at=datetime(2026, 10, 15, 9, 30, 0),
                ),
                ScheduleFire(
                    dag_id=disabled,
                    fire_key="resume-disabled-future",
                    kind="daily",
                    scheduled_for=datetime(2026, 10, 15, 13, 0, 0),
                    run_id=None,
                    created_at=datetime(2026, 10, 15, 9, 30, 0),
                ),
            ]
        )
        session.commit()
    finally:
        session.close()

    clock["now"] = datetime(2026, 10, 15, 9, 20, 0)
    paused = client.put(
        "/admin/settings/scheduler", json={"paused": True, "reason": "Failover"}
    )
    assert paused.status_code == 200, paused.text

    clock["now"] = datetime(2026, 10, 15, 12, 30, 0)
    resumed = client.put(
        "/admin/settings/scheduler",
        json={"paused": False, "skip_missed_on_resume": True},
    )
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["paused"] is False
    assert _cursor_at(hourly) == datetime(2026, 10, 15, 12, 30, 0)
    assert _cursor_at(disabled) == datetime(2026, 10, 15, 8, 0, 0)
    resumed_row = next(row for row in _audits(client) if row["action"] == "scheduler_resumed")
    assert resumed_row["detail"] == {
        "skip_missed_on_resume": True,
        "updated_dag_count": 1,
    }

    hourly_keys = [row["fire_key"] for row in _fire_rows(hourly)]
    assert hourly_keys == ["resume-claimed-fire"]
    disabled_keys = {row["fire_key"] for row in _fire_rows(disabled)}
    assert disabled_keys == {"resume-disabled-stale", "resume-disabled-future"}

    # No pre-pause blocked window fires after resume, and the next real window
    # still queues normally once the slot is free.
    clock["now"] = datetime(2026, 10, 15, 12, 30, 10)
    quiet = client.post("/scheduler/tick")
    assert quiet.status_code == 200, quiet.text
    assert quiet.json()["created_run_ids"] == []
    assert client.get(f"/dags/{hourly}/runs").json()["total"] == 1

    cancelled = client.post(f"/runs/{manual_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    clock["now"] = datetime(2026, 10, 15, 13, 0, 5)
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    assert len(fired.json()["created_run_ids"]) == 1
    next_run_id = fired.json()["created_run_ids"][0]
    rows = _fire_rows(hourly)
    assert [row["scheduled_for"] for row in rows] == [
        datetime(2026, 10, 15, 9, 15, 0),
        datetime(2026, 10, 15, 13, 0, 0),
    ]
    assert rows[0]["run_id"] == manual_id
    assert rows[1]["run_id"] == next_run_id


def test_resume_without_skip_lets_catch_up_tasks_catch_up(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    hourly = _publish(client, "hourly-catch-up", concurrency=64)
    saved = _save(
        client,
        hourly,
        {"enabled": True, "cron": "0 * * * *", "timezone": "UTC", "catch_up": True},
    )
    assert saved.status_code == 200, saved.text

    clock["now"] = datetime(2026, 10, 15, 8, 30, 0)
    assert (
        client.put(
            "/admin/settings/scheduler", json={"paused": True, "reason": "Upgrade"}
        ).status_code
        == 200
    )
    clock["now"] = datetime(2026, 10, 15, 12, 0, 5)
    paused_tick = client.post("/scheduler/tick")
    assert paused_tick.json()["created_run_ids"] == []

    clock["now"] = datetime(2026, 10, 15, 12, 5, 0)
    resumed = client.put(
        "/admin/settings/scheduler",
        json={"paused": False, "skip_missed_on_resume": False},
    )
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["paused"] is False
    # The cursor stays where it was, so missed windows are still due.
    assert _cursor_at(hourly) == datetime(2026, 10, 15, 8, 0, 0)
    resumed_row = next(row for row in _audits(client) if row["action"] == "scheduler_resumed")
    assert resumed_row["detail"] == {
        "skip_missed_on_resume": False,
        "updated_dag_count": 0,
    }

    clock["now"] = datetime(2026, 10, 15, 12, 5, 10)
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    assert len(fired.json()["created_run_ids"]) == 4
    assert [row["scheduled_for"] for row in _fire_rows(hourly)] == [
        datetime(2026, 10, 15, 9, 0, 0),
        datetime(2026, 10, 15, 10, 0, 0),
        datetime(2026, 10, 15, 11, 0, 0),
        datetime(2026, 10, 15, 12, 0, 0),
    ]
    assert _cursor_at(hourly) == datetime(2026, 10, 15, 12, 5, 10)
    history = client.get(f"/dags/{hourly}/runs").json()
    assert history["total"] == 4
    assert all(item["scheduled"] is True for item in history["items"])


def test_non_admin_cannot_read_or_write_and_sees_the_banner_on_me(client, monkeypatch):
    _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    create_local_user(client, "maint-viewer", "secret")
    headers = login(client, "maint-viewer", "secret")

    read = client.get("/admin/settings/scheduler", headers=headers)
    assert read.status_code == 403, read.text
    denied = client.put(
        "/admin/settings/scheduler",
        headers=headers,
        json={"paused": True, "reason": "hijack"},
    )
    assert denied.status_code == 403, denied.text
    assert client.get("/admin/settings/scheduler").json()["paused"] is False

    paused = client.put(
        "/admin/settings/scheduler", json={"paused": True, "reason": "DR cutover"}
    )
    assert paused.status_code == 200, paused.text

    me = client.get("/auth/me", headers=headers)
    assert me.status_code == 200, me.text
    body = me.json()
    assert body["is_global_admin"] is False
    assert body["scheduler_paused"] == {
        "paused": True,
        "reason": "DR cutover",
        "paused_at": "2026-10-15T08:00:00+00:00",
        "block_manual_triggers": False,
    }
    assert set(body["scheduler_paused"]) == {
        "paused",
        "reason",
        "paused_at",
        "block_manual_triggers",
    }

    # A non-admin cannot resume the platform either.
    assert (
        client.put("/admin/settings/scheduler", headers=headers, json={"paused": False}).status_code
        == 403
    )
    assert client.get("/admin/settings/scheduler").json()["paused"] is True


def test_scheduler_setting_routes_require_a_session(client):
    client.headers.pop("Authorization", None)
    read = client.get("/admin/settings/scheduler")
    assert read.status_code == 401, read.text
    assert read.json()["detail"] == "not authenticated"
    write = client.put("/admin/settings/scheduler", json={"paused": True})
    assert write.status_code == 401, write.text
    assert write.json()["detail"] == "not authenticated"


def test_reason_is_bounded_to_240_characters(client, monkeypatch):
    _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    too_long = client.put(
        "/admin/settings/scheduler", json={"paused": True, "reason": "x" * 241}
    )
    assert too_long.status_code == 422, too_long.text
    padded_too_long = client.put(
        "/admin/settings/scheduler",
        json={"paused": True, "reason": "  " + "x" * 241 + "  "},
    )
    assert padded_too_long.status_code == 422, padded_too_long.text
    assert client.get("/admin/settings/scheduler").json()["paused"] is False

    # Whitespace is trimmed before max_length is enforced: 240 characters plus
    # surrounding padding is accepted and stored without the padding.
    exact = "y" * 240
    ok = client.put(
        "/admin/settings/scheduler",
        json={"paused": True, "reason": f"  {exact}  "},
    )
    assert ok.status_code == 200, ok.text
    assert ok.json()["reason"] == exact
    assert len(ok.json()["reason"]) == 240
    assert ok.json()["paused_at"] == "2026-10-15T08:00:00+00:00"
    assert datetime.fromisoformat(ok.json()["paused_at"]).utcoffset().total_seconds() == 0


def test_repeated_pause_and_resume_only_transition_once(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "hourly")
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "cron": "0 * * * *", "timezone": "UTC", "catch_up": True},
    )
    assert saved.status_code == 200, saved.text

    first = client.put("/admin/settings/scheduler", json={"paused": True, "reason": "first"})
    assert first.status_code == 200, first.text
    assert first.json()["reason"] == "first"

    clock["now"] = datetime(2026, 10, 15, 8, 15, 0)
    second = client.put("/admin/settings/scheduler", json={"paused": True, "reason": "second"})
    assert second.status_code == 200, second.text
    assert second.json()["reason"] == "second"
    assert second.json()["paused_by"] == "local-admin"
    assert second.json()["paused_at"] == "2026-10-15T08:00:00+00:00"

    # An omitted reason does not wipe the current one while still paused.
    third = client.put("/admin/settings/scheduler", json={"paused": True})
    assert third.status_code == 200, third.text
    assert third.json()["reason"] == "second"
    assert sum(row["action"] == "scheduler_paused" for row in _audits(client)) == 1

    # Resume once: the cursor jumps to the resume time and one audit row lands.
    clock["now"] = datetime(2026, 10, 15, 9, 0, 0)
    resumed = client.put("/admin/settings/scheduler", json={"paused": False})
    assert resumed.status_code == 200, resumed.text
    assert _cursor_at(dag_id) == datetime(2026, 10, 15, 9, 0, 0)
    resumed_rows = [row for row in _audits(client) if row["action"] == "scheduler_resumed"]
    assert len(resumed_rows) == 1
    assert resumed_rows[0]["detail"]["updated_dag_count"] == 1

    # Rewind the cursor, then resume again: already active, so no transition,
    # no cursor jump, and no second audit row.
    with get_engine().begin() as connection:
        connection.execute(
            text("UPDATE dags SET schedule_cursor = :cursor WHERE id = :dag_id"),
            {"cursor": "2026-10-15 08:00:00", "dag_id": dag_id},
        )
    clock["now"] = datetime(2026, 10, 15, 10, 0, 0)
    noop = client.put(
        "/admin/settings/scheduler",
        json={"paused": False, "skip_missed_on_resume": True},
    )
    assert noop.status_code == 200, noop.text
    assert _cursor_at(dag_id) == datetime(2026, 10, 15, 8, 0, 0)
    assert sum(row["action"] == "scheduler_resumed" for row in _audits(client)) == 1


def test_legacy_naive_paused_at_is_serialized_as_aware_utc(client):
    with get_session_factory()() as session:
        set_setting(
            session,
            SCHEDULER_MAINTENANCE,
            {
                "paused": True,
                "reason": "Legacy pause",
                "paused_by": "local-admin",
                "paused_at": "2026-10-15T08:00:00",
            },
        )
        session.commit()

    state = client.get("/admin/settings/scheduler")
    assert state.status_code == 200, state.text
    assert state.json()["paused_at"] == "2026-10-15T08:00:00+00:00"
    me = client.get("/auth/me")
    assert me.status_code == 200, me.text
    assert me.json()["scheduler_paused"]["paused_at"] == "2026-10-15T08:00:00+00:00"


def test_malformed_stored_setting_never_pauses_schedules(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "daily")
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC", "catch_up": True},
    )
    assert saved.status_code == 200, saved.text

    # A hand-edited or legacy value is not a real boolean true, so the safe
    # documented default (not paused) wins and schedules keep firing.
    with get_session_factory()() as session:
        set_setting(session, SCHEDULER_MAINTENANCE, {"paused": "yes", "reason": 42})
        session.commit()
    assert client.get("/admin/settings/scheduler").json() == {
        "paused": False,
        "reason": "",
        "paused_by": None,
        "paused_at": None,
        "block_manual_triggers": False,
    }

    clock["now"] = datetime(2026, 10, 15, 9, 0, 5)
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    assert len(fired.json()["created_run_ids"]) == 1


def test_block_manual_triggers_returns_503_while_debug_and_dry_run_remain_open(
    client, monkeypatch
):
    _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "manual-freeze-target", concurrency=2)

    paused = client.put(
        "/admin/settings/scheduler",
        json={"paused": True, "reason": "Full freeze", "block_manual_triggers": True},
    )
    assert paused.status_code == 200, paused.text
    assert paused.json()["block_manual_triggers"] is True
    assert client.get("/auth/me").json()["scheduler_paused"]["block_manual_triggers"] is True

    paused_row = next(row for row in _audits(client) if row["action"] == "scheduler_paused")
    assert paused_row["detail"] == {
        "reason": "Full freeze",
        "block_manual_triggers": True,
    }

    blocked = client.post(f"/dags/{dag_id}/trigger", json={})
    assert blocked.status_code == 503, blocked.text
    assert (
        blocked.json()["detail"]
        == "Maintenance mode is active: manual triggers are temporarily disabled."
    )

    # Dry-run, debug, and try-run stay available during maintenance.
    assert client.post(f"/dags/{dag_id}/dry-run", json={}).status_code == 201
    assert client.post(f"/dags/{dag_id}/debug", json={}).status_code == 201
    assert client.post(f"/dags/{dag_id}/try-run", json={"node_id": "n"}).status_code == 201

    # Explicitly unblocking while staying paused allows manual triggers again.
    unblocked = client.put(
        "/admin/settings/scheduler",
        json={"paused": True, "block_manual_triggers": False},
    )
    assert unblocked.status_code == 200, unblocked.text
    assert unblocked.json()["block_manual_triggers"] is False
    assert unblocked.json()["reason"] == "Full freeze"
    assert client.post(f"/dags/{dag_id}/trigger", json={}).status_code == 201

    # Re-enable block, then verify resuming resets block_manual_triggers to False.
    client.put(
        "/admin/settings/scheduler",
        json={"paused": True, "block_manual_triggers": True},
    )
    resumed = client.put("/admin/settings/scheduler", json={"paused": False})
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["block_manual_triggers"] is False
    assert client.post(f"/dags/{dag_id}/trigger", json={}).status_code == 201
