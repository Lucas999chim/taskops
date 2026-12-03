"""Published-task schedules queue one formal run per fire."""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from sqlalchemy import text

from app.config import get_settings
from app.database import get_engine, init_db, reset_engine
from app.services.cronexpr import cron_matches, compile_cron
from app.services.ldap_auth import set_directory

BASH = {
    "nodes": [{"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "true"}}],
    "edges": [],
}


class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


def _clock(monkeypatch, moment: datetime) -> dict[str, datetime]:
    state = {"now": moment}

    def current() -> datetime:
        return state["now"]

    monkeypatch.setattr("app.services.schedule.utcnow", current)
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


def _rewind(dag_id: int, cursor: datetime) -> None:
    with get_engine().begin() as connection:
        connection.execute(
            text("UPDATE dags SET schedule_cursor = :cursor WHERE id = :dag_id"),
            {"cursor": cursor.strftime("%Y-%m-%d %H:%M:%S"), "dag_id": dag_id},
        )


def _hours(start: datetime, count: int) -> list[datetime]:
    return [start + timedelta(hours=offset) for offset in range(count)]


def test_cron_matches_weekday_names_and_rejects_ranges():
    compiled = compile_cron("0 9 * * MON-FRI")
    assert cron_matches(compiled, datetime(2026, 10, 15, 9, 0))
    assert not cron_matches(compiled, datetime(2026, 10, 17, 9, 0))
    assert not cron_matches(compiled, datetime(2026, 10, 15, 8, 0))


def test_unpublished_task_cannot_save_a_schedule(client):
    created = client.post("/dags", json={"name": "draft"})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    refused = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC"},
    )
    assert refused.status_code == 400
    assert refused.json()["detail"] == (
        "This task is unpublished. A schedule can be set only after a version is published."
    )


def test_timezone_menu_names_match_the_api():
    path = Path(__file__).resolve().parents[2] / "frontend" / "lib" / "ianaTimeZones.json"
    names = json.loads(path.read_text())
    assert "Asia/Macau" in names
    assert "UTC" in names
    assert "localtime" not in {name.casefold() for name in names}
    assert "Asia/Calcutta" not in names
    assert "Europe/Kiev" not in names
    for name in names:
        ZoneInfo(name)


def test_schedule_rejects_invalid_cron_timezone_and_time(client):
    dag_id = _publish(client, "checked")
    cron = _save(client, dag_id, {"enabled": True, "cron": "60 * * * *", "timezone": "UTC"})
    assert cron.status_code == 400
    assert cron.json()["detail"] == (
        "Cron expression is invalid. Use 5 fields: minute hour day-of-month month day-of-week."
    )
    short = _save(client, dag_id, {"enabled": True, "cron": "* * *", "timezone": "UTC"})
    assert short.status_code == 400
    zone = _save(client, dag_id, {"enabled": True, "daily_time": "09:00", "timezone": "Not/AZone"})
    assert zone.status_code == 400
    assert zone.json()["detail"] == "Timezone is not a valid IANA name."
    clock = _save(client, dag_id, {"enabled": True, "daily_time": "9:00", "timezone": "UTC"})
    assert clock.status_code == 400
    assert clock.json()["detail"] == "Daily time must be HH:mm in 24-hour form."
    late = _save(client, dag_id, {"enabled": True, "daily_time": "24:00", "timezone": "UTC"})
    assert late.status_code == 400
    empty = _save(client, dag_id, {"enabled": True, "timezone": "UTC"})
    assert empty.status_code == 400
    assert empty.json()["detail"] == (
        "An enabled schedule needs a cron expression or a daily time, and a timezone."
    )
    stored = client.get(f"/dags/{dag_id}/schedule")
    assert stored.status_code == 200, stored.text
    assert stored.json()["enabled"] is False


def test_validate_does_not_persist_and_reports_next_run(client, monkeypatch):
    _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "preview")
    preview = client.post(
        f"/dags/{dag_id}/schedule/validate",
        json={"enabled": True, "cron": "0 9 * * MON-FRI", "timezone": "UTC"},
    )
    assert preview.status_code == 200, preview.text
    assert preview.json()["valid"] is True
    assert preview.json()["next_run_at"] == "2026-10-15T09:00:00+00:00"
    stored = client.get(f"/dags/{dag_id}/schedule")
    assert stored.json()["enabled"] is False
    assert stored.json()["cron"] is None
    invalid = client.post(
        f"/dags/{dag_id}/schedule/validate",
        json={"enabled": True, "cron": "nope", "timezone": "UTC"},
    )
    assert invalid.status_code == 400


def test_put_omits_macau_preview_and_get_lists_macau_times(client, monkeypatch):
    _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "macau-preview")
    saved = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "cron": "30 9 * * *",
            "daily_time": "09:00",
            "timezone": "UTC",
        },
    )
    assert saved.status_code == 200, saved.text
    body = saved.json()
    assert body["next_run_at"] == "2026-10-15T09:00:00+00:00"
    assert "macau_preview" not in body
    seen = client.get(f"/dags/{dag_id}/schedule")
    assert seen.status_code == 200, seen.text
    assert seen.json()["macau_preview"] == {
        "runs": [
            "2026-10-15 09:00 UTC",
            "2026-10-15 09:30 UTC",
        ],
        "more": False,
    }
    assert seen.json()["next_run_at"] == "2026-10-15T09:00:00+00:00"


