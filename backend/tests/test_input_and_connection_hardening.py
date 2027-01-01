"""Targeted PG16 regression tests for input and connection hardening items."""

from __future__ import annotations

import types
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy import select

from app.api import connection_routes
from app.config import Settings, get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.dag_version import DagVersion
from app.models.host import Host
from app.models.run import Run, RunStatus
from app.services import connection_probe, sql_driver
from app.services.mail_address import MailboxInvalid, parse_address_list
from app.services.operators import python_script
from app.services.operators.process_group import string_env
from app.services.run_files import (
    ARTIFACT_POLICY_FILENAME,
    _ARTIFACT_POLICY_LOCK_FILENAME,
    set_run_artifact_downloadable,
)
from app.services.service_accounts import mint_secret
from app.services.sql_driver import SqlDriverError, init_oracle_thick_mode_if_configured
from tests.rbac_helpers import (
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    grant_task_acl,
    login,
)


def _create_dag(client, name: str, folder_id: int | None = None) -> int:
    body: dict[str, object] = {"name": name, "concurrency": 1}
    if folder_id is not None:
        body["folder_id"] = folder_id
    resp = client.post("/dags", json=body)
    assert resp.status_code == 201, resp.text
    return int(resp.json()["id"])


def test_cross_team_connection_id_rejected_even_with_override_secret(
    client, monkeypatch
) -> None:
    """Item 1: all 4 draft-test endpoints enforce team scope when connection_id is given."""
    team_a = create_team(client, "Hardening Team A")
    team_b = create_team(client, "Hardening Team B")

    ds = client.post(
        "/data-sources",
        json={
            "name": "hardening-ds-a",
            "jdbc_url": "jdbc:postgresql://127.0.0.1:5432/app",
            "driver": "postgresql",
            "password": "stored-ds-password",
            "team_id": team_a,
        },
    ).json()
    host = client.post(
        "/hosts",
        json={
            "name": "hardening-host-a",
            "hostname": "127.0.0.1",
            "port": 22,
            "password": "stored-host-password",
            "team_id": team_a,
        },
    ).json()
    http_conn = client.post(
        "/http-connections",
        json={
            "name": "hardening-http-a",
            "base_url": "https://team-a.example",
            "password": "stored-http-password",
            "team_id": team_a,
        },
    ).json()
    smtp_conn = client.post(
        "/smtp-connections",
        json={
            "name": "hardening-smtp-a",
            "host": "smtp.team-a.example",
            "port": 587,
            "security": "starttls",
            "from_address": "ops@team-a.example",
            "password": "stored-smtp-password",
            "team_id": team_a,
        },
    ).json()

    monkeypatch.setattr(
        connection_routes,
        "visible_connection_team_ids",
        lambda _session, _actor: {team_b},
    )

    for path, payload in (
        (
            "/data-sources/test",
            {
                "connection_id": ds["id"],
                "jdbc_url": "jdbc:postgresql://127.0.0.1:5432/app",
                "password": "caller-override-password",
            },
        ),
        (
            "/hosts/test",
            {
                "connection_id": host["id"],
                "hostname": "127.0.0.1",
                "port": 22,
                "password": "caller-override-password",
            },
        ),
        (
            "/hosts/test",
            {
                "connection_id": host["id"],
                "hostname": "127.0.0.1",
                "port": 22,
                "private_key": "-----BEGIN OPENSSH PRIVATE KEY-----\nCALLER\n-----END OPENSSH PRIVATE KEY-----",
            },
        ),
        (
            "/http-connections/test",
            {
                "connection_id": http_conn["id"],
                "base_url": "https://team-a.example",
                "password": "caller-override-password",
            },
        ),
        (
            "/smtp-connections/test",
            {
                "connection_id": smtp_conn["id"],
                "host": "smtp.team-a.example",
                "port": 587,
                "security": "starttls",
                "from_address": "ops@team-a.example",
                "password": "caller-override-password",
            },
        ),
    ):
        resp = client.post(path, json=payload)
        assert resp.status_code == 403, (path, resp.status_code, resp.text)

    # Also reject nonexistent connection_id even with override secret.
    missing = client.post(
        "/data-sources/test",
        json={
            "connection_id": 999999,
            "jdbc_url": "jdbc:postgresql://127.0.0.1:5432/app",
            "password": "caller-override-password",
        },
    )
    assert missing.status_code == 404, missing.text


