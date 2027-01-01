"""Strict two-channel attempt logs and Runner technical-log isolation."""

from __future__ import annotations

import json
import subprocess
import sys
from datetime import datetime, timedelta
from pathlib import Path

from sqlalchemy import select

from app.database import get_session_factory
from app.models.attempt import LOG_PATH_TEMPLATE, Attempt
from app.models.run import CLEAR_CONFIRM_TEXT, Run, RunStatus
from app.services.logs import (
    LOG_PREFIX,
    append_log,
    attempt_log_file,
    filter_user_log_lines,
    log_channel,
    log_message,
    logged_streams,
    read_log_slice,
    read_log_tail,
    redacting,
)
from app.services.operators.bash import run_bash
from app.services.operators.python import run_python
from app.services.operators.process_group import Budget
from app.services.operators.ssh import run_ssh
from tests.rbac_helpers import create_local_user, grant_task_acl, login

MULTI_NODE_DEF = {
    "nodes": [
        {"id": "start", "display_name": "Start", "operator": "start", "config": {}},
        {
            "id": "py_ok",
            "display_name": "Python Report",
            "operator": "python",
            "config": {"code": "print('Report ready')"},
        },
        {
            "id": "bash_ok",
            "display_name": "Bash Step",
            "operator": "bash",
            "config": {"command": "echo done"},
        },
        {
            "id": "sql_ok",
            "display_name": "SQL Execute",
            "operator": "sql_execute",
            "config": {},
        },
        {
            "id": "sql_export_ok",
            "display_name": "SQL Export",
            "operator": "sql_export",
            "config": {},
        },
        {
            "id": "sftp_ok",
            "display_name": "SFTP Upload",
            "operator": "sftp",
            "config": {},
        },
        {
            "id": "email_ok",
            "display_name": "Send Email",
            "operator": "send_email",
            "config": {},
        },
        {
            "id": "sql_fail",
            "display_name": "SQL Failing",
            "operator": "sql_execute",
            "config": {},
        },
    ],
    "edges": [
        {"source": "start", "target": "py_ok"},
        {"source": "py_ok", "target": "bash_ok"},
        {"source": "bash_ok", "target": "sql_ok"},
        {"source": "sql_ok", "target": "sql_export_ok"},
        {"source": "sql_export_ok", "target": "sftp_ok"},
        {"source": "sftp_ok", "target": "email_ok"},
        {"source": "email_ok", "target": "sql_fail"},
    ],
}


def _seed_multi_node_run(client, name: str = "runner-isolation"):
    created = client.post("/dags", json={"name": name, "concurrency": 10})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": MULTI_NODE_DEF},
    )
    assert version.status_code == 201, version.text
    version_id = version.json()["id"]
    moment = datetime(2026, 12, 26, 12, 0, 0)
    with get_session_factory()() as session:
        run = Run(
            dag_id=dag_id,
            dag_version_id=version_id,
            status=RunStatus.FAILED,
            triggered_by="local-admin",
            created_at=moment,
            started_at=moment,
            finished_at=moment + timedelta(seconds=30),
        )
        session.add(run)
        session.flush()
        nodes_spec = [
            ("start", RunStatus.SUCCESS, 0, 1, None, None),
            ("py_ok", RunStatus.SUCCESS, 1, 5, None, None),
            ("bash_ok", RunStatus.SUCCESS, 5, 8, None, None),
            ("sql_ok", RunStatus.SUCCESS, 8, 12, None, None),
            ("sql_export_ok", RunStatus.SUCCESS, 12, 16, None, None),
            ("sftp_ok", RunStatus.SUCCESS, 16, 20, None, None),
            ("email_ok", RunStatus.SUCCESS, 20, 22, None, None),
            (
                "sql_fail",
                RunStatus.FAILED,
                22,
                29,
                "psycopg2.OperationalError: password auth failed for secret-db.internal",
                "exception",
            ),
        ]
        attempt_map: dict[str, int] = {}
        for node_id, st, start_s, end_s, err, cause in nodes_spec:
            attempt = Attempt(
                run_id=run.id,
                node_id=node_id,
                attempt_number=1,
                retry_index=0,
                status=st,
                read_only=False,
                created_at=moment + timedelta(seconds=start_s),
                started_at=moment + timedelta(seconds=start_s),
                finished_at=moment + timedelta(seconds=end_s),
                error_summary=err,
                failure_cause=cause,
                sensor_state=(
                    {"kind": "sql", "__summary__": "internal host=secret-db.internal"}
                    if node_id == "sql_fail"
                    else None
                ),
            )
            session.add(attempt)
            session.flush()
            attempt_map[node_id] = attempt.id
        session.commit()
        run_id = run.id
    return dag_id, run_id, attempt_map


