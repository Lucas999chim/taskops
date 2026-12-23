"""Short Circuit operator: condition modes, graceful skip, trigger rules, and guards."""

from __future__ import annotations

import time

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.database import get_session_factory
from app.models.audit import Audit
from app.services.graph import reachable_node_ids
from app.services.logs import log_message
from app.services.operators import short_circuit as short_circuit_module
from app.services.operators.binding import CheckEnv
from app.services.operators.short_circuit import (
    Condition,
    ShortCircuitRejected,
    evaluate_condition,
    parse_condition,
    parse_sql,
)
from app.services.operators.sql_readonly import ReadonlySqlRejected
from app.services.xcom import TemplateScope
from app.worker import poll_once
from tests.rbac_helpers import (
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    login,
)


def _engine(monkeypatch, node_mode: bool) -> None:
    for key, value in {
        "NODE_LEVEL_CONCURRENCY": "1" if node_mode else "0",
        "NODE_CANCEL_POLL_MS": "50",
        "NODE_LEASE_TTL_SECONDS": "60",
        "NODE_MAX_PARALLEL_PER_RUN": "4",
        "WORKER_NODE_SLOTS": "4",
        "NODE_MAX_PARALLEL_GLOBAL": "16",
    }.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()


def _source(client, pg_target, name: str = "warehouse") -> dict:
    created = client.post(
        "/data-sources",
        json={
            "name": name,
            "jdbc_url": pg_target.jdbc_url,
            "driver": "postgresql",
            "username": pg_target.username,
            "password": pg_target.password,
        },
    )
    assert created.status_code == 201, created.text
    return created.json()


def _publish(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 4})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int, inputs: dict | None = None) -> int:
    body = {} if inputs is None else {"inputs": inputs}
    response = client.post(f"/dags/{dag_id}/trigger", json=body)
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def _settle(client, run_id: int, *, node_mode: bool) -> dict:
    if not node_mode:
        assert poll_once() == run_id
        return client.get(f"/runs/{run_id}").json()
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        poll_once()
        body = client.get(f"/runs/{run_id}").json()
        if body["status"] not in {"queued", "running"}:
            return body
        time.sleep(0.02)
    raise AssertionError(client.get(f"/runs/{run_id}").json())


def _statuses(body: dict) -> dict[str, str]:
    return {row["node_id"]: row["status"] for row in body["attempts"] if row["node_id"]}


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


def _alert_audits(run_id: int) -> list[Audit]:
    with get_session_factory()() as session:
        return list(
            session.scalars(
                select(Audit).where(
                    Audit.resource_id == str(run_id),
                    Audit.action.in_(("alert_sent", "alert_failed")),
                )
            ).all()
        )


def _node(node_id: str, operator: str, config: dict, **extra) -> dict:
    node = {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": config,
    }
    node.update(extra)
    return node


def _xcom_command(body: str) -> str:
    return "printf '%s\\n' 'XCOM " + body + "'"


def _xcom_config(**overrides) -> dict:
    config = {
        "mode": "xcom",
        "upstream_node_id": "produce",
        "key": "go",
        "comparator": "truthy",
        "value": "",
    }
    config.update(overrides)
    return config


def test_catalog_exposes_short_circuit_under_control(client):
    response = client.get("/operators/catalog")
    assert response.status_code == 200, response.text
    entry = next(row for row in response.json()["operators"] if row["id"] == "short_circuit")
    assert entry["builtin"] is True
    assert entry["label"] == "Short Circuit"
    assert entry["category"] == "Control"
    assert entry["kind"] == "branch"
    params = {param["name"]: param for param in entry["params"]}
    assert params["mode"]["options"] == ["xcom", "template", "sql"]
    assert params["data_source"]["type"] == "connection"
    assert params["data_source"]["connection_kind"] == "data_source"
    assert params["sql"]["templateable"] is True
    assert params["template"]["templateable"] is True
    assert params["upstream_node_id"]["templateable"] is False
    assert params["key"]["templateable"] is False


