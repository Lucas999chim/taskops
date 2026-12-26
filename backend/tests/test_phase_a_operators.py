"""Phase A: Empty control node, SQL Check, SQL Branch, and SQL Execute options."""

from __future__ import annotations

import json

import pytest

from app.config import get_settings
from app.services.logs import log_message
from app.services.operators.sql_execute import run_sql_execute
from app.worker import poll_once


class _NoCancel:
    cancelled = False

    def bind_sql(self, _connection: object) -> None:
        return None


def _node_mode(monkeypatch) -> None:
    for key, value in {
        "NODE_LEVEL_CONCURRENCY": "1",
        "NODE_CANCEL_POLL_MS": "50",
        "CANCEL_KILL_GRACE_SECONDS": "0",
        "TIMEOUT_KILL_GRACE_SECONDS": "1",
        "NODE_LEASE_TTL_SECONDS": "60",
        "NODE_MAX_PARALLEL_PER_RUN": "4",
        "WORKER_NODE_SLOTS": "4",
        "NODE_MAX_PARALLEL_GLOBAL": "16",
    }.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()


def _source(client, database, name: str = "warehouse") -> None:
    created = client.post(
        "/data-sources",
        json={
            "name": name,
            "jdbc_url": database.jdbc_url,
            "driver": "postgresql",
            "username": database.username,
            "password": database.password,
        },
    )
    assert created.status_code == 201, created.text


def _publish(client, name: str, nodes: list[dict], edges: list[dict] | None = None) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 4})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": {"nodes": nodes, "edges": [] if edges is None else edges}},
    )
    assert version.status_code == 201, version.text
    return dag_id


def _run(client, dag_id: int) -> dict:
    queued = client.post(f"/dags/{dag_id}/trigger", json={})
    assert queued.status_code == 201, queued.text
    run_id = queued.json()["id"]
    assert poll_once() is not None
    response = client.get(f"/runs/{run_id}")
    assert response.status_code == 200, response.text
    return response.json()


def _attempt(body: dict, node_id: str) -> dict:
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _messages(client, run_id: int, attempt_id: int) -> list[str]:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    return [log_message(line) for line in response.json()["content"].splitlines()]


def _xcom(client, run_id: int, attempt_id: int) -> dict:
    response = client.get(f"/runs/{run_id}/xcom")
    assert response.status_code == 200, response.text
    match = next(row for row in response.json()["attempts"] if row["attempt_id"] == attempt_id)
    assert match["xcom"]["status"] == "ok", match["xcom"]
    return match["xcom"]["values"]


def _node(node_id: str, operator: str, config: dict, **extra: object) -> dict:
    node = {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": config,
    }
    node.update(extra)
    return node


def _start() -> dict:
    return _node("start", "start", {})


def test_operator_catalog_exposes_phase_a_builtins(client):
    response = client.get("/operators/catalog")
    assert response.status_code == 200, response.text
    by_id = {row["id"]: row for row in response.json()["operators"]}
    assert by_id["empty"]["category"] == "Control"
    assert by_id["empty"]["builtin"] is True
    assert by_id["empty"]["params"] == []
    for operator in ("sql_check", "sql_branch"):
        entry = by_id[operator]
        assert entry["builtin"] is True
        assert entry["category"] == "Database"
        params = {param["name"]: param for param in entry["params"]}
        assert params["sql"]["templateable"] is True
        assert params["data_source"]["type"] == "connection"
        assert params["data_source"]["connection_kind"] == "data_source"


def test_empty_nodes_run_inline_and_join(client, monkeypatch):
    _node_mode(monkeypatch)
    dag_id = _publish(
        client,
        "phase-a-empty",
        [
            _start(),
            _node("left", "empty", {}),
            _node("right", "empty", {}),
            _node("join", "empty", {}, trigger_rule="all_success"),
        ],
        [
            {"source": "start", "target": "left"},
            {"source": "start", "target": "right"},
            {"source": "left", "target": "join"},
            {"source": "right", "target": "join"},
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success", body
    for node_id in ("left", "right", "join"):
        attempt = _attempt(body, node_id)
        assert attempt["status"] == "success"
        messages = _messages(client, body["id"], attempt["id"])
        assert "started empty" in messages
        assert "empty completed" in messages


def test_empty_rejects_a_timeout_and_needs_no_config(client):
    created = client.post("/dags", json={"name": "phase-a-empty-timeout", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    _start(),
                    _node("blank", "empty", {"timeout_seconds": 5}),
                ],
                "edges": [{"source": "start", "target": "blank"}],
            }
        },
    )
    assert version.status_code == 400, version.text
    assert "control nodes do not support timeout_seconds" in version.json()["detail"]