def test_daily_tick_creates_one_formal_scheduled_run(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "daily")
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC"},
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["enabled"] is True
    assert saved.json()["next_run_at"] == "2026-10-15T09:00:00+00:00"
    listed = client.get("/dags")
    row = next(item for item in listed.json() if item["id"] == dag_id)
    assert row["schedule_enabled"] is True
    assert row["schedule_next_run_at"] == "2026-10-15T09:00:00+00:00"

    clock["now"] = datetime(2026, 10, 15, 8, 30, 0)
    early = client.post("/scheduler/tick")
    assert early.status_code == 200, early.text
    assert early.json()["created_run_ids"] == []

    clock["now"] = datetime(2026, 10, 15, 9, 0, 5)
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    assert len(fired.json()["created_run_ids"]) == 1
    run_id = fired.json()["created_run_ids"][0]
    detail = client.get(f"/runs/{run_id}")
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert body["scheduled"] is True
    assert body["debug"] is False
    assert body["dry_run"] is False
    assert body["triggered_by"] == "scheduler"
    assert body["status"] == "queued"

    again = client.post("/scheduler/tick")
    assert again.json()["created_run_ids"] == []
    history = client.get(f"/dags/{dag_id}/runs")
    assert history.status_code == 200, history.text
    assert [item["id"] for item in history.json()["items"]] == [run_id]
    assert history.json()["items"][0]["scheduled"] is True
    debug = client.get(f"/dags/{dag_id}/debug-runs")
    assert debug.json()["items"] == []
    global_runs = client.get("/runs")
    assert global_runs.json()["items"][0]["scheduled"] is True

    # Rewind the cursor. The fire key still blocks a second run.
    with get_engine().begin() as connection:
        connection.execute(
            text("UPDATE dags SET schedule_cursor = :cursor WHERE id = :dag_id"),
            {"cursor": "2026-10-15 08:00:00", "dag_id": dag_id},
        )
    repeated = client.post("/scheduler/tick")
    assert repeated.json()["created_run_ids"] == []
    assert len(client.get(f"/dags/{dag_id}/runs").json()["items"]) == 1

    audits = client.get("/audits?limit=200").json()["items"]
    assert any(row["action"] == "schedule_updated" for row in audits)
    trigger = next(
        row
        for row in audits
        if row["action"] == "trigger" and row["resource_id"] == str(run_id)
    )
    assert trigger["detail"]["scheduled"] is True
    assert trigger["actor"] == "scheduler"


def test_cron_and_daily_each_fire_once(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "both", concurrency=4)
    saved = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "cron": "30 9 * * *",
            "daily_time": "09:00",
            "timezone": "UTC",
        },
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 10, 15, 9, 30, 5)
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    assert len(fired.json()["created_run_ids"]) == 2
    second = client.post("/scheduler/tick")
    assert second.json()["created_run_ids"] == []
    rows = client.get(f"/dags/{dag_id}/runs").json()["items"]
    assert len(rows) == 2
    assert all(row["scheduled"] is True and row["debug"] is False for row in rows)


def test_disabled_schedule_does_not_fire(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "quiet")
    saved = _save(
        client,
        dag_id,
        {"enabled": False, "daily_time": "09:00", "timezone": "UTC"},
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["enabled"] is False
    assert saved.json()["next_run_at"] is None
    clock["now"] = datetime(2026, 10, 15, 9, 5, 0)
    fired = client.post("/scheduler/tick")
    assert fired.json()["created_run_ids"] == []


def test_concurrency_blocks_a_fire_once_then_the_retry_creates_one_run(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "busy", concurrency=1)
    held = client.post(f"/dags/{dag_id}/trigger", json={})
    assert held.status_code == 201, held.text
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC"},
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 10, 15, 9, 0, 5)
    blocked = client.post("/scheduler/tick")
    assert blocked.json()["created_run_ids"] == []
    again = client.post("/scheduler/tick")
    assert again.json()["created_run_ids"] == []
    audits = client.get("/audits?limit=200").json()["items"]
    rejected = [
        row
        for row in audits
        if row["action"] == "trigger_rejected" and isinstance(row["detail"], dict) and row["detail"].get("scheduled")
    ]
    assert len(rejected) == 1
    cancelled = client.post(f"/runs/{held.json()['id']}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    released = client.post("/scheduler/tick")
    assert len(released.json()["created_run_ids"]) == 1
    follow = client.post("/scheduler/tick")
    assert follow.json()["created_run_ids"] == []
    scheduled = client.get(f"/runs/{released.json()['created_run_ids'][0]}").json()
    assert scheduled["scheduled"] is True
    assert scheduled["debug"] is False


def test_dst_gap_skips_the_missing_local_time(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 3, 8, 6, 0, 0))
    dag_id = _publish(client, "spring")
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "02:30", "timezone": "America/New_York"},
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 3, 8, 8, 0, 0)
    skipped = client.post("/scheduler/tick")
    assert skipped.json()["created_run_ids"] == []
    current = client.get(f"/dags/{dag_id}/schedule")
    assert current.json()["next_run_at"] == "2026-03-09T02:30:00-04:00"
    clock["now"] = datetime(2026, 3, 9, 6, 30, 0)
    fired = client.post("/scheduler/tick")
    assert len(fired.json()["created_run_ids"]) == 1
    assert client.post("/scheduler/tick").json()["created_run_ids"] == []


