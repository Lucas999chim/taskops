"""Branch operator: one comparison, then the true or false edge."""

from __future__ import annotations

from pathlib import Path

import pytest

from app.services.graph import reachable_node_ids
from app.services.logs import log_message
from app.services.operators.branch import run_branch
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


def _version(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int) -> int:
    response = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _xcom_command(body: str) -> str:
    return "printf '%s\n' 'XCOM " + body + "'"


def _graph(
    tmp_path: Path,
    *,
    body: str,
    field: str,
    op: str,
    right: object,
) -> tuple[dict, Path, Path, Path, Path]:
    yes = tmp_path / "yes"
    no = tmp_path / "no"
    after = tmp_path / "after"
    other = tmp_path / "other"
    definition = {
        "nodes": [
            {
                "id": "up", "display_name": "up",
                "operator": "bash",
                "pass_output_to_downstream": True,
                "config": {"command": _xcom_command(body)},
            },
            {
                "id": "other", "display_name": "other",
                "operator": "bash",
                "config": {"command": f"echo other > {other}"},
            },
            {
                "id": "gate", "display_name": "gate",
                "operator": "branch",
                "config": {
                    "left_node": "up",
                    "left_field": field,
                    "op": op,
                    "right": right,
                },
            },
            {"id": "yes", "display_name": "yes", "operator": "bash", "config": {"command": f"echo yes > {yes}"}},
            {"id": "no", "display_name": "no", "operator": "bash", "config": {"command": f"echo no > {no}"}},
            {"id": "after", "display_name": "after", "operator": "bash", "config": {"command": f"echo after > {after}"}},
        ],
        "edges": [
            {"source": "up", "target": "gate"},
            {"source": "gate", "target": "yes", "label": "true"},
            {"source": "gate", "target": "no", "label": "false"},
            {"source": "yes", "target": "after"},
        ],
    }
    return definition, yes, no, after, other


def _statuses(client, run_id: int) -> dict[str, str]:
    body = client.get(f"/runs/{run_id}").json()
    return {row["node_id"]: row["status"] for row in body["attempts"] if row["node_id"]}


def _gate_log(client, run_id: int) -> list[str]:
    body = client.get(f"/runs/{run_id}").json()
    gate = next(row for row in body["attempts"] if row["node_id"] == "gate")
    content = client.get(f"/runs/{run_id}/attempts/{gate['id']}/log").json()["content"]
    return [log_message(line) for line in content.splitlines()]


def test_zero_equals_zero_walks_the_true_edge(client, tmp_path):
    definition, yes, no, after, other = _graph(
        tmp_path,
        body='{"row_count": 0}',
        field="row_count",
        op="==",
        right=0,
    )
    dag_id = _version(client, "branch-true", definition)
    run_id = _trigger(client, dag_id)
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    assert _statuses(client, run_id) == {
        "up": "success",
        "other": "success",
        "gate": "success",
        "yes": "success",
        "after": "success",
        "no": "cancelled",
    }
    assert yes.read_text(encoding="utf-8").strip() == "yes"
    assert after.read_text(encoding="utf-8").strip() == "after"
    assert other.read_text(encoding="utf-8").strip() == "other"
    assert no.exists() is False
    messages = _gate_log(client, run_id)
    started = messages.index("started branch")
    evaluated = messages.index("eval 0 == 0 → true")
    selected = messages.index("branch selected true")
    assert started < evaluated < selected


def test_mismatch_walks_the_false_edge(client, tmp_path):
    definition, yes, no, after, other = _graph(
        tmp_path,
        body='{"row_count": 0}',
        field="row_count",
        op="==",
        right=1,
    )
    dag_id = _version(client, "branch-false", definition)
    run_id = _trigger(client, dag_id)
    assert poll_once() == run_id
    assert client.get(f"/runs/{run_id}").json()["status"] == "success"
    assert _statuses(client, run_id)["yes"] == "cancelled"
    assert _statuses(client, run_id)["after"] == "cancelled"
    assert _statuses(client, run_id)["no"] == "success"
    assert _statuses(client, run_id)["other"] == "success"
    assert no.read_text(encoding="utf-8").strip() == "no"
    assert yes.exists() is False
    assert after.exists() is False
    assert other.exists() is True
    messages = _gate_log(client, run_id)
    assert "eval 0 == 1 → false" in messages
    assert "branch selected false" in messages


def test_bool_string_is_a_type_mismatch(client, tmp_path):
    definition, yes, no, after, other = _graph(
        tmp_path,
        body='{"ok": true}',
        field="ok",
        op="==",
        right="true",
    )
    dag_id = _version(client, "branch-mismatch", definition)
    run_id = _trigger(client, dag_id)
    assert poll_once() == run_id
    assert client.get(f"/runs/{run_id}").json()["status"] == "failed"
    statuses = _statuses(client, run_id)
    assert statuses["gate"] == "failed"
    assert statuses["yes"] == "cancelled"
    assert statuses["no"] == "cancelled"
    assert statuses["after"] == "cancelled"
    assert statuses["other"] == "success"
    assert yes.exists() is False
    assert no.exists() is False
    assert after.exists() is False
    messages = _gate_log(client, run_id)
    assert "started branch" in messages
    assert "branch failed: type mismatch: bool == string" in messages
    assert not any(line.startswith("eval ") for line in messages)
    assert not any(line.startswith("branch selected") for line in messages)


