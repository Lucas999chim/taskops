"""Pinned run inputs: validation before insert, Try versus Start, cron, and Clear."""

from __future__ import annotations

import base64
import json
import sqlite3
from datetime import datetime

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import DatabaseError

from app.config import get_settings
from app.database import get_engine, get_session_factory, init_db, reset_engine
from app.models.run import CLEAR_CONFIRM_TEXT
from app.models.run_input_file import RunInputFile
from app.services.secrets import decrypt_bytes

SECRET = "s3cr3t-value"
FILE_NAME = "secret-report-name.csv"
FILE_BYTES = b"id,v\n1,2\n"


def _definition() -> dict:
    return {
        "nodes": [
            {
                "id": "start",
                "operator": "start",
                "display_name": "Start",
                "config": {},
                "inputs": [
                    {"name": "region", "type": "string", "required": True},
                    {"name": "token", "type": "string", "required": True, "sensitive": True},
                    {"name": "report", "type": "file", "required": False, "sensitive": True},
                ],
            },
            {
                "id": "load",
                "operator": "bash",
                "display_name": "Load",
                "config": {"command": "true"},
                "inputs": [{"name": "limit", "type": "number", "required": True}],
            },
        ],
        "edges": [{"source": "start", "target": "load"}],
        "variables": [{"name": "env", "value": "prod"}],
    }


def _publish(client, name: str, definition: dict | None = None, *, concurrency: int = 1) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": concurrency})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    published = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": _definition() if definition is None else definition},
    )
    assert published.status_code == 201, published.text
    return dag_id


def _file(name: str, data: bytes) -> dict[str, str]:
    return {"name": name, "content_base64": base64.b64encode(data).decode("ascii")}


def _clock(monkeypatch, moment: datetime) -> dict[str, datetime]:
    state = {"now": moment}

    def current() -> datetime:
        return state["now"]

    monkeypatch.setattr("app.services.schedule.utcnow", current)
    return state


def test_invalid_inputs_create_no_run_even_when_concurrency_is_full(client):
    dag_id = _publish(client, "full", concurrency=1)
    body = {"inputs": {"region": "eu", "token": SECRET}}
    first = client.post(f"/dags/{dag_id}/trigger", json=body)
    assert first.status_code == 201, first.text
    assert SECRET not in first.text
    assert "ciphertext" not in first.text
    listed = [row["name"] for row in first.json()["inputs"]]
    assert listed == ["region", "token", "report"]
    token = next(row for row in first.json()["inputs"] if row["name"] == "token")
    assert token == {"name": "token", "type": "string", "sensitive": True}
    assert "value" not in token

    rejected = client.post(f"/dags/{dag_id}/trigger", json={"inputs": {"region": 7}})
    assert rejected.status_code == 422, rejected.text
    detail = rejected.json()["detail"]
    assert detail["reason"] == "inputs_invalid"
    assert {(row["field"], row["code"]) for row in detail["errors"]} == {
        ("region", "type"),
        ("token", "required"),
    }
    assert SECRET not in rejected.text
    assert [row["id"] for row in client.get(f"/dags/{dag_id}/runs").json()["items"]] == [first.json()["id"]]

    audits = client.get("/audits?limit=50").json()["items"]
    assert not any(
        row["action"] == "trigger_rejected" and row["resource_id"] == str(dag_id) for row in audits
    )
    blocked = client.post(f"/dags/{dag_id}/trigger", json=body)
    assert blocked.status_code == 409, blocked.text


def test_empty_schema_starts_and_get_schema_has_no_values(client):
    bare = {
        "nodes": [
            {"id": "start", "operator": "start", "display_name": "Start", "config": {}},
            {
                "id": "load",
                "operator": "bash",
                "display_name": "Load",
                "config": {"command": "true"},
            },
        ],
        "edges": [{"source": "start", "target": "load"}],
    }
    dag_id = _publish(client, "bare", bare, concurrency=2)
    started = client.post(f"/dags/{dag_id}/trigger", json={})
    assert started.status_code == 201, started.text
    assert started.json()["inputs"] == []
    omitted = client.post(f"/dags/{dag_id}/trigger")
    assert omitted.status_code == 201, omitted.text

    schema = client.get(f"/dags/{dag_id}/input-schema")
    assert schema.status_code == 200, schema.text
    body = schema.json()
    assert body["node_id"] == "start"
    assert body["fields"] == []
    assert body["file_encoding"] == "base64"
    assert body["limits"]["max_file_bytes"] == 5 * 1024 * 1024