def _write_log(dag_id: int, run_id: int, attempt_id: int, content: str) -> None:
    path = attempt_log_file(dag_id, run_id, attempt_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def test_log_channel_fail_closed_and_redaction(tmp_path: Path):
    log_path = tmp_path / "attempt.log"
    secret = "super-secret-value-99"
    with redacting([secret]):
        append_log(log_path, f"User output token={secret}", level="INFO", channel="user")
        append_log(log_path, f"Tech diag token={secret}", level="INFO", channel="technical")
        append_log(log_path, "Default channel line", level="INFO")

    lines = log_path.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 3
    assert " INFO [USER] - User output token=***" in lines[0]
    assert " INFO - Tech diag token=***" in lines[1]
    assert " INFO - Default channel line" in lines[2]
    assert all(LOG_PREFIX.fullmatch(line) for line in lines)
    assert secret not in log_path.read_text(encoding="utf-8")

    assert log_channel(lines[0]) == "user"
    assert log_channel(lines[1]) == "technical"
    assert log_channel(lines[2]) == "technical"
    assert log_channel("[2026-12-26T12:00:00.000Z] INFO [TECH] - tagged tech") == "technical"
    assert log_channel("legacy untagged plain text") == "technical"
    assert log_message(lines[0]) == "User output token=***"

    filtered = filter_user_log_lines("\n".join(lines + ["legacy line"]))
    assert filtered == lines[0] + "\n"


def test_logged_streams_separates_stdout_stderr_and_demotes_protocol_lines(tmp_path: Path):
    log_path = tmp_path / "streams.log"
    secret = "my-ssh-pass-77"
    code = (
        "import sys\n"
        f"print('hello runner {secret}')\n"
        "print('XCOM {\"rows\": 12}')\n"
        "print('BRANCH [\"next_node\"]')\n"
        f"print('traceback detail {secret}', file=sys.stderr)\n"
    )
    with redacting([secret]):
        with logged_streams(log_path, demote_protocol_lines=True) as (out_h, err_h):
            proc = subprocess.Popen(
                [sys.executable, "-c", code],
                stdout=out_h,
                stderr=err_h,
            )
            assert proc.wait(timeout=10) == 0

    raw = log_path.read_text(encoding="utf-8")
    assert secret not in raw
    user_only = filter_user_log_lines(raw)
    assert "hello runner ***" in user_only
    assert "XCOM" not in user_only
    assert "BRANCH" not in user_only
    assert "traceback detail" not in user_only
    assert "XCOM" in raw
    assert "BRANCH" in raw
    assert "traceback detail ***" in raw


def test_operators_route_stdout_to_user_and_internals_to_technical(tmp_path: Path):
    class _NeverCancel:
        cancelled = False

        def bind_process_group(self, _pid: int) -> None:
            pass

    cancel = _NeverCancel()

    py_log = tmp_path / "py.log"
    outcome = run_python(
        source=(
            "import sys\n"
            "print('py user line')\n"
            "print('XCOM {\"k\": \"v\"}')\n"
            "print('py stderr internal', file=sys.stderr)\n"
        ),
        log_path=py_log,
        cancel=cancel,
        timeout_seconds=10,
        cwd=str(tmp_path),
    )
    assert outcome.status == "success"
    py_user = filter_user_log_lines(py_log.read_text(encoding="utf-8"))
    assert "py user line" in py_user
    assert "started python" not in py_user
    assert "exited with code" not in py_user
    assert "XCOM" not in py_user
    assert "py stderr internal" not in py_user

    bash_log = tmp_path / "bash.log"
    outcome = run_bash(
        command="echo 'bash user line'; echo 'bash err line' >&2",
        log_path=bash_log,
        cancel=cancel,
        timeout_seconds=10,
        cwd=str(tmp_path),
    )
    assert outcome.status == "success"
    bash_user = filter_user_log_lines(bash_log.read_text(encoding="utf-8"))
    assert "bash user line" in bash_user
    assert "started bash" not in bash_user
    assert "bash err line" not in bash_user

    class _FakeLaunch:
        hostname = "internal.db.local"
        port = 22
        username = "ops"
        extra_note = "ProxyJump=bastion.local"

        def start(self, command: str, stdout, _budget: Budget, stderr=None):
            return subprocess.Popen(
                ["bash", "-lc", command],
                stdout=stdout,
                stderr=subprocess.STDOUT if stderr is None else stderr,
                start_new_session=True,
            )

    ssh_log = tmp_path / "ssh.log"
    outcome = run_ssh(
        launch=_FakeLaunch(),
        command="echo 'ssh user line'; echo 'ssh warn' >&2",
        log_path=ssh_log,
        cancel=cancel,
        timeout_seconds=10,
    )
    assert outcome.status == "success"
    ssh_user = filter_user_log_lines(ssh_log.read_text(encoding="utf-8"))
    assert "ssh user line" in ssh_user
    assert "internal.db.local" not in ssh_user
    assert "bastion.local" not in ssh_user
    assert "ssh warn" not in ssh_user


def test_read_log_tail_and_slice_user_only_ignore_trailing_tech_and_partial_lines(
    client, monkeypatch
):
    dag_id, run_id, attempts = _seed_multi_node_run(client, name="tail-slice-user")
    aid = attempts["py_ok"]
    user_line = "[2026-12-26T12:00:01.000Z] INFO [USER] - early user output\n"
    tech_block = "".join(
        f"[2026-12-26T12:00:02.{i:03d}Z] INFO - tech noise {i} {'x' * 80}\n"
        for i in range(40)
    )
    legacy = "legacy untagged secret line\n"
    _write_log(dag_id, run_id, aid, legacy + user_line + tech_block)

    tail_text, truncated, size_bytes = read_log_tail(
        dag_id, run_id, aid, 128, user_only=True
    )
    assert tail_text == user_line
    assert truncated is False
    assert size_bytes == len(user_line.encode("utf-8"))

    # Small chunk boundary must never leak partial lines or skip user lines.
    monkeypatch.setattr("app.services.logs.LOG_READ_LIMIT", 40)
    collected = ""
    offset = 0
    for _ in range(200):
        chunk, next_offset, eof = read_log_slice(
            dag_id, run_id, aid, offset, user_only=True
        )
        assert "tech noise" not in chunk
        assert "legacy" not in chunk
        collected += chunk
        if eof:
            break
        assert next_offset > offset
        offset = next_offset
    assert collected == user_line


def test_runner_api_isolation_and_editor_toggle(client):
    dag_id, run_id, attempts = _seed_multi_node_run(client, name="api-iso")

    _write_log(
        dag_id,
        run_id,
        attempts["py_ok"],
        "legacy plain secret line\n"
        "[2026-12-26T12:00:01.000Z] INFO - started python\n"
        "[2026-12-26T12:00:01.100Z] INFO [USER] - Exported 42 rows\n"
        "[2026-12-26T12:00:01.200Z] ERROR - Traceback: host=secret-db.internal\n",
    )
    _write_log(
        dag_id,
        run_id,
        attempts["sql_ok"],
        "[2026-12-26T12:00:08.000Z] INFO - SELECT secret_col FROM internal_tbl\n",
    )
    _write_log(
        dag_id,
        run_id,
        attempts["sql_fail"],
        "[2026-12-26T12:00:22.000Z] ERROR - psycopg2.OperationalError: secret-db.internal\n",
    )

    # This test exercises log-channel isolation with the DAG visible; the
    # default no-view-DAG behavior for Viewer and Runner has its own coverage.
    runner_dag_role = client.post(
        "/roles",
        json={
            "name": "Runner DAG Observer",
            "permissions": [
                "task.view",
                "task.view_dag",
                "task.view_node_runs",
                "task.download_artifacts",
                "task.trigger",
            ],
        },
    )
    assert runner_dag_role.status_code == 201, runner_dag_role.text
    viewer_dag_role = client.post(
        "/roles",
        json={
            "name": "Viewer DAG Observer",
            "permissions": [
                "task.view",
                "task.view_dag",
                "task.view_node_runs",
                "task.download_artifacts",
            ],
        },
    )
    assert viewer_dag_role.status_code == 201, viewer_dag_role.text
    create_local_user(client, "runner-u")
    grant_task_acl(client, dag_id, "runner-u", "Runner DAG Observer")
    runner_headers = login(client, "runner-u")

    create_local_user(client, "viewer-u")
    grant_task_acl(client, dag_id, "viewer-u", "Viewer DAG Observer")
    viewer_headers = login(client, "viewer-u")

    create_local_user(client, "editor-u")
    grant_task_acl(client, dag_id, "editor-u", "Editor")
    editor_headers = login(client, "editor-u")

    py_aid = attempts["py_ok"]
    sql_fail_aid = attempts["sql_fail"]

    # Runner bypass attempts on attempt log JSON + download.
    for headers in (runner_headers, viewer_headers):
        for params in (
            {},
            {"view": "all"},
            {"view": "technical"},
            {"view": "output"},
        ):
            res = client.get(
                f"/runs/{run_id}/attempts/{py_aid}/log",
                headers=headers,
                params=params,
            )
            assert res.status_code == 200, res.text
            body = res.json()
            assert body["can_view_technical_logs"] is False
            assert body["view"] == "output"
            assert body["log_path"] is None
            assert "Exported 42 rows" in body["content"]
            assert "started python" not in body["content"]
            assert "Traceback" not in body["content"]
            assert "secret-db.internal" not in body["content"]
            assert "legacy plain secret line" not in body["content"]

        dl = client.get(
            f"/runs/{run_id}/attempts/{py_aid}/log",
            headers=headers,
            params={"download": "true", "view": "all"},
        )
        assert dl.status_code == 200, dl.text
        assert "Exported 42 rows" in dl.text
        assert "started python" not in dl.text
        assert "secret-db.internal" not in dl.text
        assert "legacy plain secret line" not in dl.text

        fail_dl = client.get(
            f"/runs/{run_id}/attempts/{sql_fail_aid}/log",
            headers=headers,
            params={"download": "true", "view": "all"},
        )
        assert fail_dl.status_code == 200
        assert fail_dl.text == ""

        # Aggregated /runs/{id}/logs forced to output, statuses preserved.
        rlogs = client.get(
            f"/runs/{run_id}/logs",
            headers=headers,
            params={"view": "all"},
        )
        assert rlogs.status_code == 200, rlogs.text
        rbody = rlogs.json()
        assert rbody["can_view_technical_logs"] is False
        assert rbody["view"] == "output"
        by_node = {row["node_id"]: row for row in rbody["nodes"]}
        assert set(by_node) == {
            "start",
            "py_ok",
            "bash_ok",
            "sql_ok",
            "sql_export_ok",
            "sftp_ok",
            "email_ok",
            "sql_fail",
        }
        assert by_node["py_ok"]["status"] == "success"
        assert by_node["py_ok"]["duration_ms"] == 4000
        assert "Exported 42 rows" in by_node["py_ok"]["log"]
        assert "started python" not in by_node["py_ok"]["log"]
        assert "legacy plain" not in by_node["py_ok"]["log"]
        assert by_node["sql_ok"]["status"] == "success"
        assert by_node["sql_ok"]["duration_ms"] == 4000
        assert by_node["sql_ok"]["log"] == ""
        assert by_node["sql_fail"]["status"] == "failed"
        assert by_node["sql_fail"]["duration_ms"] == 7000
        assert by_node["sql_fail"]["log"] == ""
        assert by_node["sql_fail"]["failure_cause"] is None
        assert "secret-db.internal" not in (by_node["sql_fail"]["error"] or "")
        assert "psycopg2" not in (by_node["sql_fail"]["error"] or "")
        assert "Node failed." in (by_node["sql_fail"]["error"] or "")

        # Run detail sanitizes technical errors/state while keeping statuses.
        detail = client.get(f"/runs/{run_id}", headers=headers)
        assert detail.status_code == 200, detail.text
        dbody = detail.json()
        assert dbody["can_view_technical_logs"] is False
        att_by_node = {a["node_id"]: a for a in dbody["attempts"]}
        assert att_by_node["sql_fail"]["status"] == "failed"
        assert att_by_node["sql_fail"]["log_path"] is None
        assert att_by_node["sql_fail"]["failure_cause"] is None
        assert att_by_node["sql_fail"]["sensor_state"] is None
        assert att_by_node["sql_fail"]["reschedule_summary"] is None
        assert "secret-db.internal" not in (att_by_node["sql_fail"]["error_summary"] or "")

        # /node-runs sanitizes technical error_summary while keeping statuses & durations.
        nruns = client.get(f"/node-runs?dag_id={dag_id}", headers=headers)
        assert nruns.status_code == 200, nruns.text
        items_by_node = {row["node_id"]: row for row in nruns.json()["items"]}
        assert items_by_node["sql_fail"]["status"] == "failed"
        assert items_by_node["sql_fail"]["duration_ms"] == 7000
        assert items_by_node["sql_fail"]["reschedule_summary"] is None
        assert "secret-db.internal" not in (items_by_node["sql_fail"]["error_summary"] or "")
        assert "Node failed." in (items_by_node["sql_fail"]["error_summary"] or "")

    # Editor & Global Admin can read both All logs and Output only.
    for headers in (editor_headers, {}):
        all_res = client.get(
            f"/runs/{run_id}/attempts/{py_aid}/log",
            headers=headers,
        )
        assert all_res.status_code == 200
        assert all_res.json()["can_view_technical_logs"] is True
        assert all_res.json()["view"] == "all"
        assert "started python" in all_res.json()["content"]
        assert "Exported 42 rows" in all_res.json()["content"]
        assert "secret-db.internal" in all_res.json()["content"]

        out_res = client.get(
            f"/runs/{run_id}/attempts/{py_aid}/log",
            headers=headers,
            params={"view": "output"},
        )
        assert out_res.status_code == 200
        assert out_res.json()["can_view_technical_logs"] is True
        assert out_res.json()["view"] == "output"
        assert "Exported 42 rows" in out_res.json()["content"]
        assert "started python" not in out_res.json()["content"]

        raw_dl = client.get(
            f"/runs/{run_id}/attempts/{py_aid}/log",
            headers=headers,
            params={"download": "true"},
        )
        assert raw_dl.status_code == 200
        assert "started python" in raw_dl.text
        assert "secret-db.internal" in raw_dl.text

        rlogs_all = client.get(f"/runs/{run_id}/logs", headers=headers)
        assert rlogs_all.json()["can_view_technical_logs"] is True
        by_node = {row["node_id"]: row for row in rlogs_all.json()["nodes"]}
        assert "secret-db.internal" in by_node["sql_fail"]["error"]
        assert by_node["sql_fail"]["failure_cause"] == "exception"

        rlogs_out = client.get(
            f"/runs/{run_id}/logs",
            headers=headers,
            params={"view": "output"},
        )
        assert rlogs_out.json()["view"] == "output"
        assert "started python" not in {
            row["node_id"]: row for row in rlogs_out.json()["nodes"]
        }["py_ok"]["log"]

    # Confirm trigger by Runner returns sanitized run payload too.
    trig = client.post(f"/dags/{dag_id}/trigger", headers=runner_headers, json={})
    assert trig.status_code == 201, trig.text
    assert trig.json()["can_view_technical_logs"] is False
    assert all(a["log_path"] is None for a in trig.json()["attempts"])


OPERATOR_MUTATION_DEF = {
    "nodes": [
        {"id": "start", "display_name": "Start", "operator": "start", "config": {}},
        {
            "id": "bash_fail",
            "display_name": "Bash Fail",
            "operator": "bash",
            "config": {"command": "echo 'bash step' >&2; exit 42"},
        },
        {
            "id": "sql_fail",
            "display_name": "SQL Fail",
            "operator": "sql_execute",
            "config": {},
        },
    ],
    "edges": [
        {"source": "start", "target": "bash_fail"},
        {"source": "bash_fail", "target": "sql_fail"},
    ],
}

_BASH_SECRET = "BASH_FAIL_STDERR_SECRET_123"
_SQL_SECRET = "nonexistent_secret_table_xyz_999"
_RESCHEDULE_SECRET = "internal-reschedule-host.local"


def _seed_operator_mutation_dag(client, name: str):
    created = client.post("/dags", json={"name": name, "concurrency": 10})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": OPERATOR_MUTATION_DEF},
    )
    assert version.status_code == 201, version.text
    version_id = version.json()["id"]
    return dag_id, version_id


