"""bash and sql_execute execution after the worker claims a run."""

from __future__ import annotations

import inspect
import threading
import time

from sqlalchemy import select

import pytest

from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.data_source import DataSource
from app.models.run import RunStatus
from app.services.job_claim import claim_next_job
from app.services.logs import attempt_log_file, log_message
from app.services.lifecycle import set_attempt_status, transition_run
from app.services.operators import sql_execute as sql_execute_module
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


def _version(client, name: str, definition: dict, *, concurrency: int = 1) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": concurrency})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int) -> dict:
    response = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert response.status_code == 201, response.text
    return response.json()


def test_bash_runs_in_topological_order_and_writes_logs(client, tmp_path):
    marker = tmp_path / "order.txt"
    dag_id = _version(
        client,
        "bash-order",
        {
            "nodes": [
                {
                    "id": "first", "display_name": "first",
                    "operator": "bash",
                    "config": {"command": f"echo first > {marker}"},
                },
                {
                    "id": "second", "display_name": "second",
                    "operator": "bash",
                    "config": {"command": f"grep -q first {marker} && echo second >> {marker}"},
                },
            ],
            "edges": [{"source": "first", "target": "second"}],
        },
    )
    queued = _trigger(client, dag_id)
    assert [row["node_id"] for row in queued["attempts"]] == [None]
    assert poll_once() == queued["id"]

    body = client.get(f"/runs/{queued['id']}").json()
    assert body["status"] == "success"
    nodes = [row for row in body["attempts"] if row["node_id"]]
    assert [row["node_id"] for row in nodes] == ["first", "second"]
    assert [row["status"] for row in nodes] == ["success", "success"]
    assert marker.read_text(encoding="utf-8").split() == ["first", "second"]

    with get_session_factory()() as session:
        stored = session.scalars(
            select(Attempt).where(
                Attempt.run_id == body["id"], Attempt.node_id.is_not(None)
            )
        ).all()
    for attempt in stored:
        assert attempt.started_at is not None
        assert attempt.finished_at is not None
        assert attempt.error_summary is None

    for row in nodes:
        log = client.get(f"/runs/{body['id']}/attempts/{row['id']}/log")
        assert log.status_code == 200, log.text
        payload = log.json()
        assert payload["eof"] is True
        assert payload["next_offset"] == len(payload["content"].encode("utf-8"))
        assert payload["log_path"] == f"logs/{dag_id}/{body['id']}/{row['id']}.log"
        assert "bash exited with code 0" in payload["content"]
        assert "started bash" in payload["content"]
    stderr = nodes[0]
    # The second node proves order. The first log also keeps stderr with stdout.
    assert "second" not in client.get(
        f"/runs/{body['id']}/attempts/{stderr['id']}/log"
    ).json()["content"]

    audits = [row for row in client.get("/audits").json()["items"] if row["action"] == "execute"]
    assert len(audits) == 1
    assert audits[0]["actor"] == "worker"
    assert audits[0]["detail"]["status"] == "success"