@pytest.mark.parametrize("value", [None, "", "   "])
def test_empty_accepts_null_or_blank_timeout_as_no_deadline(client, value):
    created = client.post(
        "/dags", json={"name": f"phase-a-empty-timeout-ok-{value!r}", "concurrency": 1}
    )
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    _start(),
                    _node("blank", "empty", {"timeout_seconds": value}),
                ],
                "edges": [{"source": "start", "target": "blank"}],
            }
        },
    )
    assert version.status_code == 201, version.text


def test_sql_check_truthy_passes_and_publishes_an_audit_row(client, pg_target):
    _source(client, pg_target)
    dag_id = _publish(
        client,
        "phase-a-check-pass",
        [
            _node(
                "check",
                "sql_check",
                {
                    "data_source": "warehouse",
                    "sql": "SELECT true AS ok, 3 AS total",
                    "check_mode": "truthy",
                },
                pass_output_to_downstream=True,
            )
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success", body
    attempt = _attempt(body, "check")
    messages = _messages(client, body["id"], attempt["id"])
    assert any(message.startswith("sql_check first row:") for message in messages)
    assert "sql_check check passed: truthy" in messages
    values = _xcom(client, body["id"], attempt["id"])
    assert values["passed"] is True
    assert values["check_mode"] == "truthy"
    assert json.loads(values["first_row"]) == {"ok": True, "total": 3}


def test_sql_check_failure_is_not_retried(client, pg_target):
    _source(client, pg_target)
    dag_id = _publish(
        client,
        "phase-a-check-fail",
        [
            _node(
                "check",
                "sql_check",
                {
                    "data_source": "warehouse",
                    "sql": "SELECT true AS ok, 0 AS total",
                    "check_mode": "truthy",
                    "max_retries": 2,
                },
            )
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "failed", body
    attempt = _attempt(body, "check")
    messages = _messages(client, body["id"], attempt["id"])
    assert "sql_check failed: false values in: total" in messages
    assert "retry 1/2 queued" not in messages
    assert len([row for row in body["attempts"] if row["node_id"] == "check"]) == 1


def test_sql_check_row_exists_and_read_only_guard(client, pg_target):
    _source(client, pg_target)
    passing = _publish(
        client,
        "phase-a-check-row-pass",
        [
            _node(
                "present",
                "sql_check",
                {
                    "data_source": "warehouse",
                    "sql": "SELECT 1",
                    "check_mode": "row_exists",
                },
            )
        ],
    )
    body = _run(client, passing)
    assert body["status"] == "success", body

    dag_id = _publish(
        client,
        "phase-a-check-row",
        [
            _node(
                "missing",
                "sql_check",
                {
                    "data_source": "warehouse",
                    "sql": "SELECT 1 WHERE false",
                    "check_mode": "row_exists",
                },
            )
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "failed", body
    messages = _messages(client, body["id"], _attempt(body, "missing")["id"])
    assert "sql_check failed: query returned no rows" in messages

    write_dag = _publish(
        client,
        "phase-a-check-write",
        [
            _node(
                "write",
                "sql_check",
                {"data_source": "warehouse", "sql": "DELETE FROM missing_table"},
            )
        ],
    )
    body = _run(client, write_dag)
    assert body["status"] == "failed", body
    messages = _messages(client, body["id"], _attempt(body, "write")["id"])
    assert "sql_check failed: DELETE is not a result set" in messages


@pytest.mark.parametrize("node_mode", [False, True])
def test_sql_branch_boolean_follows_the_labeled_edge(client, pg_target, monkeypatch, node_mode):
    if node_mode:
        _node_mode(monkeypatch)
    _source(client, pg_target)
    dag_id = _publish(
        client,
        f"phase-a-branch-{node_mode}",
        [
            _start(),
            _node(
                "route",
                "sql_branch",
                {"data_source": "warehouse", "sql": "SELECT 'true'::text"},
            ),
            _node("yes", "empty", {}),
            _node("no", "empty", {}),
        ],
        [
            {"source": "start", "target": "route"},
            {"source": "route", "target": "yes", "label": "true"},
            {"source": "route", "target": "no", "label": "false"},
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success", body
    assert _attempt(body, "yes")["status"] == "success"
    assert _attempt(body, "no")["status"] == "cancelled"
    messages = _messages(client, body["id"], _attempt(body, "route")["id"])
    assert "sql_branch selected true" in messages


def test_sql_branch_malformed_or_empty_result_is_not_retried(client, pg_target):
    _source(client, pg_target)
    dag_id = _publish(
        client,
        "phase-a-branch-bad",
        [
            _node(
                "route",
                "sql_branch",
                {
                    "data_source": "warehouse",
                    "sql": "SELECT 'maybe'::text",
                    "max_retries": 2,
                },
            ),
            _node("yes", "empty", {}),
            _node("no", "empty", {}),
        ],
        [
            {"source": "route", "target": "yes", "label": "true"},
            {"source": "route", "target": "no", "label": "false"},
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "failed", body
    messages = _messages(client, body["id"], _attempt(body, "route")["id"])
    assert "sql_branch failed: cannot parse 'maybe' as boolean" in messages
    assert len([row for row in body["attempts"] if row["node_id"] == "route"]) == 1

    empty_dag = _publish(
        client,
        "phase-a-branch-empty",
        [
            _node(
                "route",
                "sql_branch",
                {"data_source": "warehouse", "sql": "SELECT 1 WHERE false"},
            ),
            _node("yes", "empty", {}),
            _node("no", "empty", {}),
        ],
        [
            {"source": "route", "target": "yes", "label": "true"},
            {"source": "route", "target": "no", "label": "false"},
        ],
    )
    body = _run(client, empty_dag)
    assert body["status"] == "failed", body
    messages = _messages(client, body["id"], _attempt(body, "route")["id"])
    assert "sql_branch failed: query returned no rows" in messages


def test_sql_branch_validation_requires_labels_only_in_boolean_mode(client):
    created = client.post("/dags", json={"name": "phase-a-branch-edges", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    definition = {
        "nodes": [
            _node(
                "route",
                "sql_branch",
                {"data_source": "warehouse", "sql": "SELECT true"},
            ),
            _node("yes", "empty", {}),
            _node("no", "empty", {}),
        ],
        "edges": [
            {"source": "route", "target": "yes"},
            {"source": "route", "target": "no"},
        ],
    }
    rejected = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert rejected.status_code == 400, rejected.text
    assert "sql_branch requires outgoing edges labeled true and false" in rejected.json()["detail"]

    definition["nodes"][0]["config"]["mode"] = "node_id"
    accepted = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert accepted.status_code == 201, accepted.text

    three = {
        "nodes": [
            _node("route", "sql_branch", {"data_source": "warehouse", "sql": "SELECT true"}),
            _node("yes", "empty", {}),
            _node("no", "empty", {}),
            _node("third", "empty", {}),
        ],
        "edges": [
            {"source": "route", "target": "yes", "label": "true"},
            {"source": "route", "target": "no", "label": "false"},
            {"source": "route", "target": "third", "label": "true"},
        ],
    }
    rejected = client.post(f"/dags/{dag_id}/versions", json={"definition": three})
    assert rejected.status_code == 400, rejected.text

    duplicate = {
        "nodes": [
            _node("route", "sql_branch", {"data_source": "warehouse", "sql": "SELECT true"}),
            _node("yes", "empty", {}),
            _node("no", "empty", {}),
        ],
        "edges": [
            {"source": "route", "target": "yes", "label": "true"},
            {"source": "route", "target": "no", "label": "false"},
            {"source": "route", "target": "yes", "label": "true"},
        ],
    }
    # The canvas parser drops the repeated source→target edge and keeps the
    # first, so the API must treat this as the same two labeled edges.
    aligned = client.post(f"/dags/{dag_id}/versions", json={"definition": duplicate})
    assert aligned.status_code == 201, aligned.text


def test_sql_branch_node_id_mode_selects_and_skips_children(client, pg_target, monkeypatch):
    _node_mode(monkeypatch)
    _source(client, pg_target)
    dag_id = _publish(
        client,
        "phase-a-branch-node-ids",
        [
            _start(),
            _node(
                "route",
                "sql_branch",
                {
                    "data_source": "warehouse",
                    "sql": "SELECT 'a'::text UNION ALL SELECT 'b'::text UNION ALL SELECT 'a'::text",
                    "mode": "node_id",
                },
            ),
            _node("a", "empty", {}),
            _node("b", "empty", {}),
            _node("c", "empty", {}),
        ],
        [
            {"source": "start", "target": "route"},
            {"source": "route", "target": "a"},
            {"source": "route", "target": "b"},
            {"source": "route", "target": "c"},
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success", body
    assert _attempt(body, "a")["status"] == "success"
    assert _attempt(body, "b")["status"] == "success"
    assert _attempt(body, "c")["status"] == "cancelled"
    messages = _messages(client, body["id"], _attempt(body, "route")["id"])
    assert 'sql_branch selected ["a", "b"]' in messages


def test_sql_branch_node_id_mode_rejects_unknown_id_and_skips_empty(client, pg_target):
    _source(client, pg_target)
    bad_dag = _publish(
        client,
        "phase-a-branch-unknown",
        [
            _node(
                "route",
                "sql_branch",
                {
                    "data_source": "warehouse",
                    "sql": "SELECT 'zzz'::text",
                    "mode": "node_id",
                },
            ),
            _node("a", "empty", {}),
        ],
        [{"source": "route", "target": "a"}],
    )
    body = _run(client, bad_dag)
    assert body["status"] == "failed", body
    messages = _messages(client, body["id"], _attempt(body, "route")["id"])
    assert "sql_branch failed: unknown downstream node id: zzz" in messages

    empty_dag = _publish(
        client,
        "phase-a-branch-skip-all",
        [
            _node(
                "route",
                "sql_branch",
                {
                    "data_source": "warehouse",
                    "sql": "SELECT 1 WHERE false",
                    "mode": "node_id",
                },
            ),
            _node("a", "empty", {}),
        ],
        [{"source": "route", "target": "a"}],
    )
    body = _run(client, empty_dag)
    assert body["status"] == "success", body
    assert _attempt(body, "a")["status"] == "cancelled"


def test_sql_execute_multi_statement_and_rollback(client, pg_target):
    _source(client, pg_target)
    dag_id = _publish(
        client,
        "phase-a-multi",
        [
            _node(
                "load",
                "sql_execute",
                {
                    "data_source": "warehouse",
                    "sql": "CREATE TABLE phase_a_multi(n integer); INSERT INTO phase_a_multi VALUES (1)",
                    "allow_multi_statement": True,
                },
            )
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success", body
    assert pg_target.fetchone("SELECT n FROM phase_a_multi") == (1,)

    rollback_dag = _publish(
        client,
        "phase-a-multi-rollback",
        [
            _node(
                "load",
                "sql_execute",
                {
                    "data_source": "warehouse",
                    "sql": "CREATE TABLE phase_a_rollback(n integer); INSERT INTO missing_table VALUES (1)",
                    "allow_multi_statement": True,
                },
            )
        ],
    )
    body = _run(client, rollback_dag)
    assert body["status"] == "failed", body
    assert "phase_a_rollback" not in pg_target.table_names()


def test_sql_execute_rejects_multi_statement_with_autocommit(client, pg_target):
    from app.database import get_session_factory
    from app.models.dag_version import DagVersion

    _source(client, pg_target)
    definition = {
        "nodes": [
            _node(
                "load",
                "sql_execute",
                {
                    "data_source": "warehouse",
                    "sql": "SELECT 1; SELECT 2",
                    "allow_multi_statement": True,
                    "autocommit": True,
                    "max_retries": 2,
                },
            )
        ],
        "edges": [],
    }
    created = client.post("/dags", json={"name": "phase-a-options-conflict", "concurrency": 4})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    rejected = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert rejected.status_code == 400, rejected.text
    assert "allow_multi_statement and autocommit cannot both be enabled" in rejected.json()["detail"]

    # Legacy snapshots stored before publish-time validation still fail safely at runtime.
    with get_session_factory()() as session:
        session.add(
            DagVersion(
                dag_id=dag_id,
                version=1,
                definition=definition,
                published=True,
                archived=False,
            )
        )
        session.commit()
    body = _run(client, dag_id)
    assert body["status"] == "failed", body
    attempt = _attempt(body, "load")
    messages = _messages(client, body["id"], attempt["id"])
    assert (
        "sql_execute failed: allow_multi_statement and autocommit cannot both be enabled"
        in messages
    )
    assert len([row for row in body["attempts"] if row["node_id"] == "load"]) == 1


def test_sql_execute_keeps_the_single_statement_default(client, pg_target):
    _source(client, pg_target)
    dag_id = _publish(
        client,
        "phase-a-single-default",
        [
            _node(
                "load",
                "sql_execute",
                {
                    "data_source": "warehouse",
                    "sql": "SELECT 1; SELECT 2",
                },
            )
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "failed", body
    attempt = _attempt(body, "load")
    messages = _messages(client, body["id"], attempt["id"])
    assert "sql_execute failed: sql_execute accepts a single statement" in messages


def test_sql_execute_fetch_modes_publish_xcom(client, pg_target):
    _source(client, pg_target)
    dag_id = _publish(
        client,
        "phase-a-fetch",
        [
            _node(
                "scalar",
                "sql_execute",
                {"data_source": "warehouse", "sql": "SELECT 42", "fetch_mode": "scalar"},
                pass_output_to_downstream=True,
            ),
            _node(
                "row",
                "sql_execute",
                {
                    "data_source": "warehouse",
                    "sql": "SELECT 1 AS id, 'ada' AS name",
                    "fetch_mode": "first_row",
                },
                pass_output_to_downstream=True,
            ),
            _node(
                "none",
                "sql_execute",
                {"data_source": "warehouse", "sql": "SELECT 7"},
                pass_output_to_downstream=True,
            ),
            _node(
                "empty",
                "sql_execute",
                {
                    "data_source": "warehouse",
                    "sql": "SELECT 1 WHERE false",
                    "fetch_mode": "scalar",
                },
                pass_output_to_downstream=True,
            ),
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success", body
    scalar = _xcom(client, body["id"], _attempt(body, "scalar")["id"])
    assert scalar["scalar"] == 42
    row = _xcom(client, body["id"], _attempt(body, "row")["id"])
    assert json.loads(row["first_row"]) == {"id": 1, "name": "ada"}
    assert _xcom(client, body["id"], _attempt(body, "none")["id"]) == {}
    empty_messages = _messages(client, body["id"], _attempt(body, "empty")["id"])
    assert "fetch_mode scalar: query returned no rows; no xcom published" in empty_messages


def test_sql_execute_autocommit_restores_the_connection(tmp_path, pg_target):
    connection = pg_target.connect()
    try:
        outcome = run_sql_execute(
            connection=connection,
            sql="SELECT 1",
            log_path=tmp_path / "autocommit.log",
            cancel=_NoCancel(),  # type: ignore[arg-type]
            timeout_seconds=5,
            autocommit=True,
        )
    finally:
        restored = connection.autocommit
        connection.close()
    assert outcome.status == "success"
    assert restored is False


def test_sql_execute_autocommit_for_vacuum(client, pg_target):
    _source(client, pg_target)
    plain = _publish(
        client,
        "phase-a-vacuum-plain",
        [_node("vacuum", "sql_execute", {"data_source": "warehouse", "sql": "VACUUM"})],
    )
    body = _run(client, plain)
    assert body["status"] == "failed", body

    autocommit = _publish(
        client,
        "phase-a-vacuum-autocommit",
        [
            _node(
                "vacuum",
                "sql_execute",
                {"data_source": "warehouse", "sql": "VACUUM", "autocommit": True},
            )
        ],
    )
    body = _run(client, autocommit)
    assert body["status"] == "success", body