def test_probe_host_draft_and_saved_redact_private_key_lines(client, monkeypatch) -> None:
    """Item 2: SSH private_key full string and body lines are redacted from probe errors."""
    key_line_1 = "SECRETPAYLOADLINEONE_1234567890"
    key_line_2 = "SECRETPAYLOADLINETWO_0987654321"
    private_key = (
        "-----BEGIN OPENSSH PRIVATE KEY-----\n"
        f"{key_line_1}\n"
        f"{key_line_2}\n"
        "-----END OPENSSH PRIVATE KEY-----\n"
    )
    password = "secret-ssh-password-value"

    def boom(**_kwargs):
        raise RuntimeError(f"auth failed for key={key_line_1} pw={password}")

    monkeypatch.setattr(connection_probe, "open_ssh_launch_values", boom)
    res = connection_probe.probe_host_draft(
        hostname="127.0.0.1",
        port=22,
        username="ops",
        private_key=private_key,
        password=password,
        extra={},
    )
    assert res["ok"] is False
    assert key_line_1 not in res["error"]
    assert key_line_2 not in res["error"]
    assert password not in res["error"]
    assert "***" in res["error"]

    # Also verify output text returned by _run_ssh_probe redacts key lines.
    class _FakeProcess:
        def wait(self, timeout=None):  # noqa: ARG002
            return 255

    class _FakeLaunch:
        def start(self, cmd, stdout, budget):  # noqa: ARG002
            stdout.write(f"debug: rejected {key_line_2} and {password}\n".encode())
            stdout.flush()
            return _FakeProcess()

        def close(self):
            return None

    monkeypatch.setattr(
        connection_probe,
        "open_ssh_launch_values",
        lambda **_kwargs: _FakeLaunch(),
    )
    res2 = connection_probe.probe_host_draft(
        hostname="127.0.0.1",
        port=22,
        username="ops",
        private_key=private_key,
        password=password,
        extra={},
    )
    assert res2["ok"] is False
    assert key_line_2 not in res2["error"]
    assert password not in res2["error"]
    assert "***" in res2["error"]

    # Saved host probe also redacts decrypted private_key lines.
    created = client.post(
        "/hosts",
        json={
            "name": "hardening-redact-host",
            "hostname": "127.0.0.1",
            "port": 22,
            "username": "ops",
            "private_key": private_key,
            "password": password,
        },
    )
    assert created.status_code == 201, created.text
    host_id = created.json()["id"]
    monkeypatch.setattr(
        connection_probe,
        "open_ssh_launch",
        lambda *_args, **_kwargs: _FakeLaunch(),
    )
    with get_session_factory()() as session:
        assert session.get(Host, host_id) is not None
        res3 = connection_probe.probe_host(session, host_id)
    assert res3["ok"] is False
    assert key_line_2 not in res3["error"]
    assert password not in res3["error"]


def test_parse_address_list_quote_aware_and_rejects_trailing_garbage() -> None:
    """Item 3: ignore <...> inside quotes and reject trailing garbage after >."""
    assert parse_address_list('"Ops <fake@evil.com>" <real@example.com>') == [
        "real@example.com"
    ]
    assert parse_address_list(
        '"Team, Ops <fake@evil.com>" <a@example.com>, "B \\"<x@y.com>\\"" <b@example.com>'
    ) == ["a@example.com", "b@example.com"]
    assert parse_address_list("Ops <ops@example.com>; plain@example.com") == [
        "ops@example.com",
        "plain@example.com",
    ]

    for bad in (
        '"Ops" <real@example.com> garbage',
        '"Ops" <real@example.com> <extra@example.com>',
        '"Ops <fake@evil.com>"',
        'ops> <real@example.com>',
        '"Ops <unclosed> <real@example.com>',
        '"Unclosed <real@example.com>',
    ):
        with pytest.raises(MailboxInvalid):
            parse_address_list(bad)


def test_list_scripts_continues_to_shallow_siblings_after_depth_limit(
    tmp_path: Path, monkeypatch
) -> None:
    """Item 4: hitting LIST_MAX_DEPTH skips only that deep subtree, not siblings."""
    root = tmp_path / "scripts"
    deep = root / "a_deep"
    current = deep
    for level in range(python_script.LIST_MAX_DEPTH + 2):
        current = current / f"lvl_{level}"
        current.mkdir(parents=True)
        (current / f"s_{level}.py").write_text("pass\n", encoding="utf-8")

    sibling = root / "z_sibling"
    sibling.mkdir()
    (sibling / "hello.py").write_text("pass\n", encoding="utf-8")

    monkeypatch.setenv("PYTHON_SCRIPTS_DIR", str(root))
    get_settings.cache_clear()
    try:
        result = python_script.list_scripts()
    finally:
        get_settings.cache_clear()

    assert result["root_configured"] is True
    assert result["truncated"] is True
    assert "z_sibling/hello.py" in result["scripts"]


