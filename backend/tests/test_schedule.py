"""Published-task schedules queue one formal run per fire."""

from __future__ import annotations

import sqlite3
from datetime import datetime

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
        assert "schedule_enabled" in dag_columns
        assert "schedule_cron" in dag_columns
        assert "schedule_timezone" in dag_columns
        assert "scheduled" in run_columns
        assert "schedule_fire_key" in run_columns
        assert "schedule_fires" in tables
        init_db()
    finally:
        reset_engine()
        get_settings.cache_clear()