def test_dst_fold_fires_once(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 11, 1, 4, 0, 0))
    dag_id = _publish(client, "fall")
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "01:30", "timezone": "America/New_York"},
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 11, 1, 7, 0, 0)
    fired = client.post("/scheduler/tick")
    assert len(fired.json()["created_run_ids"]) == 1
    assert client.post("/scheduler/tick").json()["created_run_ids"] == []


def test_viewer_can_read_schedule_and_scheduled_run_but_cannot_write(client):
    set_directory(FakeDirectory({"viewer": ("secret", ["readers"])}))
    assert client.post(
        "/role-mappings",
        json={"ldap_group": "readers", "role": "viewer"},
    ).status_code == 201
    assert client.post("/login-whitelist", json={"username": "viewer"}).status_code == 201
    dag_id = _publish(client, "visible")
    saved = _save(
        client,
        dag_id,
        {"enabled": False, "cron": "0 9 * * *", "timezone": "UTC"},
    )
    assert saved.status_code == 200, saved.text
    logged_in = client.post("/auth/login", json={"username": "viewer", "password": "secret"})
    assert logged_in.status_code == 200, logged_in.text
    headers = {"Authorization": f"Bearer {logged_in.json()['token']}"}
    seen = client.get(f"/dags/{dag_id}/schedule", headers=headers)
    assert seen.status_code == 200, seen.text
    assert seen.json()["cron"] == "0 9 * * *"
    refused = client.put(
        f"/dags/{dag_id}/schedule",
        headers=headers,
        json={"enabled": True, "cron": "0 10 * * *", "timezone": "UTC"},
    )
    assert refused.status_code == 403


def test_worker_poll_ticks_and_still_claims_when_the_tick_fails(monkeypatch):
    order: list[str] = []
    monkeypatch.setattr("app.worker.init_db", lambda: None)
    monkeypatch.setattr(
        "app.worker.tick_schedules",
        lambda: order.append("tick") or {"created_run_ids": []},
    )
    monkeypatch.setattr("app.worker.recover_stale_runs", lambda: order.append("recover"))
    monkeypatch.setattr("app.worker.claim_next_job", lambda: order.append("claim") or None)
    from app.worker import poll_once

    assert poll_once() is None
    assert order == ["tick", "recover", "claim"]

    def boom() -> None:
        order.append("tick")
        raise RuntimeError("tick failed")

    monkeypatch.setattr("app.worker.tick_schedules", boom)
    assert poll_once() is None
    assert order == ["tick", "recover", "claim", "tick", "recover", "claim"]


def test_legacy_tables_gain_schedule_columns(tmp_path, monkeypatch):
    database = tmp_path / "legacy.db"
    raw = sqlite3.connect(database)
    raw.execute(
        """
        CREATE TABLE dags (
            id INTEGER PRIMARY KEY,
            name VARCHAR(255) NOT NULL UNIQUE,
            description TEXT,
            concurrency INTEGER NOT NULL DEFAULT 1,
            pass_output_to_downstream BOOLEAN NOT NULL DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
        )
        """
    )
    raw.execute(
        """
        CREATE TABLE runs (
            id INTEGER PRIMARY KEY,
            dag_id INTEGER NOT NULL,
            dag_version_id INTEGER NOT NULL,
            status VARCHAR(32) NOT NULL,
            triggered_by VARCHAR(255),
            debug BOOLEAN NOT NULL DEFAULT 0,
            try_node_id VARCHAR(255),
            dry_run BOOLEAN NOT NULL DEFAULT 0,
            created_at DATETIME NOT NULL,
            started_at DATETIME,
            finished_at DATETIME,
            worker_id VARCHAR(255),
            heartbeat_at DATETIME,
            requeue_count INTEGER NOT NULL DEFAULT 0
        )
        """
    )
    raw.execute("INSERT INTO dags (name) VALUES ('old')")
    raw.commit()
    raw.close()

    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{database}")
    get_settings.cache_clear()
    reset_engine()
    try:
        init_db()
        with get_engine().connect() as connection:
            dag_columns = {
                row[1] for row in connection.execute(text("PRAGMA table_info(dags)"))
            }
            run_columns = {
                row[1] for row in connection.execute(text("PRAGMA table_info(runs)"))
            }
            tables = {
                row[0]
                for row in connection.execute(
                    text("SELECT name FROM sqlite_master WHERE type = 'table'")
                )
            }
            caught_up = connection.execute(
                text("SELECT schedule_catch_up FROM dags WHERE name = 'old'")
            ).scalar_one()
            legacy_start = connection.execute(
                text("SELECT schedule_start FROM dags WHERE name = 'old'")
            ).scalar_one()
            legacy_end = connection.execute(
                text("SELECT schedule_end FROM dags WHERE name = 'old'")
            ).scalar_one()
        assert "schedule_enabled" in dag_columns
        assert "schedule_catch_up" in dag_columns
        assert caught_up == 1
        assert "schedule_cron" in dag_columns
        assert "schedule_timezone" in dag_columns
        assert "schedule_start" in dag_columns
        assert "schedule_end" in dag_columns
        assert legacy_start is None
        assert legacy_end is None
        assert "scheduled" in run_columns
        assert "schedule_fire_key" in run_columns
        assert "schedule_fires" in tables
        init_db()
    finally:
        reset_engine()
        get_settings.cache_clear()