def test_xcom_comparators_follow_the_branch_typing_rules():
    def run(value, comparator, expected="", key="v"):
        config = {
            "mode": "xcom",
            "upstream_node_id": "up",
            "key": key,
            "comparator": comparator,
            "value": expected,
        }
        return evaluate_condition(
            config, parents={"up"}, typed={"up": {"v": value}}
        )[0]

    assert run(True, "truthy") is True
    assert run(False, "truthy") is False
    assert run(0, "truthy") is False
    assert run(1, "truthy") is True
    assert run("", "truthy") is False
    assert run("false", "truthy") is True
    assert run(True, "equals", "true") is True
    assert run(False, "equals", "true") is False
    assert run(True, "equals", "1") is True
    assert run(False, "equals", "FALSE") is True
    assert run(5, "not_equals", "5") is False
    assert run(5, "not_equals", "6") is True
    assert run(10, "gt", "9") is True
    assert run(10, "gte", "10") is True
    assert run(10, "lt", "10") is False
    assert run(10, "lte", "10") is True
    assert run("b", "gt", "a") is True
    assert run("hello world", "contains", "lo wo") is True
    assert run("hello", "contains", "z") is False

    with pytest.raises(ShortCircuitRejected, match="xcom key is missing"):
        run(True, "truthy", key="missing")
    with pytest.raises(ShortCircuitRejected, match="xcom key is null"):
        run(None, "truthy")
    with pytest.raises(ShortCircuitRejected, match="value must be a number"):
        run(10, "gt", "abc")
    with pytest.raises(ShortCircuitRejected, match="value must be true or false"):
        run(True, "equals", "maybe")
    with pytest.raises(ShortCircuitRejected, match="bool does not support >"):
        run(True, "gt", "true")
    with pytest.raises(ShortCircuitRejected, match="contains requires a string"):
        run(5, "contains", "5")
    with pytest.raises(ShortCircuitRejected, match="not a direct parent"):
        evaluate_condition(
            _xcom_config(upstream_node_id="other"),
            parents={"up"},
            typed={"up": {"go": True}},
        )
    with pytest.raises(ShortCircuitRejected, match="key is invalid"):
        evaluate_condition(
            _xcom_config(key="bad key"),
            parents={"produce"},
            typed={"produce": {"bad key": True}},
        )
    with pytest.raises(ShortCircuitRejected, match="comparator must be"):
        evaluate_condition(
            {
                "mode": "template",
                "template": "x",
                "comparator": "gt",
                "value": "1",
            },
            parents={"produce"},
            typed={},
        )


def test_template_comparators_and_false_tokens():
    def run(value, comparator, expected=""):
        config = {
            "mode": "template",
            "template": value,
            "comparator": comparator,
            "value": expected,
        }
        return evaluate_condition(config, parents=set(), typed={})[0]

    assert run("true", "truthy") is True
    assert run("hello", "truthy") is True
    assert run("False", "truthy") is False
    assert run("0", "truthy") is False
    assert run("no", "truthy") is False
    assert (
        short_circuit_module._evaluate_template(
            Condition(mode="template", comparator="non_empty", template="   ")
        )
        is False
    )
    assert run("x", "non_empty") is True
    assert run("abc", "equals", "abc") is True
    assert run("abc", "equals", "ab") is False
    assert run("abc", "not_equals", "ab") is True
    with pytest.raises(ShortCircuitRejected, match="template is required"):
        parse_condition({"mode": "template", "template": "   ", "comparator": "truthy"})


def test_sql_mode_guard_rejects_writes_and_bad_config():
    for statement in (
        "DELETE FROM t",
        "UPDATE t SET x = 1",
        "INSERT INTO t (x) VALUES (1)",
        "SELECT * INTO copy FROM t",
        "SELECT 1; SELECT 2",
        "SELECT 1 /*",
    ):
        with pytest.raises(ReadonlySqlRejected):
            parse_sql({"data_source": "warehouse", "sql": statement})
    for bad in (
        {"mode": "sql", "sql": "SELECT 1"},
        {"mode": "sql", "data_source": "warehouse", "sql": "DELETE FROM t"},
        {
            "mode": "sql",
            "data_source": "warehouse",
            "sql": "SELECT 1",
            "check_mode": "maybe",
        },
    ):
        reason = short_circuit_module.check(
            bad,
            CheckEnv(parents=set(), scope=TemplateScope({}, {})),
        )
        assert reason is not None and reason.startswith("short_circuit: "), bad
    # Inline modes must not require a data source or SQL.
    assert (
        short_circuit_module.check(
            {"mode": "template", "template": "{{ var.flag }}", "comparator": "truthy"},
            CheckEnv(parents=set(), scope=TemplateScope({}, {})),
        )
        is None
    )
    assert (
        short_circuit_module.check(
            _xcom_config(),
            CheckEnv(parents={"produce"}, scope=TemplateScope({}, {})),
        )
        is None
    )