def _seed_failed_formal_run(dag_id: int, version_id: int) -> int:
    moment = datetime(2026, 12, 27, 0, 30, 0)
    with get_session_factory()() as session:
        run = Run(
            dag_id=dag_id,
            dag_version_id=version_id,
            status=RunStatus.FAILED,
            debug=False,
            dry_run=False,
            triggered_by="local-admin",
            created_at=moment,
            started_at=moment,
            finished_at=moment + timedelta(seconds=20),
        )
        session.add(run)
        session.flush()
        specs = [
            ("start", RunStatus.SUCCESS, 0, 2, None, None, None),
            (
                "bash_fail",
                RunStatus.FAILED,
                2,
                10,
                f"bash exited with code 42: echo '{_BASH_SECRET}' >&2; exit 42",
                "operator_failed",
                {"kind": "bash", "__summary__": f"retry host={_RESCHEDULE_SECRET}"},
            ),
            (
                "sql_fail",
                RunStatus.FAILED,
                10,
                20,
                f'sql_execute failed: relation "{_SQL_SECRET}" does not exist',
                "operator_failed",
                {"kind": "sql", "__summary__": f"wait host={_RESCHEDULE_SECRET}"},
            ),
        ]
        for node_id, st, start_s, end_s, err, cause, sensor in specs:
            attempt = Attempt(
                run_id=run.id,
                node_id=node_id,
                attempt_number=1,
                retry_index=0,
                status=st,
                read_only=False,
                created_at=moment + timedelta(seconds=start_s),
                started_at=moment + timedelta(seconds=start_s),
                finished_at=moment + timedelta(seconds=end_s),
                error_summary=err,
                failure_cause=cause,
                sensor_state=sensor,
            )
            session.add(attempt)
            session.flush()
            attempt.log_path = LOG_PATH_TEMPLATE.format(
                dag_id=dag_id,
                run_id=run.id,
                attempt_id=attempt.id,
            )
        session.commit()
        return run.id