def test_omitted_catch_up_reads_back_on(client, monkeypatch):
    _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "default-catch-up")
    preview = client.post(
        f"/dags/{dag_id}/schedule/validate",
        json={"enabled": True, "daily_time": "09:00", "timezone": "UTC"},
    )
    assert preview.status_code == 200, preview.text
    assert preview.json()["catch_up"] is True
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC"},
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["catch_up"] is True
    seen = client.get(f"/dags/{dag_id}/schedule")
    assert seen.status_code == 200, seen.text
    assert seen.json()["catch_up"] is True
    assert seen.json()["start"] is None
    assert seen.json()["end"] is None
    audits = client.get("/audits?limit=200").json()["items"]
    updated = next(row for row in audits if row["action"] == "schedule_updated")
    assert updated["detail"] == {
        "enabled": True,
        "cron": None,
        "daily_time": "09:00",
        "timezone": "UTC",
        "catch_up": True,
        "start": None,
        "end": None,
    }
    rejected = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC", "catch_up": None},
    )
    assert rejected.status_code == 422


def test_enabling_at_1130_does_not_queue_the_morning_fire(client, monkeypatch):
    _clock(monkeypatch, datetime(2026, 10, 15, 11, 30, 0))
    for catch_up, name in ((True, "late-on"), (False, "late-off")):
        dag_id = _publish(client, name)
        saved = _save(
            client,
            dag_id,
            {
                "enabled": True,
                "daily_time": "09:00",
                "timezone": "UTC",
                "catch_up": catch_up,
            },
        )
        assert saved.status_code == 200, saved.text
        fired = client.post("/scheduler/tick")
        assert fired.status_code == 200, fired.text
        assert fired.json()["created_run_ids"] == []
        history = client.get(f"/dags/{dag_id}/runs")
        assert history.status_code == 200, history.text
        assert history.json()["total"] == 0
        assert _fire_rows(dag_id) == []


def test_catch_up_on_queues_thirty_two_then_continues(client, monkeypatch):
    moment = datetime(2026, 10, 15, 12, 0, 5)
    _clock(monkeypatch, moment)
    dag_id = _publish(client, "hourly-on", concurrency=64)
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "cron": "0 * * * *", "timezone": "UTC", "catch_up": True},
    )
    assert saved.status_code == 200, saved.text
    _rewind(dag_id, datetime(2026, 10, 13, 12, 0, 0))
    first = client.post("/scheduler/tick")
    assert first.status_code == 200, first.text
    assert len(first.json()["created_run_ids"]) == 32
    earliest = _hours(datetime(2026, 10, 13, 13, 0, 0), 32)
    assert [row["scheduled_for"] for row in _fire_rows(dag_id)] == earliest
    assert _cursor_at(dag_id) == earliest[-1]
    second = client.post("/scheduler/tick")
    assert second.status_code == 200, second.text
    assert len(second.json()["created_run_ids"]) == 16
    assert set(first.json()["created_run_ids"]).isdisjoint(second.json()["created_run_ids"])
    later = _hours(datetime(2026, 10, 14, 21, 0, 0), 16)
    assert [row["scheduled_for"] for row in _fire_rows(dag_id)] == earliest + later
    assert _cursor_at(dag_id) == moment
    history = client.get(f"/dags/{dag_id}/runs")
    assert history.json()["total"] == 48


def test_catch_up_off_queues_only_the_latest_hour(client, monkeypatch):
    moment = datetime(2026, 10, 15, 12, 0, 5)
    _clock(monkeypatch, moment)
    dag_id = _publish(client, "hourly-off", concurrency=64)
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "cron": "0 * * * *", "timezone": "UTC", "catch_up": False},
    )
    assert saved.status_code == 200, saved.text
    _rewind(dag_id, datetime(2026, 10, 13, 12, 0, 0))
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    assert len(fired.json()["created_run_ids"]) == 1
    assert _cursor_at(dag_id) == moment
    fires = _fire_rows(dag_id)
    assert [row["scheduled_for"] for row in fires] == [datetime(2026, 10, 15, 12, 0, 0)]
    assert fires[0]["run_id"] == fired.json()["created_run_ids"][0]
    history = client.get(f"/dags/{dag_id}/runs")
    assert history.json()["total"] == 1
    assert history.json()["items"][0]["scheduled"] is True