def test_bash_stderr_is_in_the_attempt_log(client):
    dag_id = _version(
        client,
        "bash-err",
        {
            "nodes": [
                {
                    "id": "only", "display_name": "only",
                    "operator": "bash",
                    "config": {"command": "echo out; echo err >&2"},
                }
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    attempt = next(row for row in body["attempts"] if row["node_id"] == "only")
    content = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log").json()["content"]
    messages = [log_message(line) for line in content.splitlines()]
    assert "out" in messages
    assert "err" in messages
    assert any(log_message(line) == "out" and line != "out" for line in content.splitlines())


def test_bash_failure_cancels_downstream(client, tmp_path):
    marker = tmp_path / "should-not-exist"
    dag_id = _version(
        client,
        "bash-fail",
        {
            "nodes": [
                {"id": "bad", "display_name": "bad", "operator": "bash", "config": {"command": "echo no >&2; exit 3"}},
                {
                    "id": "later", "display_name": "later",
                    "operator": "bash",
                    "config": {"command": f"echo ran > {marker}"},
                },
            ],
            "edges": [{"source": "bad", "target": "later"}],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    by_node = {row["node_id"]: row for row in body["attempts"]}
    assert by_node["bad"]["status"] == "failed"
    assert by_node["later"]["status"] == "cancelled"
    assert marker.exists() is False
    log = client.get(f"/runs/{run_id}/attempts/{by_node['bad']['id']}/log").json()["content"]
    assert "bash exited with code 3" in log
    assert "no" in log
    with get_session_factory()() as session:
        failed = session.get(Attempt, by_node["bad"]["id"])
        cancelled = session.get(Attempt, by_node["later"]["id"])
    assert failed.started_at is not None
    assert failed.finished_at is not None
    assert failed.error_summary is not None
    assert cancelled.finished_at is not None


def test_pass_output_true_does_not_forward(client):
    created = client.post(
        "/dags",
        json={"name": "no-forward", "pass_output_to_downstream": True},
    )
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "up", "display_name": "up",
                        "operator": "bash",
                        "pass_output_to_downstream": True,
                        "config": {"command": "echo upstream-token-9f3"},
                    },
                    {"id": "down", "display_name": "down", "operator": "bash", "config": {"command": "cat"}},
                ],
                "edges": [{"source": "up", "target": "down"}],
            }
        },
    )
    assert version.status_code == 201, version.text
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    down = next(row for row in body["attempts"] if row["node_id"] == "down")
    content = client.get(f"/runs/{run_id}/attempts/{down['id']}/log").json()["content"]
    assert "upstream-token-9f3" not in content
    assert "does not forward output" not in content
    up = next(row for row in body["attempts"] if row["node_id"] == "up")
    up_log = client.get(f"/runs/{run_id}/attempts/{up['id']}/log").json()["content"]
    assert "xcom pushed none" in up_log


