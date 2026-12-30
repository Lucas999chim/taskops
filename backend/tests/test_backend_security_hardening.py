"""Targeted regression tests for backend security, audit and staging hardening."""

from __future__ import annotations

import json
import logging
import os
import socket
import stat
import threading
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import unquote

import httpx
import pytest
import uvicorn
from sqlalchemy import select

from app.api import connection_routes
from app.config import get_settings
from app.database import get_session_factory
from app.models.access import RbacRole
from app.models.attempt import Attempt
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.models.system_setting import SystemSetting
from app.services import sql_driver
from app.services.access import (
    RBAC_SERVICE_ACCOUNT_ROLE_VERSION_KEY,
    ensure_system_roles,
    role_permission_set,
)
from app.services.execution import execute_claimed_run
from app.services.heartbeat import (
    WORKER_ORACLE_DRIVER_MODES_KEY,
    record_worker_heartbeat,
    record_worker_oracle_driver_mode,
)
from app.services.job_claim import claim_queued_run
from app.services.mail_address import MailboxInvalid, parse_address_list
from app.services.run_files import (
    STAGE_OWNER_FILENAME,
    _copy_staged_file,
    _staging_root,
    run_directory,
    sweep_orphan_staging_directories,
)
from app.services.run_inputs import InputSchemaInvalid, parse_variables
from app.worker import poll_once
from tests.rbac_helpers import create_local_user, create_team, login


class _FakeOracleModule:
    def __init__(self, *, thin: bool) -> None:
        self.thin = thin

    def is_thin_mode(self) -> bool:
        return self.thin


def _definition(*, variables: list[dict] | None = None) -> dict:
    return {
        "nodes": [
            {
                "id": "run",
                "display_name": "Run",
                "operator": "bash",
                "config": {"command": "true"},
            }
        ],
        "edges": [],
        **({"variables": variables} if variables is not None else {}),
    }


def _create_run(client, name: str, *, variables: list[dict] | None = None) -> tuple[int, int, int]:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": _definition(variables=variables), "set_active": True},
    )
    assert version.status_code == 201, version.text
    version_id = int(version.json()["id"])
    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        json={"dag_version_id": version_id, "inputs": {}},
    )
    assert triggered.status_code == 201, triggered.text
    return dag_id, version_id, int(triggered.json()["id"])


def test_authenticated_responses_expose_taskops_user_header(client):
    me = client.get("/auth/me")
    assert me.status_code == 200, me.text
    assert me.headers["x-taskops-user"] == "local-admin"

    create_local_user(client, "header-alice")
    alice_headers = login(client, "header-alice")
    for path in ("/auth/me", "/dags"):
        response = client.get(path, headers=alice_headers)
        assert response.status_code == 200, response.text
        assert response.headers["x-taskops-user"] == "header-alice"

    saved = client.headers.pop("Authorization")
    try:
        anonymous = client.get("/dags")
        assert anonymous.status_code == 401
        assert "x-taskops-user" not in anonymous.headers
        health = client.get("/health")
        assert health.status_code == 200
        assert "x-taskops-user" not in health.headers
        login_response = client.post(
            "/auth/login", json={"username": "header-alice", "password": "secret"}
        )
        assert login_response.status_code == 200
        assert "x-taskops-user" not in login_response.headers
    finally:
        client.headers["Authorization"] = saved


def test_taskops_user_header_percent_encodes_unicode_username(client):
    create_local_user(client, "用户-qa")
    headers = login(client, "用户-qa")

    me = client.get("/auth/me", headers=headers)

    assert me.status_code == 200, me.text
    raw_header = me.headers["x-taskops-user"]
    assert raw_header == "%E7%94%A8%E6%88%B7-qa"
    raw_header.encode("ascii")
    assert unquote(raw_header) == "用户-qa"


def test_taskops_user_header_percent_encodes_crlf_username(client):
    username = "bad\r\nX-Injected: yes"
    create_local_user(client, username)
    headers = login(client, username)

    me = client.get("/auth/me", headers=headers)

    assert me.status_code == 200, me.text
    raw_header = me.headers["x-taskops-user"]
    assert raw_header == "bad%0D%0AX-Injected%3A%20yes"
    assert "\r" not in raw_header
    assert "\n" not in raw_header
    assert "x-injected" not in me.headers
    raw_header.encode("ascii")
    assert unquote(raw_header) == username