def test_catch_up_off_queues_cron_and_daily_at_the_latest_minute(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 6, 0, 0))
    dag_id = _publish(client, "same-minute", concurrency=4)
    saved = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "cron": "0 * * * *",
            "daily_time": "09:00",
            "timezone": "UTC",
            "catch_up": False,
        },
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 10, 15, 9, 0, 5)
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    assert len(fired.json()["created_run_ids"]) == 2
    fires = _fire_rows(dag_id)
    assert [row["scheduled_for"] for row in fires] == [
        datetime(2026, 10, 15, 9, 0, 0),
        datetime(2026, 10, 15, 9, 0, 0),
    ]
    assert [row["kind"] for row in fires] == ["cron", "daily"]
    assert client.get(f"/dags/{dag_id}/runs").json()["total"] == 2


def test_catch_up_toggle_keeps_a_blocked_fire(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "keep-fire", concurrency=1)
    held = client.post(f"/dags/{dag_id}/trigger", json={})
    assert held.status_code == 201, held.text
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC", "catch_up": True},
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 10, 15, 9, 5, 0)
    blocked = client.post("/scheduler/tick")
    assert blocked.status_code == 200, blocked.text
    assert blocked.json()["created_run_ids"] == []
    cursor = _cursor_at(dag_id)
    fires = _fire_rows(dag_id)
    assert cursor == datetime(2026, 10, 15, 8, 0, 0)
    assert len(fires) == 1
    assert fires[0]["run_id"] is None
    clock["now"] = datetime(2026, 10, 15, 9, 30, 0)
    toggled = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC", "catch_up": False},
    )
    assert toggled.status_code == 200, toggled.text
    assert toggled.json()["catch_up"] is False
    assert _cursor_at(dag_id) == cursor
    assert _fire_rows(dag_id) == fires
    cancelled = client.post(f"/runs/{held.json()['id']}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    opened = client.post("/scheduler/tick")
    assert opened.status_code == 200, opened.text
    assert len(opened.json()["created_run_ids"]) == 1
    run_id = opened.json()["created_run_ids"][0]
    assert _fire_rows(dag_id)[0]["run_id"] == run_id
    detail = client.get(f"/runs/{run_id}")
    assert detail.json()["scheduled"] is True
    assert detail.json()["status"] == "queued"


def test_timetable_changes_reset_the_cursor_and_drop_blocked_fires(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    cases = (
        ("noop", {"enabled": True, "daily_time": "09:00", "timezone": "UTC"}, False),
        (
            "cron",
            {
                "enabled": True,
                "cron": "0 10 * * *",
                "daily_time": "09:00",
                "timezone": "UTC",
            },
            False,
        ),
        (
            "daily",
            {"enabled": True, "daily_time": "10:00", "timezone": "UTC"},
            False,
        ),
        (
            "zone",
            {"enabled": True, "daily_time": "09:00", "timezone": "America/New_York"},
            False,
        ),
        (
            "enable",
            {"enabled": True, "daily_time": "09:00", "timezone": "UTC"},
            True,
        ),
    )
    for name, body, disable_first in cases:
        dag_id, held_id = _plant_blocked_fire(client, clock, name)
        later = datetime(2026, 10, 15, 9, 30, 0)
        clock["now"] = later
        if disable_first:
            _set_enabled(dag_id, False)
            seen = client.get(f"/dags/{dag_id}/schedule")
            assert seen.status_code == 200, seen.text
            assert seen.json()["enabled"] is False
        saved = _save(client, dag_id, body)
        assert saved.status_code == 200, saved.text
        assert _cursor_at(dag_id) == later
        assert _fire_rows(dag_id) == []
        holder = client.get(f"/runs/{held_id}")
        assert holder.status_code == 200, holder.text
        assert holder.json()["status"] == "queued"
        _set_enabled(dag_id, False)


def test_turning_catch_up_off_leaves_a_queued_run(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "stay-queued", concurrency=2)
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC", "catch_up": True},
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 10, 15, 9, 5, 0)
    fired = client.post("/scheduler/tick")
    assert len(fired.json()["created_run_ids"]) == 1
    run_id = fired.json()["created_run_ids"][0]
    toggled = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC", "catch_up": False},
    )
    assert toggled.status_code == 200, toggled.text
    detail = client.get(f"/runs/{run_id}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["status"] == "queued"
    assert detail.json()["scheduled"] is True
    assert _fire_rows(dag_id)[0]["run_id"] == run_id


def test_turning_catch_up_back_on_does_not_revive_skipped_times(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 6, 0, 0))
    dag_id = _publish(client, "no-revive", concurrency=8)
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "cron": "0 * * * *", "timezone": "UTC", "catch_up": False},
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 10, 15, 9, 0, 5)
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    assert len(fired.json()["created_run_ids"]) == 1
    assert _cursor_at(dag_id) == datetime(2026, 10, 15, 9, 0, 5)
    latest = datetime(2026, 10, 15, 9, 0, 0)
    assert [row["scheduled_for"] for row in _fire_rows(dag_id)] == [latest]
    turned_on = _save(
        client,
        dag_id,
        {"enabled": True, "cron": "0 * * * *", "timezone": "UTC", "catch_up": True},
    )
    assert turned_on.status_code == 200, turned_on.text
    assert _cursor_at(dag_id) == datetime(2026, 10, 15, 9, 0, 5)
    again = client.post("/scheduler/tick")
    assert again.status_code == 200, again.text
    assert again.json()["created_run_ids"] == []
    assert client.get(f"/dags/{dag_id}/runs").json()["total"] == 1
    assert [row["scheduled_for"] for row in _fire_rows(dag_id)] == [latest]