def test_debug_and_dry_use_start_and_try_uses_the_node(client):
    dag_id = _publish(client, "split")
    definition = _definition()
    missing = client.post(f"/dags/{dag_id}/debug", json={"definition": definition, "inputs": {}})
    assert missing.status_code == 422, missing.text
    assert {row["field"] for row in missing.json()["detail"]["errors"]} == {"region", "token"}
    assert client.get(f"/dags/{dag_id}/debug-runs").json()["items"] == []

    debugged = client.post(
        f"/dags/{dag_id}/debug",
        json={"definition": definition, "inputs": {"region": "eu", "token": SECRET}},
    )
    assert debugged.status_code == 201, debugged.text
    assert [row["name"] for row in debugged.json()["inputs"]] == ["region", "token", "report"]
    assert SECRET not in debugged.text

    dried = client.post(
        f"/dags/{dag_id}/dry-run",
        json={"definition": definition, "inputs": {"region": "eu", "token": SECRET}},
    )
    assert dried.status_code == 201, dried.text
    assert [row["name"] for row in dried.json()["inputs"]] == ["region", "token", "report"]

    tried_missing = client.post(
        f"/dags/{dag_id}/try-run",
        json={"node_id": "load", "definition": definition, "inputs": {"region": "eu", "token": SECRET}},
    )
    assert tried_missing.status_code == 422, tried_missing.text
    assert {(row["field"], row["code"]) for row in tried_missing.json()["detail"]["errors"]} == {
        ("region", "unknown"),
        ("token", "unknown"),
        ("limit", "required"),
    }

    tried = client.post(
        f"/dags/{dag_id}/try-run",
        json={"node_id": "load", "definition": definition, "inputs": {"limit": 3}},
    )
    assert tried.status_code == 201, tried.text
    assert tried.json()["try_node_id"] == "load"
    assert tried.json()["inputs"] == [
        {"name": "limit", "type": "number", "sensitive": False, "value": 3},
    ]
    version = tried.json()["definition"]
    assert version["variables"] == [{"name": "env", "value": "prod"}]
    assert SECRET not in tried.text


def test_get_schema_is_start_unless_a_node_is_named(client):
    dag_id = _publish(client, "schema")
    schema = client.get(f"/dags/{dag_id}/input-schema")
    assert schema.status_code == 200, schema.text
    body = schema.json()
    assert body["node_id"] == "start"
    assert [field["name"] for field in body["fields"]] == ["region", "token", "report"]
    token = next(field for field in body["fields"] if field["name"] == "token")
    assert "default" not in token
    assert SECRET not in schema.text
    node = client.get(f"/dags/{dag_id}/input-schema?node_id=load")
    assert node.status_code == 200, node.text
    assert [field["name"] for field in node.json()["fields"]] == ["limit"]
    start = client.get(f"/dags/{dag_id}/input-schema?node_id=start")
    assert start.status_code == 400
    missing = client.get(f"/dags/{dag_id}/input-schema?node_id=absent")
    assert missing.status_code == 404


def test_cron_rejection_is_audited_once_and_creates_no_run(client, monkeypatch):
    clock = _clock(monkeypatch, datetime(2026, 10, 15, 8, 0, 0))
    dag_id = _publish(client, "cron-inputs")
    saved = client.put(
        f"/dags/{dag_id}/schedule",
        json={"enabled": True, "daily_time": "09:00", "timezone": "UTC"},
    )
    assert saved.status_code == 200, saved.text
    clock["now"] = datetime(2026, 10, 15, 9, 0, 5)
    fired = client.post("/scheduler/tick")
    assert fired.status_code == 200, fired.text
    assert fired.json()["created_run_ids"] == []
    assert client.get(f"/dags/{dag_id}/runs").json()["items"] == []
    audits = [
        row
        for row in client.get("/audits?limit=50").json()["items"]
        if row["action"] == "trigger_rejected" and row["resource_id"] == str(dag_id)
    ]
    assert len(audits) == 1
    assert audits[0]["detail"]["reason"] == "inputs_invalid"
    assert audits[0]["detail"]["errors"] == [
        {"field": "region", "code": "required"},
        {"field": "token", "code": "required"},
    ]
    assert SECRET not in json.dumps(audits)
    again = client.post("/scheduler/tick")
    assert again.json()["created_run_ids"] == []
    audits_again = [
        row
        for row in client.get("/audits?limit=50").json()["items"]
        if row["action"] == "trigger_rejected" and row["resource_id"] == str(dag_id)
    ]
    assert len(audits_again) == 1
    assert client.get(f"/dags/{dag_id}/runs").json()["items"] == []