def test_taskops_user_header_is_safe_over_real_http(client):
    from app.main import app

    usernames = {
        "用户-qa": "%E7%94%A8%E6%88%B7-qa",
        "bad\r\nX-Injected: yes": "bad%0D%0AX-Injected%3A%20yes",
    }
    tokens: dict[str, str] = {}
    for username in usernames:
        create_local_user(client, username)
        tokens[username] = login(client, username)["Authorization"]

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    port = int(sock.getsockname()[1])
    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=port,
        log_level="error",
        lifespan="off",
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(
        target=server.run, kwargs={"sockets": [sock]}, daemon=True
    )
    thread.start()
    deadline = time.monotonic() + 10
    try:
        while not server.started:
            assert time.monotonic() < deadline, "uvicorn did not start"
            time.sleep(0.05)
        for username, expected in usernames.items():
            response = httpx.get(
                f"http://127.0.0.1:{port}/auth/me",
                headers={"Authorization": tokens[username]},
                timeout=5,
            )
            assert response.status_code == 200, response.text
            assert response.headers["x-taskops-user"] == expected
            assert "x-injected" not in response.headers
            for _name, value in response.headers.raw:
                assert b"\r" not in value
                assert b"\n" not in value
    finally:
        server.should_exit = True
        thread.join(timeout=5)
        sock.close()


def test_worker_oracle_driver_mode_mismatch_and_stale_pruning(client, monkeypatch):
    monkeypatch.setattr(sql_driver, "oracledb", _FakeOracleModule(thin=True))
    fresh = client.get("/admin/system-health")
    assert fresh.status_code == 200, fresh.text
    assert fresh.json() == {
        "oracle_driver_mode": "thin",
        "worker_oracle_driver_mode": None,
        "worker_oracle_driver_modes": {},
        "oracle_driver_mismatch": False,
    }

    monkeypatch.setattr(sql_driver, "oracledb", _FakeOracleModule(thin=False))
    record_worker_heartbeat("worker-thick", active_slots=1, max_slots=4)

    monkeypatch.setattr(sql_driver, "oracledb", _FakeOracleModule(thin=True))
    health = client.get("/admin/system-health").json()
    assert health["oracle_driver_mode"] == "thin"
    assert health["worker_oracle_driver_mode"] == "thick"
    assert health["oracle_driver_mismatch"] is True
    assert health["worker_oracle_driver_modes"]["worker-thick"]["mode"] == "thick"
    dashboard = client.get("/dashboard/summary?range=24h").json()["system_health"]
    assert dashboard["oracle_driver_mode"] == "thin"
    assert dashboard["worker_oracle_driver_mode"] == "thick"
    assert dashboard["oracle_driver_mismatch"] is True

    stale_now = datetime.now(timezone.utc) - timedelta(hours=2)
    record_worker_oracle_driver_mode("worker-stale", "thick", now=stale_now)
    record_worker_oracle_driver_mode("worker-fresh", "thick")
    with get_session_factory()() as session:
        row = session.get(SystemSetting, WORKER_ORACLE_DRIVER_MODES_KEY)
        assert row is not None and isinstance(row.value, dict)
        assert "worker-stale" not in row.value
        assert "worker-fresh" in row.value

    monkeypatch.setattr(sql_driver, "oracledb", _FakeOracleModule(thin=False))
    matching = client.get("/admin/system-health").json()
    assert matching["oracle_driver_mode"] == "thick"
    assert matching["oracle_driver_mismatch"] is False


def test_worker_finalizer_writes_single_run_completed_audit(client):
    dag_id, _version_id, run_id = _create_run(client, "worker-audit")
    assert claim_queued_run(run_id) is not None
    assert execute_claimed_run(run_id) == "success"

    items = client.get(
        "/audits", params={"action": "run_completed", "limit": 100}
    ).json()["items"]
    rows = [row for row in items if row["resource_id"] == str(run_id)]
    assert len(rows) == 1
    assert rows[0]["actor"] == "worker"
    assert rows[0]["resource_type"] == "run"
    assert rows[0]["detail"] == {
        "dag_id": dag_id,
        "from_status": "running",
        "status": "success",
    }