def test_catch_up_off_moves_the_cursor_when_the_latest_fire_is_blocked(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 6, 0, 0))
    dag_id = _publish(client, "blocked-off", concurrency=1)
    held = client.post(f"/dags/{dag_id}/trigger", json={})
    assert held.status_code == 201, held.text
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "cron": "0 * * * *", "timezone": "UTC", "catch_up": False},
    )
    assert saved.status_code == 200, saved.text
    tick_at = datetime(2026, 10, 15, 9, 0, 5)
    clock["now"] = tick_at
    blocked = client.post("/scheduler/tick")
    assert blocked.status_code == 200, blocked.text
    assert blocked.json()["created_run_ids"] == []
    latest = datetime(2026, 10, 15, 9, 0, 0)
    assert _cursor_at(dag_id) == tick_at
    assert [row["scheduled_for"] for row in _fire_rows(dag_id)] == [latest]
    assert _fire_rows(dag_id)[0]["run_id"] is None
    clock["now"] = datetime(2026, 10, 15, 9, 30, 0)
    turned_on = _save(
        client,
        dag_id,
        {"enabled": True, "cron": "0 * * * *", "timezone": "UTC", "catch_up": True},
    )
    assert turned_on.status_code == 200, turned_on.text
    assert _cursor_at(dag_id) == tick_at
    stalled = client.post("/scheduler/tick")
    assert stalled.status_code == 200, stalled.text
    assert stalled.json()["created_run_ids"] == []
    assert [row["scheduled_for"] for row in _fire_rows(dag_id)] == [latest]
    assert _fire_rows(dag_id)[0]["run_id"] is None
    cancelled = client.post(f"/runs/{held.json()['id']}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    opened = client.post("/scheduler/tick")
    assert opened.status_code == 200, opened.text
    assert len(opened.json()["created_run_ids"]) == 1
    rows = _fire_rows(dag_id)
    assert len(rows) == 1
    assert rows[0]["scheduled_for"] == latest
    assert rows[0]["run_id"] == opened.json()["created_run_ids"][0]
    scheduled = [
        item
        for item in client.get(f"/dags/{dag_id}/runs").json()["items"]
        if item["scheduled"] is True
    ]
    assert len(scheduled) == 1
    audits = client.get("/audits?limit=200").json()["items"]
    rejected = [
        row
        for row in audits
        if row["action"] == "trigger_rejected"
        and isinstance(row["detail"], dict)
        and row["detail"].get("scheduled") is True
    ]
    assert len(rejected) == 1


def test_catch_up_off_skips_the_dst_gap(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 3, 8, 6, 0, 0))
    dag_id = _publish(client, "spring-off")
    saved = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "daily_time": "02:30",
            "timezone": "America/New_York",
            "catch_up": False,
        },
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 3, 8, 8, 0, 0)
    skipped = client.post("/scheduler/tick")
    assert skipped.status_code == 200, skipped.text
    assert skipped.json()["created_run_ids"] == []
    assert client.get(f"/dags/{dag_id}/runs").json()["total"] == 0
    assert _fire_rows(dag_id) == []
    current = client.get(f"/dags/{dag_id}/schedule")
    assert current.json()["next_run_at"] == "2026-03-09T02:30:00-04:00"
    clock["now"] = datetime(2026, 3, 9, 6, 30, 0)
    fired = client.post("/scheduler/tick")
    assert len(fired.json()["created_run_ids"]) == 1


def test_catch_up_on_opens_one_run_per_missed_hour_up_to_concurrency(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "three-hours", concurrency=3)
    assert client.get(f"/dags/{dag_id}").json()["concurrency"] == 3
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "cron": "0 * * * *", "timezone": "UTC", "catch_up": True},
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 10, 15, 11, 0, 5)
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    assert len(fired.json()["created_run_ids"]) == 3
    assert client.get(f"/dags/{dag_id}").json()["concurrency"] == 3
    history = client.get(f"/dags/{dag_id}/runs")
    assert history.json()["total"] == 3
    assert all(item["scheduled"] is True for item in history.json()["items"])
    assert [row["scheduled_for"] for row in _fire_rows(dag_id)] == [
        datetime(2026, 10, 15, 9, 0, 0),
        datetime(2026, 10, 15, 10, 0, 0),
        datetime(2026, 10, 15, 11, 0, 0),
    ]


def test_equal_bounds_fire_that_minute_only(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "bound-equal")
    saved = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "daily_time": "09:00",
            "timezone": "UTC",
            "start": "2026-10-15T09:00",
            "end": "2026-10-15T09:00",
        },
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["start"] == "2026-10-15T09:00"
    assert saved.json()["end"] == "2026-10-15T09:00"
    clock["now"] = datetime(2026, 10, 15, 8, 59, 5)
    early = client.post("/scheduler/tick")
    assert early.status_code == 200, early.text
    assert early.json()["created_run_ids"] == []
    clock["now"] = datetime(2026, 10, 15, 9, 0, 5)
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    assert len(fired.json()["created_run_ids"]) == 1
    assert client.get(f"/dags/{dag_id}/runs").json()["total"] == 1