def test_clear_reuses_the_pin_and_refuses_a_new_body(client):
    dag_id = _publish(client, "clear-inputs")
    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        json={"inputs": {"region": "eu", "token": SECRET}},
    )
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    pinned = triggered.json()["inputs"]
    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text

    refused = client.post(
        f"/runs/{run_id}/clear",
        json={
            "confirm_text": CLEAR_CONFIRM_TEXT,
            "inputs": {"region": "us", "token": "other-secret"},
        },
    )
    assert refused.status_code == 400, refused.text
    assert refused.json()["detail"] == {
        "message": "clear rejected",
        "reason": "inputs_not_editable",
    }
    assert client.get(f"/runs/{run_id}").json()["status"] == "cancelled"
    assert client.get(f"/runs/{run_id}").json()["inputs"] == pinned
    assert "other-secret" not in client.get(f"/runs/{run_id}").text

    cleared = client.post(
        f"/runs/{run_id}/clear",
        json={"confirm_text": CLEAR_CONFIRM_TEXT},
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["status"] == "queued"
    assert cleared.json()["inputs"] == pinned
    assert cleared.json()["id"] == run_id


def test_sensitive_file_bytes_are_not_plaintext_and_updates_abort(client):
    dag_id = _publish(client, "file-pin")
    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        json={
            "inputs": {
                "region": "eu",
                "token": SECRET,
                "report": _file(FILE_NAME, FILE_BYTES),
            }
        },
    )
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    report = next(row for row in triggered.json()["inputs"] if row["name"] == "report")
    assert report == {
        "name": "report",
        "type": "file",
        "sensitive": True,
        "file": {"size": len(FILE_BYTES)},
    }
    assert FILE_NAME not in triggered.text
    assert FILE_BYTES.decode() not in triggered.text

    with get_session_factory()() as session:
        stored = session.scalar(select(RunInputFile).where(RunInputFile.run_id == run_id))
        assert stored is not None
        assert stored.data != FILE_BYTES
        assert decrypt_bytes(stored.data) == FILE_BYTES
        assert FILE_NAME.encode() not in stored.data

    with pytest.raises(DatabaseError):
        with get_engine().begin() as connection:
            connection.execute(
                text("UPDATE runs SET inputs = :inputs WHERE id = :id"),
                {"inputs": '{"region": {"type": "string", "value": "us"}}', "id": run_id},
            )
    with pytest.raises(DatabaseError):
        with get_engine().begin() as connection:
            connection.execute(
                text("DELETE FROM run_input_files WHERE run_id = :id"),
                {"id": run_id},
            )
    assert client.get(f"/runs/{run_id}").json()["inputs"] == triggered.json()["inputs"]
    with get_session_factory()() as session:
        stored = session.scalar(select(RunInputFile).where(RunInputFile.run_id == run_id))
        assert stored is not None
        assert decrypt_bytes(stored.data) == FILE_BYTES


def test_legacy_runs_gain_an_inputs_column(tmp_path, monkeypatch):
    database = tmp_path / "legacy.db"
    raw = sqlite3.connect(database)
    raw.execute(
        """
        CREATE TABLE runs (
            id INTEGER PRIMARY KEY,
            dag_id INTEGER NOT NULL,
            dag_version_id INTEGER NOT NULL,
            status VARCHAR(32) NOT NULL
        )
        """
    )
    raw.commit()
    raw.close()
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{database}")
    get_settings.cache_clear()
    reset_engine()
    try:
        init_db()
        with get_engine().connect() as connection:
            columns = {row[1] for row in connection.execute(text("PRAGMA table_info(runs)"))}
            tables = {
                row[0]
                for row in connection.execute(
                    text("SELECT name FROM sqlite_master WHERE type = 'table'")
                )
            }
        assert "inputs" in columns
        assert "run_input_files" in tables
    finally:
        reset_engine()
        get_settings.cache_clear()