def test_node_mode_worker_finalizer_writes_single_run_completed_audit(
    client, monkeypatch
):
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
        dag_id, _version_id, run_id = _create_run(client, "node-worker-audit")
        assert poll_once() is not None
        with get_session_factory()() as session:
            run = session.get(Run, run_id)
            assert run is not None
            assert run.status == RunStatus.SUCCESS
        rows = [
            row
            for row in client.get(
                "/audits", params={"action": "run_completed", "limit": 100}
            ).json()["items"]
            if row["resource_id"] == str(run_id)
        ]
        assert len(rows) == 1
        assert rows[0]["actor"] == "worker"
        assert rows[0]["detail"] == {
            "dag_id": dag_id,
            "from_status": "running",
            "status": "success",
        }
    finally:
        get_settings.cache_clear()


def test_task_variable_description_is_parsed_and_persisted(client):
    parsed = parse_variables(
        [{"name": "env", "value": "prod", "description": " Target environment "}]
    )
    assert parsed[0].name == "env"
    assert parsed[0].value == "prod"
    assert parsed[0].description == "Target environment"
    assert parse_variables([{"name": "old", "value": "v"}])[0].description is None
    with pytest.raises(InputSchemaInvalid, match="description must be text"):
        parse_variables([{"name": "env", "value": "prod", "description": 3}])

    _dag_id, version_id, _run_id = _create_run(
        client,
        "variable-description",
        variables=[
            {"name": "env", "value": "prod", "description": "Target environment"}
        ],
    )
    with get_session_factory()() as session:
        version = session.get(DagVersion, version_id)
        assert version is not None
        assert version.definition["variables"] == [
            {
                "name": "env",
                "value": "prod",
                "description": "Target environment",
            }
        ]


def test_parse_address_list_rejects_prefix_garbage_and_pseudo_addresses():
    assert parse_address_list('"Ops" <real@example.com>') == ["real@example.com"]
    assert parse_address_list("Ops Team <real@example.com>") == ["real@example.com"]
    assert parse_address_list('"Ops <fake@evil.com>" <real@example.com>') == [
        "real@example.com"
    ]
    for bad in (
        '"Ops" garbage <real@example.com>',
        "evil@attacker.com <real@example.com>",
        "Ops (garbage) <real@example.com>",
        'Ops "Team" <real@example.com>',
    ):
        with pytest.raises(MailboxInvalid):
            parse_address_list(bad)


def test_saved_connection_test_endpoints_enforce_team_scope(client, monkeypatch):
    team_a = create_team(client, "Scope Team A")
    team_b = create_team(client, "Scope Team B")
    created = {
        "data-sources": client.post(
            "/data-sources",
            json={
                "name": "scoped-ds",
                "jdbc_url": "jdbc:postgresql://127.0.0.1:5432/app",
                "password": "secret",
                "team_id": team_a,
            },
        ),
        "hosts": client.post(
            "/hosts",
            json={
                "name": "scoped-host",
                "hostname": "127.0.0.1",
                "port": 22,
                "password": "secret",
                "team_id": team_a,
            },
        ),
        "http-connections": client.post(
            "/http-connections",
            json={
                "name": "scoped-http",
                "base_url": "https://team-a.example",
                "password": "secret",
                "team_id": team_a,
            },
        ),
        "smtp-connections": client.post(
            "/smtp-connections",
            json={
                "name": "scoped-smtp",
                "host": "smtp.team-a.example",
                "port": 587,
                "security": "starttls",
                "from_address": "ops@team-a.example",
                "password": "secret",
                "team_id": team_a,
            },
        ),
    }
    for response in created.values():
        assert response.status_code == 201, response.text

    monkeypatch.setattr(
        connection_routes,
        "visible_connection_team_ids",
        lambda _session, _actor: {team_b},
    )
    for kind, response in created.items():
        connection_id = int(response.json()["id"])
        denied = client.post(f"/{kind}/{connection_id}/test")
        assert denied.status_code == 403, (kind, denied.status_code, denied.text)
    missing = client.post("/smtp-connections/999999/test")
    assert missing.status_code == 404, missing.text