def test_start_and_end_exclude_the_daily_minute(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    ended = _publish(client, "end-excludes")
    saved = _save(
        client,
        ended,
        {
            "enabled": True,
            "daily_time": "09:00",
            "timezone": "UTC",
            "end": "2026-10-15T08:59",
        },
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 10, 15, 9, 0, 5)
    missed = client.post("/scheduler/tick")
    assert missed.status_code == 200, missed.text
    assert missed.json()["created_run_ids"] == []

    clock["now"] = datetime(2026, 10, 15, 8, 0, 0)
    started = _publish(client, "start-excludes")
    saved = _save(
        client,
        started,
        {
            "enabled": True,
            "daily_time": "09:00",
            "timezone": "UTC",
            "start": "2026-10-15T09:01",
        },
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 10, 15, 9, 0, 5)
    missed = client.post("/scheduler/tick")
    assert missed.status_code == 200, missed.text
    assert missed.json()["created_run_ids"] == []
    assert client.get(f"/dags/{ended}/runs").json()["total"] == 0
    assert client.get(f"/dags/{started}/runs").json()["total"] == 0


def test_end_earlier_than_start_leaves_the_schedule(client, monkeypatch):
    _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "bound-order")
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC"},
    )
    assert saved.status_code == 200, saved.text
    before = client.get(f"/dags/{dag_id}/schedule")
    assert before.status_code == 200, before.text
    refused = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "daily_time": "09:00",
            "timezone": "UTC",
            "start": "2026-10-15T10:00",
            "end": "2026-10-15T09:00",
        },
    )
    assert refused.status_code == 400
    assert refused.json()["detail"] == "End is earlier than Start."
    after = client.get(f"/dags/{dag_id}/schedule")
    assert after.status_code == 200, after.text
    assert after.json() == before.json()


def test_enabling_with_start_does_not_queue_the_morning_fire(client, monkeypatch):
    _clock(monkeypatch, datetime(2026, 10, 15, 11, 30, 0))
    for catch_up, name in ((True, "bound-late-on"), (False, "bound-late-off")):
        dag_id = _publish(client, name)
        saved = _save(
            client,
            dag_id,
            {
                "enabled": True,
                "daily_time": "09:00",
                "timezone": "UTC",
                "catch_up": catch_up,
                "start": "2026-10-15T09:00",
            },
        )
        assert saved.status_code == 200, saved.text
        fired = client.post("/scheduler/tick")
        assert fired.status_code == 200, fired.text
        assert fired.json()["created_run_ids"] == []
        history = client.get(f"/dags/{dag_id}/runs")
        assert history.status_code == 200, history.text
        assert history.json()["total"] == 0
        assert _fire_rows(dag_id) == []


def test_catch_up_keeps_fires_inside_start_and_end(client, monkeypatch):
    moment = datetime(2026, 10, 15, 11, 0, 5)
    _clock(monkeypatch, moment)
    dag_id = _publish(client, "bounded-hours", concurrency=3)
    saved = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "cron": "0 * * * *",
            "timezone": "UTC",
            "catch_up": True,
            "start": "2026-10-15T08:00",
            "end": "2026-10-15T10:00",
        },
    )
    assert saved.status_code == 200, saved.text
    _rewind(dag_id, datetime(2026, 10, 15, 6, 0, 0))
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    assert len(fired.json()["created_run_ids"]) == 3
    scheduled = [row["scheduled_for"] for row in _fire_rows(dag_id)]
    assert scheduled == [
        datetime(2026, 10, 15, 8, 0, 0),
        datetime(2026, 10, 15, 9, 0, 0),
        datetime(2026, 10, 15, 10, 0, 0),
    ]
    assert datetime(2026, 10, 15, 7, 0, 0) not in scheduled
    assert datetime(2026, 10, 15, 11, 0, 0) not in scheduled


def test_preview_label_uses_the_schedule_timezone(client, monkeypatch):
    _clock(monkeypatch, datetime(2026, 10, 14, 23, 0, 0))
    dag_id = _publish(client, "tokyo-preview")
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "Asia/Tokyo"},
    )
    assert saved.status_code == 200, saved.text
    seen = client.get(f"/dags/{dag_id}/schedule")
    assert seen.status_code == 200, seen.text
    label = seen.json()["macau_preview"]["runs"][0]
    assert "Asia/Tokyo" in label
    assert "Asia/Macau" not in label
    assert label == "2026-10-15 09:00 Asia/Tokyo"


def test_dst_gap_bound_is_rejected_and_a_fold_is_kept(client):
    dag_id = _publish(client, "gap-bound")
    gap = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "daily_time": "09:00",
            "timezone": "America/New_York",
            "start": "2026-03-08T02:30",
        },
    )
    assert gap.status_code == 400
    assert gap.json()["detail"] == "Start is not a real local time in this timezone."
    end_gap = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "daily_time": "09:00",
            "timezone": "America/New_York",
            "end": "2026-03-08T02:30",
        },
    )
    assert end_gap.status_code == 400
    assert end_gap.json()["detail"] == "End is not a real local time in this timezone."
    stored = client.get(f"/dags/{dag_id}/schedule")
    assert stored.status_code == 200, stored.text
    assert stored.json()["enabled"] is False
    assert stored.json()["start"] is None
    assert stored.json()["end"] is None
    folded = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "daily_time": "09:00",
            "timezone": "America/New_York",
            "start": "2026-11-01T01:30",
        },
    )
    assert folded.status_code == 200, folded.text
    assert folded.json()["start"] == "2026-11-01T01:30"