def test_pass_output_false_auto_publishes_xcom(client):
    dag_id = _version(
        client,
        "xcom-off",
        {
            "nodes": [
                {
                    "id": "up", "display_name": "up",
                    "operator": "bash",
                    "pass_output_to_downstream": False,
                    "config": {
                        "command": """printf '%s\n' 'XCOM {"token":"secret-token-zz"}'"""
                    },
                },
                {
                    "id": "down", "display_name": "down",
                    "operator": "bash",
                    "config": {"command": "echo {{ xcom.up.token }}"},
                },
            ],
            "edges": [{"source": "up", "target": "down"}],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    by_node = {row["node_id"]: row for row in body["attempts"]}
    assert by_node["up"]["status"] == "success"
    assert by_node["down"]["status"] == "success"
    up_log = client.get(f"/runs/{run_id}/attempts/{by_node['up']['id']}/log").json()["content"]
    down_log = client.get(f"/runs/{run_id}/attempts/{by_node['down']['id']}/log").json()["content"]
    assert "xcom pushed token" in up_log
    assert "secret-token-zz" in down_log
    xcom_resp = client.get(f"/runs/{run_id}/xcom")
    assert xcom_resp.status_code == 200, xcom_resp.text
    up_xcom = next(row for row in xcom_resp.json()["attempts"] if row["node_id"] == "up")
    assert up_xcom["xcom"] == {"status": "ok", "values": {"token": "secret-token-zz"}}


def test_legacy_task_json_with_pass_output_flag_imports_cleanly(client):
    document = {
        "schema_version": 1,
        "exported_at": "2026-12-25T00:00:00Z",
        "task": {
            "name": "legacy-xcom-flag-import",
            "description": "Imports legacy pass_output_to_downstream booleans",
            "concurrency": 1,
            "pass_output_to_downstream": False,
        },
        "connection_refs": {},
        "definition": {
            "nodes": [
                {
                    "id": "start",
                    "display_name": "Start",
                    "operator": "start",
                    "config": {},
                    "pass_output_to_downstream": False,
                    "position": {"x": 40, "y": 120},
                },
                {
                    "id": "step",
                    "display_name": "Step",
                    "operator": "bash",
                    "config": {"command": "echo 'XCOM {\"ok\": true}'"},
                    "pass_output_to_downstream": True,
                    "position": {"x": 280, "y": 120},
                },
            ],
            "edges": [{"source": "start", "target": "step"}],
        },
    }
    imported = client.post("/dags/import", json={"document": document})
    assert imported.status_code in (200, 201), imported.text


def test_pass_output_true_pushes_keys_for_a_direct_child(client):
    dag_id = _version(
        client,
        "xcom-on",
        {
            "nodes": [
                {
                    "id": "up", "display_name": "up",
                    "operator": "bash",
                    "pass_output_to_downstream": True,
                    "config": {
                        "command": """printf '%s\n' 'XCOM {"token":"secret-token-zz","n":3}'"""
                    },
                },
                {
                    "id": "down", "display_name": "down",
                    "operator": "bash",
                    "config": {"command": "echo got-{{ xcom.up.token }}-{{ xcom.up.n }}"},
                },
                {
                    "id": "py", "display_name": "py",
                    "operator": "python",
                    "config": {"code": "print('py-{{ xcom.up.token }}')"},
                },
            ],
            "edges": [
                {"source": "up", "target": "down"},
                {"source": "up", "target": "py"},
            ],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    by_node = {row["node_id"]: row for row in body["attempts"]}
    assert by_node["down"]["status"] == "success"
    assert by_node["py"]["status"] == "success"
    up_log = client.get(f"/runs/{run_id}/attempts/{by_node['up']['id']}/log").json()["content"]
    down_log = client.get(f"/runs/{run_id}/attempts/{by_node['down']['id']}/log").json()["content"]
    py_log = client.get(f"/runs/{run_id}/attempts/{by_node['py']['id']}/log").json()["content"]
    pushed = [
        log_message(line)
        for line in up_log.splitlines()
        if log_message(line).startswith("xcom pushed")
    ]
    assert pushed == ["xcom pushed n,token"]
    assert "secret-token-zz" not in pushed[0]
    assert "got-secret-token-zz-3" in down_log
    assert "py-secret-token-zz" in py_log


def test_xcom_value_is_not_copied_into_the_environment(client):
    dag_id = _version(
        client,
        "xcom-env",
        {
            "nodes": [
                {
                    "id": "up", "display_name": "up",
                    "operator": "bash",
                    "pass_output_to_downstream": True,
                    "config": {
                        "command": """printf '%s\n' 'XCOM {"token":"secret-token-zz"}'"""
                    },
                },
                {"id": "down", "display_name": "down", "operator": "bash", "config": {"command": "env"}},
            ],
            "edges": [{"source": "up", "target": "down"}],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    down = next(row for row in body["attempts"] if row["node_id"] == "down")
    content = client.get(f"/runs/{run_id}/attempts/{down['id']}/log").json()["content"]
    assert "secret-token-zz" not in content


def test_xcom_missing_key_and_invalid_json_fail_the_attempt(client, tmp_path):
    marker = tmp_path / "should-not-exist"
    dag_id = _version(
        client,
        "xcom-bad",
        {
            "nodes": [
                {
                    "id": "up", "display_name": "up",
                    "operator": "bash",
                    "pass_output_to_downstream": True,
                    "config": {"command": "echo 'XCOM nope'"},
                },
                {
                    "id": "down", "display_name": "down",
                    "operator": "bash",
                    "config": {"command": f"echo ran > {marker}"},
                },
            ],
            "edges": [{"source": "up", "target": "down"}],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    by_node = {row["node_id"]: row for row in body["attempts"]}
    assert by_node["up"]["status"] == "failed"
    assert by_node["down"]["status"] == "cancelled"
    assert marker.exists() is False
    up_log = client.get(f"/runs/{run_id}/attempts/{by_node['up']['id']}/log").json()["content"]
    assert "xcom json is invalid" in up_log

    dag_id = _version(
        client,
        "xcom-miss",
        {
            "nodes": [
                {
                    "id": "up", "display_name": "up",
                    "operator": "bash",
                    "pass_output_to_downstream": True,
                    "config": {
                        "command": """printf '%s\n' 'XCOM {"token":"secret-token-zz"}'"""
                    },
                },
                {
                    "id": "down", "display_name": "down",
                    "operator": "bash",
                    "config": {"command": "echo {{ xcom.up.other }}"},
                },
            ],
            "edges": [{"source": "up", "target": "down"}],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    down = next(row for row in body["attempts"] if row["node_id"] == "down")
    down_log = client.get(f"/runs/{run_id}/attempts/{down['id']}/log").json()["content"]
    assert "xcom missing: up.other" in down_log
    assert "secret-token-zz" not in down_log

    dag_id = _version(
        client,
        "xcom-grand",
        {
            "nodes": [
                {
                    "id": "up", "display_name": "up",
                    "operator": "bash",
                    "pass_output_to_downstream": True,
                    "config": {
                        "command": """printf '%s\n' 'XCOM {"token":"secret-token-zz"}'"""
                    },
                },
                {"id": "mid", "display_name": "mid", "operator": "bash", "config": {"command": "echo mid"}},
                {
                    "id": "late", "display_name": "late",
                    "operator": "bash",
                    "config": {"command": "echo {{ xcom.up.token }}"},
                },
            ],
            "edges": [
                {"source": "up", "target": "mid"},
                {"source": "mid", "target": "late"},
            ],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    late = next(row for row in body["attempts"] if row["node_id"] == "late")
    late_log = client.get(f"/runs/{run_id}/attempts/{late['id']}/log").json()["content"]
    assert "xcom upstream is not a direct parent: up" in late_log
    assert "secret-token-zz" not in late_log


def test_empty_graph_cannot_be_published(client):
    created = client.post("/dags", json={"name": "empty-exec"})
    assert created.status_code == 201, created.text
    refused = client.post(
        f"/dags/{created.json()['id']}/versions",
        json={"definition": {"nodes": [], "edges": []}},
    )
    assert refused.status_code == 400
    assert refused.json()["detail"] == "empty graph cannot be published"


def test_claim_alone_does_not_execute(client, tmp_path):
    marker = tmp_path / "ran"
    dag_id = _version(
        client,
        "claim-only",
        {
            "nodes": [
                {"id": "only", "display_name": "only", "operator": "bash", "config": {"command": f"echo ran > {marker}"}}
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job() == run_id
    assert marker.exists() is False
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running"
    assert len(body["attempts"]) == 1


def test_unknown_operator_fails_the_attempt(client, tmp_path):
    from app.models.dag import Dag
    from app.models.dag_version import DagVersion

    marker = tmp_path / "should-not-exist"
    definition = {
        "nodes": [
            {"id": "wait", "display_name": "wait", "operator": "nope", "config": {}},
            {
                "id": "later",
                "display_name": "later",
                "operator": "bash",
                "config": {"command": f"echo ran > {marker}"},
            },
        ],
        "edges": [{"source": "wait", "target": "later"}],
    }
    created = client.post("/dags", json={"name": "unknown-op", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    refused = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert refused.status_code == 422, refused.text
    assert "unknown operator: nope" in refused.json()["detail"]
    # Simulate a plugin uninstalled after publish so worker refusal stays covered.
    with get_session_factory()() as session:
        version = DagVersion(
            dag_id=dag_id,
            version=1,
            definition=definition,
            published=True,
            archived=False,
        )
        session.add(version)
        session.flush()
        dag = session.get(Dag, dag_id)
        dag.active_version_id = version.id
        session.commit()
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    by_node = {row["node_id"]: row for row in body["attempts"]}
    assert by_node["wait"]["status"] == "failed"
    assert by_node["later"]["status"] == "cancelled"
    assert marker.exists() is False
    log = client.get(f"/runs/{run_id}/attempts/{by_node['wait']['id']}/log").json()["content"]
    assert "operator plugin 'nope' not found" in log


def test_sql_execute_decrypts_in_backend_and_hides_the_password(client, tmp_path, pg_target):
    database = pg_target
    password = database.password
    created = client.post(
        "/data-sources",
        json={
            "name": "warehouse",
            "jdbc_url": database.jdbc_url,
            "driver": "postgresql",
            "username": database.username,
            "password": password,
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()["has_password"] is True
    assert password not in created.text
    listed = client.get("/data-sources")
    assert listed.status_code == 200
    assert password not in listed.text
    assert "password_ciphertext" not in listed.text

    with get_session_factory()() as session:
        row = session.scalars(select(DataSource)).one()
        assert row.password_ciphertext
        assert password not in row.password_ciphertext
        assert row.password_ref is None

    dag_id = _version(
        client,
        "sql-job",
        {
            "nodes": [
                {
                    "id": "load", "display_name": "load",
                    "operator": "sql_execute",
                    "config": {
                        "data_source": "warehouse",
                        "sql": "CREATE TABLE t AS SELECT 7 AS n",
                    },
                },
                {
                    "id": "read", "display_name": "read",
                    "operator": "sql_execute",
                    "config": {"data_source": "warehouse", "sql": "SELECT n FROM t;"},
                },
            ],
            "edges": [{"source": "load", "target": "read"}],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    by_node = {row["node_id"]: row for row in body["attempts"]}
    read_log = client.get(f"/runs/{run_id}/attempts/{by_node['read']['id']}/log").json()
    read_messages = [log_message(line) for line in read_log["content"].splitlines()]
    assert "SELECT returned 1 row" in read_messages
    assert not any("|" in message or "+---" in message for message in read_messages)
    assert not any(message == "7" for message in read_messages)
    assert password not in read_log["content"]
    load_log = client.get(f"/runs/{run_id}/attempts/{by_node['load']['id']}/log").json()
    assert password not in load_log["content"]

    with database.connect() as connection:
        assert connection.execute("SELECT n FROM t").fetchone() == (7,)

    source = inspect.getsource(sql_execute_module)
    assert "password_ciphertext" not in source
    assert "decrypt_secret" not in source
    assert "password_ref" not in source


def test_sql_failure_and_unsupported_driver(client):
    created = client.post(
        "/data-sources",
        json={
            "name": "broken",
            "jdbc_url": "jdbc:sqlserver://db.example/app",
            "password": "s3cret-db-pass",
        },
    )
    assert created.status_code == 201, created.text
    dag_id = _version(
        client,
        "bad-sql",
        {
            "nodes": [
                {
                    "id": "nope", "display_name": "nope",
                    "operator": "sql_execute",
                    "config": {
                        "data_source": "broken",
                        "sql": "SELECT 1",
                    },
                }
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    attempt = next(row for row in body["attempts"] if row["node_id"] == "nope")
    log = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log").json()["content"]
    assert 'JDBC subprotocol "sqlserver" is not supported' in log
    assert "Choose MySQL, PostgreSQL, or Oracle." in log
    assert "s3cret-db-pass" not in log


def test_sql_statement_error_fails_the_attempt(client, tmp_path, pg_target):
    database = pg_target
    client.post(
        "/data-sources",
        json={"name": "ops", "jdbc_url": database.jdbc_url, "driver": "postgresql", "username": database.username, "password": database.password},
    )
    dag_id = _version(
        client,
        "bad-statement",
        {
            "nodes": [
                {
                    "id": "bad", "display_name": "bad",
                    "operator": "sql_execute",
                    "config": {"data_source": "ops", "sql": "SELECT missing_column"},
                }
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    assert "pw" not in client.get("/data-sources").text


def test_cancel_kills_the_bash_process_group(client, tmp_path):
    marker = tmp_path / "after-sleep"
    dag_id = _version(
        client,
        "bash-cancel",
        {
            "nodes": [
                {
                    "id": "sleep", "display_name": "sleep",
                    "operator": "bash",
                    "config": {"command": f"sleep 30; echo ran > {marker}"},
                }
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    worker = threading.Thread(target=poll_once)
    worker.start()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        body = client.get(f"/runs/{run_id}").json()
        if any(row["node_id"] == "sleep" and row["status"] == "running" for row in body["attempts"]):
            break
        time.sleep(0.05)
    else:
        worker.join(timeout=1)
        raise AssertionError(f"bash attempt did not start: {client.get(f'/runs/{run_id}').json()}")

    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    worker.join(timeout=5)
    assert worker.is_alive() is False
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "cancelled"
    sleep_row = next(row for row in body["attempts"] if row["node_id"] == "sleep")
    assert sleep_row["status"] == "cancelled"
    assert marker.exists() is False
    log = client.get(f"/runs/{run_id}/attempts/{sleep_row['id']}/log").json()["content"]
    assert "cancelled bash" in log


def test_cancel_interrupts_sql(client, tmp_path, pg_target):
    database = pg_target
    client.post(
        "/data-sources",
        json={"name": "slow", "jdbc_url": database.jdbc_url, "driver": "postgresql", "username": database.username, "password": database.password},
    )
    dag_id = _version(
        client,
        "sql-cancel",
        {
            "nodes": [
                {
                    "id": "spin", "display_name": "spin",
                    "operator": "sql_execute",
                    "config": {
                        "data_source": "slow",
                        "sql": (
                            "WITH RECURSIVE c(x) AS ("
                            "SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 500000000"
                            ") SELECT max(x) FROM c"
                        ),
                        "timeout_seconds": 30,
                    },
                }
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    worker = threading.Thread(target=poll_once)
    worker.start()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        body = client.get(f"/runs/{run_id}").json()
        if any(row["node_id"] == "spin" and row["status"] == "running" for row in body["attempts"]):
            break
        time.sleep(0.05)
    else:
        worker.join(timeout=1)
        raise AssertionError("sql attempt did not start")

    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    worker.join(timeout=5)
    assert worker.is_alive() is False
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "cancelled"
    spin = next(row for row in body["attempts"] if row["node_id"] == "spin")
    assert spin["status"] == "cancelled"


def test_finished_attempt_status_survives_run_failure(client):
    from app.models.run import Run

    dag_id = _version(
        client,
        "partial",
        {"nodes": [{"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "true"}}], "edges": []},
    )
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job() == run_id
    with get_session_factory()() as session:
        attempt = session.scalars(select(Attempt).where(Attempt.run_id == run_id)).one()
        set_attempt_status(session, attempt, RunStatus.SUCCESS)
        session.add(
            Attempt(
                run_id=run_id,
                node_id="still",
                attempt_number=1,
                status=RunStatus.RUNNING,
                read_only=False,
            )
        )
        session.commit()
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        assert run is not None
        transition_run(session, run, RunStatus.FAILED)
        session.commit()
        rows = list(session.scalars(select(Attempt).where(Attempt.run_id == run_id)).all())
        by_node = {row.node_id: row.status for row in rows}
        assert by_node[None] is RunStatus.SUCCESS
        assert by_node["still"] is RunStatus.FAILED


def test_clear_then_worker_executes_node_attempts(client, tmp_path):
    marker = tmp_path / "cleared"
    definition = {
        "nodes": [
            {"id": "extract", "display_name": "extract", "operator": "bash", "config": {"command": f"echo ok > {marker}"}},
            {"id": "load", "display_name": "load", "operator": "bash", "config": {"command": f"grep -q ok {marker}"}},
        ],
        "edges": [{"source": "extract", "target": "load"}],
    }
    dag_id = _version(client, "after-clear", definition)
    run_id = _trigger(client, dag_id)["id"]
    assert claim_next_job() == run_id
    done = client.post(f"/runs/{run_id}/complete", json={"status": "success"})
    assert done.status_code == 200, done.text
    cleared = client.post(
        f"/runs/{run_id}/clear",
        json={
            "confirm_text": "I understand there is no automatic rollback, and I confirm.",
            "cascade": True,
            "actor": "ada",
        },
    )
    assert cleared.status_code == 200, cleared.text
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    writable = [row for row in body["attempts"] if not row["read_only"]]
    assert [row["node_id"] for row in writable] == ["extract", "load"]
    assert [row["status"] for row in writable] == ["success", "success"]
    assert marker.read_text(encoding="utf-8").strip() == "ok"


def test_retried_attempt_persists_error_summary_without_the_log(client):
    """AC: the intermediate failed attempt keeps its own summary in the DB."""
    dag_id = _version(
        client,
        "retry-summary",
        {
            "nodes": [
                {
                    "id": "flaky",
                    "display_name": "flaky",
                    "operator": "bash",
                    "config": {"command": "echo boom >&2; exit 3", "max_retries": 1},
                }
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    retries = sorted(
        (row for row in body["attempts"] if row["node_id"] == "flaky"),
        key=lambda row: row["retry_index"],
    )
    assert [row["retry_index"] for row in retries] == [0, 1]
    assert retries[0]["status"] == "failed"
    assert retries[0]["error_summary"]

    log_path = attempt_log_file(dag_id, run_id, retries[0]["id"])
    assert log_path.is_file()
    log_path.unlink()

    after = client.get(f"/runs/{run_id}").json()
    stored = next(row for row in after["attempts"] if row["id"] == retries[0]["id"])
    assert stored["error_summary"] == retries[0]["error_summary"]


def test_bash_timeout_kills_the_group(client, tmp_path):
    marker = tmp_path / "late"
    dag_id = _version(
        client,
        "timeout",
        {
            "nodes": [
                {
                    "id": "slow", "display_name": "slow",
                    "operator": "bash",
                    "config": {
                        "command": f"sleep 30; echo late > {marker}",
                        "timeout_seconds": 1,
                    },
                }
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    assert marker.exists() is False


def test_duplicate_data_source_name(client):
    payload = {"name": "same-ds", "jdbc_url": "jdbc:postgresql://127.0.0.1:5432/orchestrator"}
    assert client.post("/data-sources", json=payload).status_code == 201
    assert client.post("/data-sources", json=payload).status_code == 409