def test_missing_field_is_an_error(client, tmp_path):
    definition, yes, no, _after, _other = _graph(
        tmp_path,
        body='{"row_count": 1}',
        field="status",
        op="==",
        right="ok",
    )
    dag_id = _version(client, "branch-missing", definition)
    run_id = _trigger(client, dag_id)
    assert poll_once() == run_id
    assert client.get(f"/runs/{run_id}").json()["status"] == "failed"
    statuses = _statuses(client, run_id)
    assert statuses["gate"] == "failed"
    assert statuses["yes"] == "cancelled"
    assert statuses["no"] == "cancelled"
    messages = _gate_log(client, run_id)
    started = messages.index("started branch")
    failed = messages.index("branch failed: field status is missing")
    assert started < failed
    assert yes.exists() is False
    assert no.exists() is False


def test_publish_and_debug_require_true_and_false_edges(client):
    created = client.post("/dags", json={"name": "branch-edges"})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    definition = {
        "nodes": [
            {"id": "up", "display_name": "up", "operator": "bash", "config": {"command": "true"}},
            {
                "id": "gate", "display_name": "gate",
                "operator": "branch",
                "config": {
                    "left_node": "up",
                    "left_field": "ok",
                    "op": "==",
                    "right": True,
                },
            },
            {"id": "yes", "display_name": "yes", "operator": "bash", "config": {"command": "true"}},
        ],
        "edges": [
            {"source": "up", "target": "gate"},
            {"source": "gate", "target": "yes", "label": "true"},
        ],
    }
    refused = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert refused.status_code == 400
    assert refused.json()["detail"] == "gate: branch requires outgoing edges labeled true and false"
    debug = client.post(f"/dags/{dag_id}/debug", json={"definition": definition})
    assert debug.status_code == 400
    assert debug.json()["detail"] == refused.json()["detail"]


def test_null_number_one_and_string_true_do_not_match_bool(tmp_path):
    log_path = tmp_path / "branch.log"
    outgoing = ["true", "false"]
    parents = {"up"}

    missing = run_branch(
        config={"left_node": "up", "left_field": "ok", "op": "==", "right": True},
        parents=parents,
        values={"up": {}},
        outgoing=outgoing,
        log_path=log_path,
    )
    assert missing.status == "failed"
    assert missing.message == "field ok is missing"
    assert missing.selected_edge is None

    null = run_branch(
        config={"left_node": "up", "left_field": "ok", "op": "==", "right": True},
        parents=parents,
        values={"up": {"ok": None}},
        outgoing=outgoing,
        log_path=log_path,
    )
    assert null.status == "failed"
    assert null.message == "field ok is null"

    number = run_branch(
        config={"left_node": "up", "left_field": "ok", "op": "==", "right": True},
        parents=parents,
        values={"up": {"ok": 1}},
        outgoing=outgoing,
        log_path=log_path,
    )
    assert number.status == "failed"
    assert number.message == "type mismatch: number == bool"

    text = run_branch(
        config={"left_node": "up", "left_field": "ok", "op": "==", "right": True},
        parents=parents,
        values={"up": {"ok": "true"}},
        outgoing=outgoing,
        log_path=log_path,
    )
    assert text.status == "failed"
    assert text.message == "type mismatch: string == bool"

    same = run_branch(
        config={"left_node": "up", "left_field": "ok", "op": "==", "right": True},
        parents=parents,
        values={"up": {"ok": True}},
        outgoing=outgoing,
        log_path=log_path,
    )
    assert same.status == "success"
    assert same.selected_edge == "true"

    ordered = run_branch(
        config={"left_node": "up", "left_field": "ok", "op": ">", "right": False},
        parents=parents,
        values={"up": {"ok": True}},
        outgoing=outgoing,
        log_path=log_path,
    )
    assert ordered.status == "failed"
    assert ordered.message == "bool does not support >"


def test_reachable_node_ids_follow_only_the_selected_label():
    definition = {
        "nodes": [
            {"id": "up", "display_name": "up", "operator": "bash"},
            {"id": "gate", "display_name": "gate", "operator": "branch"},
            {"id": "yes", "display_name": "yes", "operator": "bash"},
            {"id": "no", "display_name": "no", "operator": "bash"},
            {"id": "after", "display_name": "after", "operator": "bash"},
            {"id": "other", "display_name": "other", "operator": "bash"},
        ],
        "edges": [
            {"source": "up", "target": "gate"},
            {"source": "gate", "target": "yes", "label": "true"},
            {"source": "gate", "target": "no", "label": "false"},
            {"source": "yes", "target": "after"},
        ],
    }
    assert reachable_node_ids(definition, {}) == {"up", "gate", "yes", "no", "after", "other"}
    assert reachable_node_ids(definition, {"gate": "true"}) == {"up", "gate", "yes", "after", "other"}
    assert reachable_node_ids(definition, {"gate": "false"}) == {"up", "gate", "no", "other"}