def test_bound_text_normalizes_seconds_and_rejects_a_bad_shape(client):
    dag_id = _publish(client, "bound-text")
    saved = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "daily_time": "09:00",
            "timezone": "UTC",
            "start": "2026-10-15T08:00:45",
            "end": "  2026-10-15T18:00:01  ",
        },
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["start"] == "2026-10-15T08:00"
    assert saved.json()["end"] == "2026-10-15T18:00"
    seen = client.get(f"/dags/{dag_id}/schedule")
    assert seen.json()["start"] == "2026-10-15T08:00"
    assert seen.json()["end"] == "2026-10-15T18:00"
    impossible = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "daily_time": "09:00",
            "timezone": "UTC",
            "start": "2026-02-30T09:00",
        },
    )
    assert impossible.status_code == 400
    assert impossible.json()["detail"] == "Start must be YYYY-MM-DDTHH:mm."
    zulu = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "daily_time": "09:00",
            "timezone": "UTC",
            "end": "2026-10-15T09:00Z",
        },
    )
    assert zulu.status_code == 400
    assert zulu.json()["detail"] == "End must be YYYY-MM-DDTHH:mm."
    offset = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "daily_time": "09:00",
            "timezone": "UTC",
            "start": "2026-10-15T09:00:00+00:00",
        },
    )
    assert offset.status_code == 400
    assert offset.json()["detail"] == "Start must be YYYY-MM-DDTHH:mm."
    needs_zone = _save(client, dag_id, {"enabled": False, "start": "2026-10-15T09:00"})
    assert needs_zone.status_code == 400
    assert needs_zone.json()["detail"] == "Start and End need a timezone."
    enabled_bound = _save(client, dag_id, {"enabled": True, "end": "2026-10-15T09:00"})
    assert enabled_bound.status_code == 400
    assert enabled_bound.json()["detail"] == "Start and End need a timezone."
    with_cron = _save(
        client,
        dag_id,
        {"enabled": False, "cron": "0 9 * * *", "start": "2026-10-15T09:00"},
    )
    assert with_cron.status_code == 400
    assert with_cron.json()["detail"] == "A cron expression or daily time needs a timezone."
    unchanged = client.get(f"/dags/{dag_id}/schedule")
    assert unchanged.json()["start"] == "2026-10-15T08:00"
    assert unchanged.json()["end"] == "2026-10-15T18:00"


def test_changing_start_resets_the_cursor_and_catch_up_keeps_it(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id, held_id = _plant_blocked_fire(client, clock, "start-cursor")
    cursor = _cursor_at(dag_id)
    assert cursor == datetime(2026, 10, 15, 8, 0, 0)
    fires = _fire_rows(dag_id)
    later = datetime(2026, 10, 15, 9, 30, 0)
    clock["now"] = later
    toggled = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC", "catch_up": False},
    )
    assert toggled.status_code == 200, toggled.text
    assert _cursor_at(dag_id) == cursor
    assert _fire_rows(dag_id) == fires
    changed = _save(
        client,
        dag_id,
        {
            "enabled": True,
            "daily_time": "09:00",
            "timezone": "UTC",
            "catch_up": False,
            "start": "2026-10-15T09:00",
        },
    )
    assert changed.status_code == 200, changed.text
    assert changed.json()["start"] == "2026-10-15T09:00"
    assert _cursor_at(dag_id) == later
    assert _fire_rows(dag_id) == []
    holder = client.get(f"/runs/{held_id}")
    assert holder.status_code == 200, holder.text
    assert holder.json()["status"] == "queued"


def _plant_blocked_fire(client, clock, name: str) -> tuple[int, int]:
    clock["now"] = datetime(2026, 10, 15, 8, 0, 0)
    dag_id = _publish(client, name, concurrency=1)
    held = client.post(f"/dags/{dag_id}/trigger", json={})
    assert held.status_code == 201, held.text
    saved = _save(
        client,
        dag_id,
        {"enabled": True, "daily_time": "09:00", "timezone": "UTC"},
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 10, 15, 9, 5, 0)
    blocked = client.post("/scheduler/tick")
    assert blocked.status_code == 200, blocked.text
    assert blocked.json()["created_run_ids"] == []
    fires = _fire_rows(dag_id)
    assert len(fires) == 1
    assert fires[0]["run_id"] is None
    return dag_id, held.json()["id"]


def _set_enabled(dag_id: int, enabled: bool) -> None:
    with get_engine().begin() as connection:
        connection.execute(
            text("UPDATE dags SET schedule_enabled = :enabled WHERE id = :dag_id"),
            {"enabled": enabled, "dag_id": dag_id},
        )