def _assert_sanitized_run_payload(body: dict) -> None:
    assert body["can_view_technical_logs"] is False
    attempts = body["attempts"]
    assert attempts
    for attempt in attempts:
        assert attempt["log_path"] is None
        assert attempt["failure_cause"] is None
        assert attempt["reschedule_summary"] is None
        assert attempt["sensor_state"] is None
        if attempt["status"] == "failed":
            assert "Node failed." in (attempt["error_summary"] or "")
    serialized = json.dumps(body)
    assert _BASH_SECRET not in serialized
    assert _SQL_SECRET not in serialized
    assert _RESCHEDULE_SECRET not in serialized


def test_operator_mutation_endpoints_sanitize_run_payload(client):
    dag_id, version_id = _seed_operator_mutation_dag(client, "op-mutate-iso")

    # Custom role with clear + mark_success but WITHOUT task.view_logs stays sanitized.
    no_logs_role = client.post(
        "/roles",
        json={
            "name": "Recovery No Logs",
            "permissions": [
                "task.view",
                "task.view_dag",
                "task.trigger",
                "task.cancel",
                "task.clear",
                "task.mark_success",
            ],
        },
    )
    assert no_logs_role.status_code == 201, no_logs_role.text
    create_local_user(client, "recovery-no-logs")
    grant_task_acl(client, dag_id, "recovery-no-logs", "Recovery No Logs")
    op_headers = login(client, "recovery-no-logs")

    create_local_user(client, "operator-iso")
    grant_task_acl(client, dag_id, "operator-iso", "Operator")
    full_operator_headers = login(client, "operator-iso")

    create_local_user(client, "editor-iso")
    grant_task_acl(client, dag_id, "editor-iso", "Editor")
    editor_headers = login(client, "editor-iso")

    # 1. Operator calls POST /runs/{run_id}/clear (cascade=true)
    clear_run_id = _seed_failed_formal_run(dag_id, version_id)
    clear_res = client.post(
        f"/runs/{clear_run_id}/clear",
        headers=op_headers,
        json={
            "confirm_text": CLEAR_CONFIRM_TEXT,
            "node_id": "bash_fail",
            "cascade": True,
        },
    )
    assert clear_res.status_code == 200, clear_res.text
    clear_body = clear_res.json()
    _assert_sanitized_run_payload(clear_body)
    assert any(a["node_id"] == "sql_fail" and a["read_only"] and a["status"] == "failed" for a in clear_body["attempts"])
    assert any(a["node_id"] == "bash_fail" and not a["read_only"] and a["status"] == "queued" for a in clear_body["attempts"])

    # 2. Operator calls POST /runs/{run_id}/nodes/{node_id}/mark-success
    node_ms_run_id = _seed_failed_formal_run(dag_id, version_id)
    node_ms_res = client.post(
        f"/runs/{node_ms_run_id}/nodes/bash_fail/mark-success",
        headers=op_headers,
    )
    assert node_ms_res.status_code == 200, node_ms_res.text
    node_ms_body = node_ms_res.json()
    _assert_sanitized_run_payload(node_ms_body)
    by_node = {a["node_id"]: a for a in node_ms_body["attempts"]}
    assert by_node["bash_fail"]["status"] == "success"
    assert by_node["sql_fail"]["status"] == "failed"

    # 3. Operator calls POST /runs/{run_id}/mark-success
    run_ms_run_id = _seed_failed_formal_run(dag_id, version_id)
    run_ms_res = client.post(
        f"/runs/{run_ms_run_id}/mark-success",
        headers=op_headers,
    )
    assert run_ms_res.status_code == 200, run_ms_res.text
    run_ms_body = run_ms_res.json()
    _assert_sanitized_run_payload(run_ms_body)
    assert run_ms_body["status"] == "success"

    # 4. Operator (has task.view_logs), Editor, and Global Admin receive full technical details on all 3 endpoints
    for headers in (full_operator_headers, editor_headers, {}):
        ed_clear_id = _seed_failed_formal_run(dag_id, version_id)
        ed_clear = client.post(
            f"/runs/{ed_clear_id}/clear",
            headers=headers,
            json={
                "confirm_text": CLEAR_CONFIRM_TEXT,
                "node_id": "bash_fail",
                "cascade": True,
            },
        )
        assert ed_clear.status_code == 200, ed_clear.text
        ed_clear_body = ed_clear.json()
        assert ed_clear_body["can_view_technical_logs"] is True
        assert all(a["log_path"] for a in ed_clear_body["attempts"])
        old_sql = next(a for a in ed_clear_body["attempts"] if a["node_id"] == "sql_fail" and a["read_only"])
        assert old_sql["failure_cause"] == "operator_failed"
        assert _SQL_SECRET in (old_sql["error_summary"] or "")
        assert _RESCHEDULE_SECRET in (old_sql["reschedule_summary"] or "")
        assert old_sql["sensor_state"] is not None

        ed_node_ms_id = _seed_failed_formal_run(dag_id, version_id)
        ed_node_ms = client.post(
            f"/runs/{ed_node_ms_id}/nodes/bash_fail/mark-success",
            headers=headers,
        )
        assert ed_node_ms.status_code == 200, ed_node_ms.text
        ed_node_ms_body = ed_node_ms.json()
        assert ed_node_ms_body["can_view_technical_logs"] is True
        assert all(a["log_path"] for a in ed_node_ms_body["attempts"])
        sql_att = next(a for a in ed_node_ms_body["attempts"] if a["node_id"] == "sql_fail")
        assert sql_att["failure_cause"] == "operator_failed"
        assert _SQL_SECRET in (sql_att["error_summary"] or "")
        assert _RESCHEDULE_SECRET in (sql_att["reschedule_summary"] or "")
        assert sql_att["sensor_state"] is not None

        ed_run_ms_id = _seed_failed_formal_run(dag_id, version_id)
        ed_run_ms = client.post(
            f"/runs/{ed_run_ms_id}/mark-success",
            headers=headers,
        )
        assert ed_run_ms.status_code == 200, ed_run_ms.text
        ed_run_ms_body = ed_run_ms.json()
        assert ed_run_ms_body["can_view_technical_logs"] is True
        assert all(a["log_path"] for a in ed_run_ms_body["attempts"])
        sql_ms_att = next(a for a in ed_run_ms_body["attempts"] if a["node_id"] == "sql_fail")
        assert _RESCHEDULE_SECRET in (sql_ms_att["reschedule_summary"] or "")
        assert sql_ms_att["sensor_state"] is not None