def test_legacy_custom_service_account_role_keeps_permissions(client, caplog):
    custom = ["task.view_logs", "task.view"]
    with get_session_factory()() as session:
        marker = session.get(SystemSetting, RBAC_SERVICE_ACCOUNT_ROLE_VERSION_KEY)
        if marker is not None:
            session.delete(marker)
        role = session.scalar(
            select(RbacRole).where(RbacRole.name == "Service Account")
        )
        assert role is not None
        role.is_system = False
        role.permissions = list(custom)
        session.commit()

    with caplog.at_level(logging.WARNING):
        with get_session_factory()() as session:
            ensure_system_roles(session)
            session.commit()
            role = session.scalar(
                select(RbacRole).where(RbacRole.name == "Service Account")
            )
            assert role is not None
            assert role.is_system is True
            assert sorted(role.permissions or []) == sorted(custom)
            assert role_permission_set(role) == frozenset(custom)
            marker = session.get(
                SystemSetting, RBAC_SERVICE_ACCOUNT_ROLE_VERSION_KEY
            )
            assert marker is not None
    assert any("Service Account" in record.message for record in caplog.records)

    role_id = next(
        row["id"] for row in client.get("/roles").json() if row["name"] == "Service Account"
    )
    reset = client.post(f"/roles/{role_id}/reset")
    assert reset.status_code == 200, reset.text
    assert reset.json()["permissions"] == ["task.trigger", "task.view"]


def test_node_run_batch_clear_rejects_non_positive_dag_ids(client):
    response = client.post(
        "/node-runs/batch-clear",
        json={"filter": {"dag_ids": [-1, 0]}, "dry_run": True},
    )
    assert response.status_code == 422, response.text


def test_copy_staged_file_preserves_safe_mode_bits(tmp_path):
    script = tmp_path / "run.sh"
    script.write_text("#!/bin/sh\necho hi\n", encoding="utf-8")
    os.chmod(script, 0o755)
    copied = tmp_path / "copied.sh"
    _copy_staged_file(script, copied)
    assert stat.S_IMODE(copied.stat().st_mode) == 0o755

    privileged = tmp_path / "privileged.sh"
    privileged.write_text("#!/bin/sh\n", encoding="utf-8")
    os.chmod(privileged, 0o4755)
    safe_copy = tmp_path / "safe.sh"
    _copy_staged_file(privileged, safe_copy)
    assert stat.S_IMODE(safe_copy.stat().st_mode) == 0o755

    private = tmp_path / "private.txt"
    private.write_text("secret", encoding="utf-8")
    os.chmod(private, 0o600)
    private_copy = tmp_path / "private-copy.txt"
    _copy_staged_file(private, private_copy)
    assert stat.S_IMODE(private_copy.stat().st_mode) == 0o600


def test_orphan_staging_sweep_keeps_active_and_removes_orphans(client):
    _dag_id, _version_id, run_id = _create_run(client, "stage-sweep")
    assert claim_queued_run(run_id) is not None
    with get_session_factory()() as session:
        attempt = session.scalar(select(Attempt).where(Attempt.run_id == run_id))
        assert attempt is not None
        attempt_id = attempt.id

    root = _staging_root()
    run_dir = run_directory(1, 2)
    sentinel = run_dir / "keep.txt"
    sentinel.write_text("keep", encoding="utf-8")

    active = root / "to-run-stage-active"
    active.mkdir()
    (active / STAGE_OWNER_FILENAME).write_text(
        json.dumps({"attempt_id": attempt_id, "run_id": run_id}),
        encoding="utf-8",
    )
    old = datetime.now(timezone.utc).timestamp() - 7200
    os.utime(active, (old, old))

    orphan_old = root / "to-run-stage-orphan-old"
    orphan_old.mkdir()
    (orphan_old / "left.txt").write_text("orphan", encoding="utf-8")
    os.utime(orphan_old, (old, old))

    orphan_fresh = root / "to-run-stage-orphan-fresh"
    orphan_fresh.mkdir()

    lost = root / "to-run-stage-lost"
    lost.mkdir()
    (lost / STAGE_OWNER_FILENAME).write_text(
        json.dumps({"attempt_id": 999999, "run_id": 999999}), encoding="utf-8"
    )

    link = root / "to-run-stage-link"
    link.symlink_to(run_dir, target_is_directory=True)

    removed = sweep_orphan_staging_directories()
    assert removed == 3
    assert active.exists()
    assert orphan_fresh.exists()
    assert not orphan_old.exists()
    assert not lost.exists()
    assert not link.is_symlink()
    assert sentinel.read_text(encoding="utf-8") == "keep"
    assert run_dir.exists()

    with get_session_factory()() as session:
        attempt_row = session.get(Attempt, attempt_id)
        assert attempt_row is not None
        attempt_row.status = RunStatus.SUCCESS
        session.commit()
    removed_lost = sweep_orphan_staging_directories()
    assert removed_lost == 1
    assert not active.exists()
    assert sentinel.read_text(encoding="utf-8") == "keep"