def test_env_var_key_validation_in_string_env_and_version_publish(client) -> None:
    """Item 5: invalid env keys like 1BAD are rejected in string_env and publish."""
    assert string_env({"VALID_1": "ok", "_UNDERSCORE": "yes"}) == {
        "VALID_1": "ok",
        "_UNDERSCORE": "yes",
    }
    for bad_key in ("1BAD", "BAD-KEY", "BAD KEY", "", "FOO\n"):
        with pytest.raises(ValueError, match="A-Za-z_"):
            string_env({bad_key: "val"})

    dag_id = _create_dag(client, "hardening-env-validation")
    resp = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "b1",
                        "display_name": "Bash",
                        "operator": "bash",
                        "config": {"command": "echo hi", "env": {"1BAD": "x"}},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert resp.status_code == 400, resp.text
    assert "1BAD" in resp.json()["detail"]

    ok_resp = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "b1",
                        "display_name": "Bash",
                        "operator": "bash",
                        "config": {"command": "echo hi", "env": {"GOOD_KEY": "x"}},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert ok_resp.status_code == 201, ok_resp.text


def test_publish_rejects_sql_execute_multi_statement_with_autocommit(client) -> None:
    """Item 6: POST /dags/{id}/versions rejects allow_multi_statement + autocommit."""
    dag_id = _create_dag(client, "hardening-sql-exec-mutex")
    bad = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "s1",
                        "display_name": "SQL",
                        "operator": "sql_execute",
                        "config": {
                            "data_source": "missing-ds",
                            "sql": "SELECT 1",
                            "allow_multi_statement": True,
                            "autocommit": True,
                        },
                    }
                ],
                "edges": [],
            }
        },
    )
    assert bad.status_code == 400, bad.text
    assert "allow_multi_statement" in bad.json()["detail"]
    assert "autocommit" in bad.json()["detail"]

    # Also verify graph.validate_definition catches it on import paths.
    from app.services.graph import validate_definition

    problem = validate_definition(
        {
            "nodes": [
                {
                    "id": "s1",
                    "display_name": "SQL",
                    "operator": "sql_execute",
                    "config": {
                        "allow_multi_statement": True,
                        "autocommit": True,
                    },
                }
            ],
            "edges": [],
        }
    )
    assert problem is not None and "autocommit" in problem


def test_oracle_thick_init_does_not_rewrite_dpy_3010(
    monkeypatch, tmp_path: Path
) -> None:
    """Item 8: init_oracle_thick_mode_if_configured preserves DPY-3010 init error text."""
    lib_dir = tmp_path / "instantclient"
    lib_dir.mkdir()

    class _FakeInitDpy3010:
        def is_thin_mode(self) -> bool:
            return True

        def init_oracle_client(self, *, lib_dir: str, config_dir: str | None = None) -> None:  # noqa: ARG002
            raise RuntimeError("DPY-3010: simulated library init mismatch detail")

    monkeypatch.setattr(sql_driver, "oracledb", _FakeInitDpy3010())

    with pytest.raises(SqlDriverError) as exc_info:
        init_oracle_thick_mode_if_configured(
            Settings(oracle_client_lib_dir=str(lib_dir))
        )
    message = str(exc_info.value)
    assert "DPY-3010: simulated library init mismatch detail" in message
    assert "server version is not supported" not in message


def test_mint_secret_returns_explicit_secret_id(client) -> None:
    """Item 9: mint_secret returns (payload, secret_id) explicitly."""
    dag_id = _create_dag(client, "hardening-mint-secret")
    assert (
        client.post(
            f"/dags/{dag_id}/versions",
            json={
                "definition": {
                    "nodes": [
                        {
                            "id": "n1",
                            "display_name": "Step",
                            "operator": "bash",
                            "config": {"command": "true"},
                        }
                    ],
                    "edges": [],
                },
                "set_active": True,
            },
        ).status_code
        == 201
    )
    sa = client.post("/service-accounts", json={"name": "hardening-sa", "dag_ids": [dag_id]})
    assert sa.status_code == 201, sa.text
    account_id = sa.json()["id"]

    with get_session_factory()() as session:
        payload, secret_id = mint_secret(session, account_id)
        session.commit()

    assert isinstance(secret_id, int)
    assert secret_id in [item["id"] for item in payload["secrets"]]
    assert secret_id != sa.json()["secrets"][0]["id"]