def test_reachable_node_ids_keep_all_done_after_short_circuit():
    definition = {
        "nodes": [
            _node("gate", "short_circuit", {"mode": "template"}),
            _node("work", "bash", {}),
            _node("done", "bash", {}, trigger_rule="all_done"),
            _node("cleanup", "bash", {}, trigger_rule="all_done"),
            _node("orphan", "bash", {}, trigger_rule="none_failed_min_one_success"),
        ],
        "edges": [
            {"source": "gate", "target": "work"},
            {"source": "gate", "target": "done"},
            {"source": "work", "target": "cleanup"},
            {"source": "work", "target": "orphan"},
        ],
    }
    # done (direct all_done) and cleanup (all_done under the skipped work) stay live.
    assert reachable_node_ids(definition, {"gate": ()}) == {"gate", "done", "cleanup"}
    assert reachable_node_ids(definition, {"gate": ("work",)}) == {
        "gate",
        "work",
        "done",
        "cleanup",
        "orphan",
    }
    assert reachable_node_ids(definition, {}) == {
        "gate",
        "work",
        "done",
        "cleanup",
        "orphan",
    }


@pytest.mark.parametrize("node_mode", [False, True])
def test_xcom_true_continues_all_downstream(client, tmp_path, monkeypatch, node_mode):
    _engine(monkeypatch, node_mode)
    marker = tmp_path / "ran"
    definition = {
        "nodes": [
            _node("start", "start", {}),
            _node(
                "produce",
                "bash",
                {"command": _xcom_command('{"go": true}')},
                pass_output_to_downstream=True,
            ),
            _node(
                "gate",
                "short_circuit",
                _xcom_config(comparator="equals", value="true"),
                pass_output_to_downstream=True,
            ),
            _node("work", "bash", {"command": f"echo work > {marker}"}),
        ],
        "edges": [
            {"source": "start", "target": "produce"},
            {"source": "produce", "target": "gate"},
            {"source": "gate", "target": "work"},
        ],
    }
    dag_id = _publish(client, f"sc-xcom-true-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)
    assert body["status"] == "success", (
        body["status"],
        _statuses(body),
        {row["node_id"]: row.get("error_summary") for row in body["attempts"]},
    )
    assert _statuses(body) == {
        "start": "success",
        "produce": "success",
        "gate": "success",
        "work": "success",
    }
    assert marker.read_text(encoding="utf-8").strip() == "work"
    gate = _attempt(body, "gate")
    assert gate["selected_nodes"] == ["work"]
    messages = _messages(client, run_id, gate["id"])
    assert "started short_circuit" in messages
    assert "short_circuit xcom equals condition true: continue downstream" in messages
    assert "short_circuit selected 1 downstream node(s)" in messages
    assert _xcom(client, run_id, gate["id"]) == {"proceed": True}


@pytest.mark.parametrize("node_mode", [False, True])
def test_xcom_false_skips_without_failing_or_alerting(
    client, tmp_path, monkeypatch, node_mode
):
    _engine(monkeypatch, node_mode)
    alerts: list[int] = []
    monkeypatch.setattr(
        "app.services.failure_alerts.dispatch_run_failure_alerts",
        lambda run_id, **kwargs: alerts.append(run_id),
    )
    child_marker = tmp_path / "child"
    grandchild_marker = tmp_path / "grandchild"
    definition = {
        "nodes": [
            _node("start", "start", {}),
            _node(
                "produce",
                "bash",
                {"command": _xcom_command('{"go": false}')},
                pass_output_to_downstream=True,
            ),
            _node(
                "gate",
                "short_circuit",
                _xcom_config(comparator="truthy"),
                pass_output_to_downstream=True,
            ),
            _node("child", "bash", {"command": f"echo child > {child_marker}"}),
            _node(
                "grandchild",
                "bash",
                {"command": f"echo grandchild > {grandchild_marker}"},
            ),
        ],
        "edges": [
            {"source": "start", "target": "produce"},
            {"source": "produce", "target": "gate"},
            {"source": "gate", "target": "child"},
            {"source": "child", "target": "grandchild"},
        ],
    }
    dag_id = _publish(client, f"sc-xcom-false-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)

    assert body["status"] == "success", body
    assert _statuses(body) == {
        "start": "success",
        "produce": "success",
        "gate": "success",
        "child": "cancelled",
        "grandchild": "cancelled",
    }
    for skipped_id in ("child", "grandchild"):
        skipped = _attempt(body, skipped_id)
        assert skipped["error_summary"] == "cancelled: short_circuit", skipped
        assert "cancelled: short_circuit" in _messages(client, run_id, skipped["id"])
    gate = _attempt(body, "gate")
    assert gate["selected_nodes"] == []
    assert gate["error_summary"] is None
    assert not child_marker.exists()
    assert not grandchild_marker.exists()
    messages = _messages(client, run_id, gate["id"])
    assert "short_circuit xcom truthy condition false: skip downstream" in messages
    assert "short_circuit skipped all downstream nodes" in messages
    assert _xcom(client, run_id, gate["id"]) == {"proceed": False}
    assert alerts == []
    assert _alert_audits(run_id) == []


@pytest.mark.parametrize("node_mode", [False, True])
def test_template_mode_uses_variables_inputs_and_macros(
    client, tmp_path, monkeypatch, node_mode
):
    _engine(monkeypatch, node_mode)
    marker = tmp_path / "after-gate"
    definition = {
        "nodes": [
            _node(
                "start",
                "start",
                {},
                inputs=[{"name": "skip_flag", "type": "string"}],
            ),
            _node(
                "gate",
                "short_circuit",
                {
                    "mode": "template",
                    "template": "{{ var.env }}-{{ input.skip_flag }}",
                    "comparator": "equals",
                    "value": "prod-true",
                },
                pass_output_to_downstream=True,
            ),
            _node(
                "work",
                "bash",
                {"command": f"echo ran > {marker}"},
            ),
        ],
        "edges": [
            {"source": "start", "target": "gate"},
            {"source": "gate", "target": "work"},
        ],
        "variables": [{"name": "env", "value": "prod"}],
    }
    dag_id = _publish(client, f"sc-template-{node_mode}", definition)

    true_run = _trigger(client, dag_id, inputs={"skip_flag": "true"})
    body = _settle(client, true_run, node_mode=node_mode)
    assert body["status"] == "success", body
    assert _statuses(body)["gate"] == "success"
    assert _statuses(body)["work"] == "success"
    assert marker.exists()
    marker.unlink()

    false_run = _trigger(client, dag_id, inputs={"skip_flag": "false"})
    body = _settle(client, false_run, node_mode=node_mode)
    assert body["status"] == "success", body
    assert _statuses(body) == {
        "start": "success",
        "gate": "success",
        "work": "cancelled",
    }
    assert not marker.exists()
    gate = _attempt(body, "gate")
    assert _xcom(client, false_run, gate["id"]) == {"proceed": False}


@pytest.mark.parametrize("node_mode", [False, True])
def test_all_done_runs_and_none_failed_join_after_short_circuit(
    client, tmp_path, monkeypatch, node_mode
):
    _engine(monkeypatch, node_mode)
    direct_marker = tmp_path / "direct-done"
    cleanup_marker = tmp_path / "cleanup"
    join_marker = tmp_path / "join"
    orphan_marker = tmp_path / "orphan"
    work_marker = tmp_path / "work-ran"
    definition = {
        "nodes": [
            _node("start", "start", {}),
            _node(
                "gate",
                "short_circuit",
                {
                    "mode": "template",
                    "template": "off",
                    "comparator": "truthy",
                },
                pass_output_to_downstream=True,
            ),
            _node("work", "bash", {"command": f"echo work > {work_marker}"}),
            _node("other", "bash", {"command": "true"}),
            _node(
                "join",
                "bash",
                {"command": f"echo join > {join_marker}"},
                trigger_rule="none_failed_min_one_success",
            ),
            _node(
                "direct_done",
                "bash",
                {"command": f"echo {{{{ xcom.gate.proceed }}}} > {direct_marker}"},
                trigger_rule="all_done",
            ),
            _node(
                "cleanup",
                "bash",
                {"command": f"echo cleanup > {cleanup_marker}"},
                trigger_rule="all_done",
            ),
            _node(
                "orphan",
                "bash",
                {"command": f"echo orphan > {orphan_marker}"},
                trigger_rule="none_failed_min_one_success",
            ),
        ],
        "edges": [
            {"source": "start", "target": "gate"},
            {"source": "start", "target": "other"},
            {"source": "gate", "target": "work"},
            {"source": "gate", "target": "direct_done"},
            {"source": "work", "target": "join"},
            {"source": "other", "target": "join"},
            {"source": "work", "target": "cleanup"},
            {"source": "work", "target": "orphan"},
        ],
    }
    dag_id = _publish(client, f"sc-all-done-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)

    assert body["status"] == "success", (
        body["status"],
        _statuses(body),
        {row["node_id"]: row.get("error_summary") for row in body["attempts"]},
    )
    assert _statuses(body) == {
        "start": "success",
        "gate": "success",
        "work": "cancelled",
        "other": "success",
        "join": "success",
        "direct_done": "success",
        "cleanup": "success",
        "orphan": "cancelled",
    }
    assert not work_marker.exists()
    assert not orphan_marker.exists()
    assert direct_marker.read_text(encoding="utf-8").strip() == "false"
    assert join_marker.read_text(encoding="utf-8").strip() == "join"
    assert cleanup_marker.read_text(encoding="utf-8").strip() == "cleanup"


@pytest.mark.parametrize("node_mode", [False, True])
def test_sql_mode_truthy_and_row_exists(client, pg_target, tmp_path, monkeypatch, node_mode):
    _engine(monkeypatch, node_mode)
    _source(client, pg_target)

    def run_case(name: str, sql: str, check_mode: str) -> dict:
        marker = tmp_path / f"{name}-{node_mode}"
        definition = {
            "nodes": [
                _node("start", "start", {}),
                _node(
                    "gate",
                    "short_circuit",
                    {
                        "mode": "sql",
                        "data_source": "warehouse",
                        "sql": sql,
                        "check_mode": check_mode,
                        "max_retries": 2,
                    },
                    pass_output_to_downstream=True,
                ),
                _node("work", "bash", {"command": f"echo work > {marker}"}),
            ],
            "edges": [
                {"source": "start", "target": "gate"},
                {"source": "gate", "target": "work"},
            ],
        }
        dag_id = _publish(client, f"sc-{name}-{node_mode}", definition)
        run_id = _trigger(client, dag_id)
        body = _settle(client, run_id, node_mode=node_mode)
        assert body["status"] == "success", body
        gate = _attempt(body, "gate")
        messages = _messages(client, run_id, gate["id"])
        assert "started short_circuit" in messages
        assert f"running short_circuit: {sql}" in messages
        proceed = name not in {"truthy-zero", "truthy-empty", "rows-empty"}
        assert marker.exists() is proceed
        assert gate["selected_nodes"] == (["work"] if proceed else [])
        assert _xcom(client, run_id, gate["id"]) == {"proceed": proceed}
        return body

    run_case("truthy-true", "SELECT true", "truthy")
    run_case("truthy-zero", "SELECT 0", "truthy")
    run_case("truthy-empty", "SELECT 1 WHERE false", "truthy")
    run_case("rows-one", "SELECT 1", "row_exists")
    run_case("rows-empty", "SELECT 1 WHERE false", "row_exists")


@pytest.mark.parametrize("node_mode", [False, True])
def test_sql_mode_rejects_writes_without_retry_or_mutation(
    client, pg_target, tmp_path, monkeypatch, node_mode
):
    _engine(monkeypatch, node_mode)
    _source(client, pg_target)
    pg_target.execute("CREATE TABLE sc_guard (id integer primary key, note text)")
    pg_target.execute("INSERT INTO sc_guard (id, note) VALUES (1, 'kept')")
    downstream = tmp_path / f"should-not-run-{node_mode}"
    definition = {
        "nodes": [
            _node("start", "start", {}),
            _node(
                "gate",
                "short_circuit",
                {
                    "mode": "sql",
                    "data_source": "warehouse",
                    "sql": "DELETE FROM sc_guard",
                    "check_mode": "truthy",
                    "max_retries": 2,
                },
            ),
            _node("work", "bash", {"command": f"echo ran > {downstream}"}),
        ],
        "edges": [
            {"source": "start", "target": "gate"},
            {"source": "gate", "target": "work"},
        ],
    }
    dag_id = _publish(client, f"sc-sql-write-{node_mode}", definition)
    run_id = _trigger(client, dag_id)
    body = _settle(client, run_id, node_mode=node_mode)
    assert body["status"] == "failed", body
    statuses = _statuses(body)
    assert statuses["gate"] == "failed"
    assert statuses["work"] == "cancelled"
    assert not downstream.exists()
    gate = _attempt(body, "gate")
    assert len([row for row in body["attempts"] if row["node_id"] == "gate"]) == 1
    messages = _messages(client, run_id, gate["id"])
    assert "short_circuit failed: DELETE is not a result set" in messages
    assert pg_target.fetchone("SELECT note FROM sc_guard WHERE id = 1") == ("kept",)


@pytest.mark.parametrize("mode", ["xcom", "template"])
def test_inline_modes_reject_timeout_and_retry_settings(client, tmp_path, mode):
    config = (
        _xcom_config(timeout_seconds=30)
        if mode == "xcom"
        else {"mode": "template", "template": "true", "comparator": "truthy", "timeout_seconds": 30}
    )
    definition = {
        "nodes": [
            _node("produce", "bash", {"command": "true"}),
            _node("gate", "short_circuit", config),
        ],
        "edges": [{"source": "produce", "target": "gate"}],
    }
    created = client.post("/dags", json={"name": f"sc-inline-timeout-{mode}"})
    dag_id = created.json()["id"]
    response = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert response.status_code == 400, response.text
    assert "control nodes do not support timeout_seconds" in response.json()["detail"]


@pytest.mark.parametrize("mode", ["xcom", "template"])
def test_inline_modes_reject_enabled_retry_settings(client, mode):
    base = (
        _xcom_config()
        if mode == "xcom"
        else {"mode": "template", "template": "true", "comparator": "truthy"}
    )
    created = client.post("/dags", json={"name": f"sc-inline-retry-{mode}"})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    for key, value in (
        ("max_retries", 2),
        ("retry_delay_seconds", 5),
        ("retry_exponential_backoff", True),
    ):
        definition = {
            "nodes": [
                _node("produce", "bash", {"command": "true"}),
                _node("gate", "short_circuit", {**base, key: value}),
            ],
            "edges": [{"source": "produce", "target": "gate"}],
        }
        response = client.post(
            f"/dags/{dag_id}/versions", json={"definition": definition}
        )
        assert response.status_code == 400, (key, response.text)
        assert key in response.json()["detail"], response.json()["detail"]
        draft = client.put(f"/dags/{dag_id}/draft", json={"definition": definition})
        assert draft.status_code == 400, (key, draft.text)
        assert key in draft.json()["detail"]
        dry = client.post(f"/dags/{dag_id}/dry-run", json={"definition": definition})
        assert dry.status_code == 400, (key, dry.text)
        assert key in dry.json()["detail"]
    assert client.get(f"/dags/{dag_id}/dry-runs").json()["items"] == []

    # Disabled retry defaults stay accepted for serialized definitions.
    neutral = {
        "nodes": [
            _node("produce", "bash", {"command": "true"}),
            _node(
                "gate",
                "short_circuit",
                {
                    **base,
                    "max_retries": 0,
                    "retry_delay_seconds": 0,
                    "retry_exponential_backoff": False,
                },
            ),
        ],
        "edges": [{"source": "produce", "target": "gate"}],
    }
    response = client.post(f"/dags/{dag_id}/versions", json={"definition": neutral})
    assert response.status_code == 201, response.text
    dry = client.post(f"/dags/{dag_id}/dry-run", json={"definition": neutral})
    assert dry.status_code == 201, dry.text
    assert dry.json()["dry_run"] is True


def test_sql_mode_allows_executable_timeout_and_retry_settings(
    client, pg_target, monkeypatch
):
    _engine(monkeypatch, False)
    _source(client, pg_target)
    definition = {
        "nodes": [
            _node("start", "start", {}),
            _node(
                "gate",
                "short_circuit",
                {
                    "mode": "sql",
                    "data_source": "warehouse",
                    "sql": "SELECT 1",
                    "check_mode": "row_exists",
                    "timeout_seconds": 30,
                    "max_retries": 2,
                    "retry_delay_seconds": 1,
                    "retry_exponential_backoff": True,
                },
            ),
        ],
        "edges": [{"source": "start", "target": "gate"}],
    }
    dag_id = _publish(client, "sc-sql-timeout", definition)
    body = _settle(client, _trigger(client, dag_id), node_mode=False)
    assert body["status"] == "success", body


def test_connection_refs_team_scope_delete_guard_and_export(client, pg_target):
    source = _source(client, pg_target, name="sc-src")
    dag_id = _publish(
        client,
        "sc-ref-task",
        {
            "nodes": [
                _node("start", "start", {}),
                _node(
                    "gate",
                    "short_circuit",
                    {
                        "mode": "sql",
                        "data_source": "sc-src",
                        "sql": "SELECT 1",
                        "check_mode": "truthy",
                    },
                ),
            ],
            "edges": [{"source": "start", "target": "gate"}],
        },
    )
    exported = client.get(f"/dags/{dag_id}/export?source=active")
    assert exported.status_code == 200, exported.text
    refs = exported.json()["connection_refs"]
    assert any(
        entry == {"kind": "data_source", "name": "sc-src"}
        for entry in refs.values()
    ), refs

    refused = client.delete(f"/data-sources/{source['id']}")
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"]["tasks"] == [{"id": dag_id, "name": "sc-ref-task"}]

    # Inline xcom/template modes do not register a data source reference.
    stray = _source(client, pg_target, name="sc-stray")
    _publish(
        client,
        "sc-inline-stray",
        {
            "nodes": [
                _node("start", "start", {}),
                _node(
                    "gate",
                    "short_circuit",
                    {
                        "mode": "template",
                        "template": "true",
                        "comparator": "truthy",
                        "data_source": "sc-stray",
                    },
                ),
            ],
            "edges": [{"source": "start", "target": "gate"}],
        },
    )
    assert client.delete(f"/data-sources/{stray['id']}").status_code == 204

    # Team Scope: an editor outside the source's team cannot save a sql-mode
    # short_circuit referencing it, while a global source stays writable.
    team_a = create_team(client, "SC Team A")
    scoped = client.post(
        "/data-sources",
        json={
            "name": "sc-team-a",
            "jdbc_url": pg_target.jdbc_url,
            "driver": "postgresql",
            "username": pg_target.username,
            "password": pg_target.password,
            "team_id": team_a,
        },
    )
    assert scoped.status_code == 201, scoped.text
    folder_id = create_folder(client, "SC folder")
    create_local_user(client, "sc-editor-b")
    grant_folder_acl(client, folder_id, "sc-editor-b", "Editor")
    headers = login(client, "sc-editor-b")
    task = client.post(
        "/dags", json={"name": "sc-team-task", "folder_id": folder_id}
    )
    assert task.status_code == 201, task.text
    task_id = task.json()["id"]
    blocked = client.put(
        f"/dags/{task_id}/draft",
        headers=headers,
        json={
            "definition": {
                "nodes": [
                    _node(
                        "gate",
                        "short_circuit",
                        {
                            "mode": "sql",
                            "data_source": "sc-team-a",
                            "sql": "SELECT 1",
                            "check_mode": "truthy",
                        },
                    )
                ],
                "edges": [],
            }
        },
    )
    assert blocked.status_code == 403, blocked.text
    assert "not available to your team" in blocked.json()["detail"]