def test_artifact_policy_lockfile_cleaned_up_when_manifest_removed(
    tmp_path: Path,
) -> None:
    """Item 11: empty .taskops-artifact-policy.lock is unlinked when no hidden files remain."""
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    manifest = run_dir / ARTIFACT_POLICY_FILENAME
    lock = run_dir / _ARTIFACT_POLICY_LOCK_FILENAME

    set_run_artifact_downloadable(run_dir, "report.csv", False)
    assert manifest.exists()
    assert lock.exists()

    set_run_artifact_downloadable(run_dir, "report.csv", True)
    assert not manifest.exists()
    assert not lock.exists()


def test_cancel_run_computes_can_tech_before_transition(client, monkeypatch) -> None:
    """Item 12: cancel_run evaluates can_view_technical_logs before _transition."""
    from app.api import run_routes

    dag_id = _create_dag(client, "hardening-cancel-order")
    ver = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "n1",
                        "display_name": "Step",
                        "operator": "bash",
                        "config": {"command": "sleep 1"},
                    }
                ],
                "edges": [],
            },
            "set_active": True,
        },
    )
    assert ver.status_code == 201, ver.text
    queued = client.post(f"/dags/{dag_id}/trigger", json={"inputs": {}})
    assert queued.status_code == 201, queued.text
    run_id = queued.json()["id"]

    order: list[str] = []
    real_can_tech = run_routes.can_view_technical_logs
    real_transition = run_routes._transition

    def wrapped_can_tech(session, actor, target_dag_id):
        order.append("can_tech")
        return real_can_tech(session, actor, target_dag_id)

    def wrapped_transition(session, target_run_id, status, *, actor):
        order.append("transition")
        return real_transition(session, target_run_id, status, actor=actor)

    monkeypatch.setattr(run_routes, "can_view_technical_logs", wrapped_can_tech)
    monkeypatch.setattr(run_routes, "_transition", wrapped_transition)

    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    assert order == ["can_tech", "transition"]


def test_dashboard_summary_hides_failure_cause_from_runner(client) -> None:
    """Item 13: Runner (no task.edit) sees failure_cause=None; Editor/Admin sees it."""
    folder_id = create_folder(client, "Dashboard Folder")
    dag_id = _create_dag(client, "hardening-dash-privacy", folder_id=folder_id)
    ver = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "fail_node",
                        "display_name": "Fail",
                        "operator": "bash",
                        "config": {"command": "exit 1"},
                    }
                ],
                "edges": [],
            },
            "set_active": True,
        },
    )
    assert ver.status_code == 201, ver.text

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    with get_session_factory()() as session:
        version = session.scalars(
            select(DagVersion)
            .where(DagVersion.dag_id == dag_id)
            .order_by(DagVersion.version.desc())
        ).first()
        assert version is not None
        run = Run(
            dag_id=dag_id,
            dag_version_id=version.id,
            status=RunStatus.FAILED,
            triggered_by="local-admin",
            created_at=now - timedelta(minutes=5),
            started_at=now - timedelta(minutes=5),
            finished_at=now - timedelta(minutes=4),
        )
        session.add(run)
        session.flush()
        session.add(
            Attempt(
                run_id=run.id,
                node_id="fail_node",
                attempt_number=1,
                retry_index=0,
                status=RunStatus.FAILED,
                failure_cause="operator_failed",
                created_at=now - timedelta(minutes=5),
            )
        )
        session.commit()
        run_id = run.id

    create_local_user(client, "hardening-runner", "secret")
    grant_folder_acl(client, folder_id, "hardening-runner", "Runner")
    runner_headers = login(client, "hardening-runner", "secret")

    create_local_user(client, "hardening-editor", "secret")
    grant_task_acl(client, dag_id, "hardening-editor", "Editor")
    editor_headers = login(client, "hardening-editor", "secret")

    runner_dash = client.get("/dashboard/summary", headers=runner_headers)
    assert runner_dash.status_code == 200, runner_dash.text
    runner_item = next(
        row for row in runner_dash.json()["issues"]["recent_runs"] if row["run_id"] == run_id
    )
    assert runner_item["failure_cause"] is None

    editor_dash = client.get("/dashboard/summary", headers=editor_headers)
    assert editor_dash.status_code == 200, editor_dash.text
    editor_item = next(
        row for row in editor_dash.json()["issues"]["recent_runs"] if row["run_id"] == run_id
    )
    assert editor_item["failure_cause"] == "operator_failed"

    admin_dash = client.get("/dashboard/summary")
    assert admin_dash.status_code == 200, admin_dash.text
    admin_item = next(
        row for row in admin_dash.json()["issues"]["recent_runs"] if row["run_id"] == run_id
    )
    assert admin_item["failure_cause"] == "operator_failed"
