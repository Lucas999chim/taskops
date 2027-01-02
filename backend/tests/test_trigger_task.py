"""trigger_task cross-task orchestration operator."""

from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select, update

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.run import Run
from app.services.logs import log_message
from app.services.node_executor.control import evaluate_ready_control_nodes
from app.services.operators.trigger_task import (
    MAX_TRIGGER_DEPTH,
    TriggerTaskRejected,
    parse_spec,
)
from app.services.lifecycle import utcnow
from app.services.reschedule import wake_due_reschedules
from app.services.xcom import ExpandSite, render_templates, TemplateScope
from app.worker import poll_once
from tests.rbac_helpers import (
    add_team_member,
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    grant_task_acl,
    login,
)


@pytest.fixture()
def node_mode(monkeypatch):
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
    yield
    get_settings.cache_clear()


def _node(node_id: str, operator: str, config: dict, **extra: object) -> dict:
    node = {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": config,
    }
    node.update(extra)
    return node


def _definition(nodes: list[dict], edges: list[dict] | None = None, **extra: object) -> dict:
    body = {"nodes": nodes, "edges": edges or []}
    body.update(extra)
    return body


def _publish(
    client,
    name: str,
    definition: dict,
    *,
    concurrency: int = 4,
    headers: dict[str, str] | None = None,
) -> int:
    created = client.post(
        "/dags",
        json={"name": name, "concurrency": concurrency},
        headers=headers,
    )
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": definition},
        headers=headers,
    )
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(
    client,
    dag_id: int,
    body: dict | None = None,
    *,
    headers: dict[str, str] | None = None,
) -> int:
    response = client.post(
        f"/dags/{dag_id}/trigger",
        json=body or {},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def _attempt(body: dict, node_id: str) -> dict:
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _messages(client, run_id: int, attempt_id: int) -> list[str]:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    return [log_message(line) for line in response.json()["content"].splitlines()]


def _rewind(client, run_id: int, node_id: str) -> None:
    with get_session_factory()() as session:
        rows = session.scalars(
            select(Attempt)
            .where(
                Attempt.run_id == run_id,
                Attempt.node_id == node_id,
                Attempt.read_only.is_(False),
            )
            .order_by(Attempt.id.desc())
        ).all()
        changed = False
        for row in rows:
            if row.status == "rescheduled":
                row.reschedule_at = datetime.now(timezone.utc) - timedelta(seconds=1)
                changed = True
        assert changed, f"no rescheduled attempt for {run_id}/{node_id}"
        session.commit()


def _runs_of(client, dag_id: int) -> list[dict]:
    response = client.get(f"/dags/{dag_id}/runs")
    assert response.status_code == 200, response.text
    return list(response.json()["items"])


def _xcom(client, run_id: int) -> dict:
    response = client.get(f"/runs/{run_id}/xcom")
    assert response.status_code == 200, response.text
    for row in response.json()["attempts"]:
        if row["xcom"]["status"] == "ok" and row["xcom"]["values"]:
            return row["xcom"]["values"]
    return {}


def _input_values(run_body: dict) -> dict[str, str]:
    values: dict[str, str] = {}
    for row in run_body["inputs"]:
        if "value" in row:
            values[row["name"]] = row["value"]
    return values


def _simple_target(client, name: str = "target-task", command: str = "true") -> int:
    return _publish(
        client,
        name,
        _definition([_node("work", "bash", {"command": command})]),
    )


# ---------------------------------------------------------------------------
# spec parsing and pure template expansion
# ---------------------------------------------------------------------------


def test_parse_spec_defaults_and_rejections():
    spec = parse_spec({"target_dag_id": "42"})
    assert spec.target_dag_id == 42
    assert spec.inputs == {}
    assert spec.wait_for_completion is True
    assert spec.poke_interval_seconds == 15
    assert spec.on_conflict == "fail"
    assert spec.propagate_failure is True

    parsed = parse_spec(
        {
            "target_dag_id": 7,
            "inputs": '{"label": "{{ input.label }}"}',
            "wait_for_completion": False,
            "poke_interval_seconds": 5,
            "on_conflict": "wait",
            "propagate_failure": False,
        }
    )
    assert parsed.target_dag_id == 7
    assert parsed.inputs == {"label": "{{ input.label }}"}
    assert parsed.wait_for_completion is False
    assert parsed.poke_interval_seconds == 5
    assert parsed.on_conflict == "wait"
    assert parsed.propagate_failure is False

    # Static checks allow an entire JSON document to come from a template.
    assert parse_spec({"target_dag_id": 1, "inputs": "{{ var.payload }}"}, allow_templates=True).inputs == {}

    for bad in (
        {},
        {"target_dag_id": 0},
        {"target_dag_id": "abc"},
        {"target_dag_id": True},
        {"target_dag_id": 1, "inputs": "[1, 2]"},
        {"target_dag_id": 1, "inputs": "not json"},
        {"target_dag_id": 1, "inputs": 3},
        {"target_dag_id": 1, "wait_for_completion": "yes"},
        {"target_dag_id": 1, "propagate_failure": "no"},
        {"target_dag_id": 1, "on_conflict": "retry"},
        {"target_dag_id": 1, "poke_interval_seconds": 4},
        {"target_dag_id": 1, "poke_interval_seconds": 3601},
        {"target_dag_id": 1, "poke_interval_seconds": True},
    ):
        with pytest.raises(TriggerTaskRejected):
            parse_spec(bad)


def test_nested_template_site_expands_object_and_list_strings():
    config = {
        "inputs": {
            "plain": "hello",
            "nested": {"label": "{{ var.env }}", "keep": 3},
            "items": ["{{ input.name }}", {"deep": "x-{{ ds }}"}],
        }
    }
    from app.services.xcom import BoundInput

    scope = TemplateScope(
        variables={"env": "prod"},
        inputs={"name": BoundInput("string", "ada", False, False)},
        macros={"ds": "2026-12-22"},
    )
    rendered = render_templates(
        config,
        sites=(
            ExpandSite(("inputs",), "plain"),
            ExpandSite(("inputs", "**"), "plain"),
        ),
        parents=set(),
        xcom={},
        scope=scope,
    )
    assert rendered["inputs"] == {
        "plain": "hello",
        "nested": {"label": "prod", "keep": 3},
        "items": ["ada", {"deep": "x-2026-12-22"}],
    }


# ---------------------------------------------------------------------------
# AC-1 / AC-2: trigger, wait, inputs, XCom, fire-and-forget, conflicts
# ---------------------------------------------------------------------------


def test_trigger_task_waits_nonblocking_publishes_xcom_and_never_duplicates(client, node_mode):
    target = _publish(
        client,
        "child-wait-target",
        _definition([_node("wait", "timedelta", {"seconds": 3600})]),
    )
    parent = _publish(
        client,
        "parent-wait",
        _definition(
            [
                _node(
                    "fire",
                    "trigger_task",
                    {
                        "target_dag_id": str(target),
                        "wait_for_completion": True,
                        "poke_interval_seconds": 5,
                        "timeout_seconds": 120,
                    },
                    pass_output_to_downstream=True,
                )
            ]
        ),
    )

    parent_run = _trigger(client, parent)
    poll_once()

    body = client.get(f"/runs/{parent_run}").json()
    assert body["status"] == "running"
    fire = _attempt(body, "fire")
    assert fire["status"] == "rescheduled"
    assert fire["reschedule_summary"].startswith(f"waiting for task {target} run ")
    child_id = fire["sensor_state"]["child_run_id"]
    assert isinstance(child_id, int)

    child = client.get(f"/runs/{child_id}").json()
    assert child["dag_id"] == target
    assert child["parent_run_id"] == parent_run
    assert child["trigger_depth"] == 1
    assert child["triggered_by"] == f"task:{parent}:run:{parent_run}"
    assert child["status"] == "running"
    assert len(_runs_of(client, target)) == 1

    # The child is still waiting. Poking the parent again must reuse the
    # stored child run id instead of queuing a duplicate.
    _rewind(client, parent_run, "fire")
    wake_due_reschedules()
    evaluate_ready_control_nodes()
    body = client.get(f"/runs/{parent_run}").json()
    fire = _attempt(body, "fire")
    assert fire["status"] == "rescheduled"
    assert fire["sensor_state"]["child_run_id"] == child_id
    assert len(_runs_of(client, target)) == 1

    # Clear the child's long Wait out of the way by cancelling it; the parent
    # must then see the terminal child, fail, and never spawn a replacement.
    cancelled = client.post(f"/runs/{child_id}/cancel", json={})
    assert cancelled.status_code == 200, cancelled.text
    _rewind(client, parent_run, "fire")
    poll_once()
    body = client.get(f"/runs/{parent_run}").json()
    assert body["status"] == "failed"
    fire = _attempt(body, "fire")
    assert fire["status"] == "failed"
    assert fire["sensor_state"]["child_run_id"] == child_id
    assert fire["sensor_state"]["child_status"] == "cancelled"
    assert len(_runs_of(client, target)) == 1
    messages = " ".join(_messages(client, parent_run, fire["id"]))
    assert "ended cancelled" in messages

    audits = client.get("/audits?limit=100").json()["items"]
    trigger_rows = [
        row
        for row in audits
        if row["action"] == "trigger" and row["resource_id"] == str(child_id)
    ]
    assert len(trigger_rows) == 1
    assert trigger_rows[0]["actor"] == f"task:{parent}:run:{parent_run}"
    assert trigger_rows[0]["detail"]["parent_run_id"] == parent_run
    assert trigger_rows[0]["detail"]["trigger_depth"] == 1


def test_trigger_task_waits_for_child_success_and_publishes_xcom(client, node_mode):
    target = _simple_target(client, "child-success-target")
    parent = _publish(
        client,
        "parent-success",
        _definition(
            [
                _node(
                    "fire",
                    "trigger_task",
                    {
                        "target_dag_id": str(target),
                        "wait_for_completion": True,
                        "poke_interval_seconds": 5,
                        "timeout_seconds": 120,
                    },
                    pass_output_to_downstream=True,
                )
            ]
        ),
    )
    parent_run = _trigger(client, parent)
    poll_once()
    body = client.get(f"/runs/{parent_run}").json()
    fire = _attempt(body, "fire")
    assert fire["status"] == "rescheduled"
    child_id = fire["sensor_state"]["child_run_id"]
    assert client.get(f"/runs/{child_id}").json()["status"] == "success"

    _rewind(client, parent_run, "fire")
    poll_once()
    body = client.get(f"/runs/{parent_run}").json()
    assert body["status"] == "success"
    fire = _attempt(body, "fire")
    assert fire["status"] == "success"
    assert fire["sensor_state"] == {
        "child_run_id": child_id,
        "target_dag_id": target,
        "child_status": "success",
    }
    assert _xcom(client, parent_run) == {
        "child_run_id": str(child_id),
        "target_dag_id": str(target),
        "child_status": "success",
    }
    assert len(_runs_of(client, target)) == 1
    assert body["parent_run_id"] is None
    assert body["trigger_depth"] == 0


def test_trigger_task_renders_inputs_from_input_var_xcom_and_macro(client, node_mode):
    target = _publish(
        client,
        "templated-child",
        _definition(
            [
                _node(
                    "start",
                    "start",
                    {},
                    inputs=[
                        {"name": "label", "type": "string"},
                        {"name": "env", "type": "string"},
                        {"name": "token", "type": "string"},
                        {"name": "when", "type": "string"},
                    ],
                ),
                _node("work", "bash", {"command": "true"}),
            ],
            edges=[{"source": "start", "target": "work"}],
        ),
    )
    parent = _publish(
        client,
        "templated-parent",
        _definition(
            [
                _node(
                    "start",
                    "start",
                    {},
                    inputs=[{"name": "label", "type": "string", "required": True}],
                ),
                _node("up", "bash", {"command": 'echo \'XCOM {"token": "abc123"}\''}, pass_output_to_downstream=True),
                _node(
                    "fire",
                    "trigger_task",
                    {
                        "target_dag_id": str(target),
                        "inputs": (
                            '{"label": "{{ input.label }}", "env": "{{ var.env }}", '
                            '"token": "{{ xcom.up.token }}", "when": "{{ ds }}"}'
                        ),
                        "wait_for_completion": False,
                        "poke_interval_seconds": 5,
                    },
                ),
            ],
            edges=[
                {"source": "start", "target": "up"},
                {"source": "up", "target": "fire"},
            ],
            variables=[{"name": "env", "value": "prod"}],
        ),
    )
    parent_run = _trigger(client, parent, {"inputs": {"label": "blue"}})
    poll_once()
    body = client.get(f"/runs/{parent_run}").json()
    assert body["status"] == "success"
    fire = _attempt(body, "fire")
    assert fire["status"] == "success"
    child_id = fire["sensor_state"]["child_run_id"]
    child = client.get(f"/runs/{child_id}").json()
    values = _input_values(child)
    assert values["label"] == "blue"
    assert values["env"] == "prod"
    assert values["token"] == "abc123"
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", values["when"])


def test_trigger_task_inputs_dict_is_rendered_too(client, node_mode):
    target = _publish(
        client,
        "dict-child",
        _definition(
            [
                _node(
                    "start",
                    "start",
                    {},
                    inputs=[{"name": "label", "type": "string"}],
                ),
                _node("work", "bash", {"command": "true"}),
            ],
            edges=[{"source": "start", "target": "work"}],
        ),
    )
    parent = _publish(
        client,
        "dict-parent",
        _definition(
            [
                _node(
                    "fire",
                    "trigger_task",
                    {
                        "target_dag_id": str(target),
                        "inputs": {"label": "{{ var.env }}"},
                        "wait_for_completion": False,
                    },
                )
            ],
            variables=[{"name": "env", "value": "staging"}],
        ),
    )
    parent_run = _trigger(client, parent)
    poll_once()
    body = client.get(f"/runs/{parent_run}").json()
    fire = _attempt(body, "fire")
    assert fire["status"] == "success"
    child_id = fire["sensor_state"]["child_run_id"]
    assert _input_values(client.get(f"/runs/{child_id}").json())["label"] == "staging"


def test_trigger_task_fire_and_forget_completes_parent_immediately(client, node_mode):
    target = _simple_target(client, "fire-forget-child")
    parent = _publish(
        client,
        "fire-forget-parent",
        _definition(
            [
                _node(
                    "fire",
                    "trigger_task",
                    {
                        "target_dag_id": target,
                        "wait_for_completion": False,
                        "poke_interval_seconds": 5,
                    },
                    pass_output_to_downstream=True,
                )
            ]
        ),
    )
    parent_run = _trigger(client, parent)
    poll_once()
    body = client.get(f"/runs/{parent_run}").json()
    assert body["status"] == "success"
    fire = _attempt(body, "fire")
    assert fire["status"] == "success"
    assert fire["sensor_state"]["child_status"] == "queued"
    child_id = fire["sensor_state"]["child_run_id"]
    child = client.get(f"/runs/{child_id}").json()
    assert child["parent_run_id"] == parent_run
    assert child["trigger_depth"] == 1
    assert child["status"] == "success"
    values = _xcom(client, parent_run)
    assert values["child_run_id"] == str(child_id)
    assert values["target_dag_id"] == str(target)
    assert values["child_status"] == "queued"


def test_trigger_task_propagate_failure_toggle(client, node_mode):
    failing = _simple_target(client, "failing-child", command="exit 3")

    def parent_def(wait: bool, propagate: bool) -> dict:
        return _definition(
            [
                _node(
                    "fire",
                    "trigger_task",
                    {
                        "target_dag_id": failing,
                        "wait_for_completion": wait,
                        "propagate_failure": propagate,
                        "poke_interval_seconds": 5,
                    },
                )
            ]
        )

    strict = _publish(client, "strict-parent", parent_def(True, True))
    strict_run = _trigger(client, strict)
    poll_once()
    _rewind(client, strict_run, "fire")
    poll_once()
    body = client.get(f"/runs/{strict_run}").json()
    assert body["status"] == "failed"
    fire = _attempt(body, "fire")
    assert fire["status"] == "failed"
    assert "failed" in fire["error_summary"]

    lenient = _publish(client, "lenient-parent", parent_def(True, False))
    lenient_run = _trigger(client, lenient)
    poll_once()
    _rewind(client, lenient_run, "fire")
    poll_once()
    body = client.get(f"/runs/{lenient_run}").json()
    assert body["status"] == "success"
    fire = _attempt(body, "fire")
    assert fire["status"] == "success"
    assert fire["sensor_state"]["child_status"] == "failed"

    detached = _publish(client, "detached-parent", parent_def(False, True))
    detached_run = _trigger(client, detached)
    poll_once()
    body = client.get(f"/runs/{detached_run}").json()
    # Fire-and-forget never waits, so the child failure is not propagated.
    assert body["status"] == "success"


def test_trigger_task_on_conflict_fail_and_wait(client, node_mode):
    busy = _publish(
        client,
        "busy-target",
        _definition([_node("wait", "timedelta", {"seconds": 3600})]),
        concurrency=1,
    )
    holder_run = _trigger(client, busy)
    poll_once()
    assert client.get(f"/runs/{holder_run}").json()["status"] == "running"

    fail_parent = _publish(
        client,
        "conflict-fail-parent",
        _definition(
            [
                _node(
                    "fire",
                    "trigger_task",
                    {"target_dag_id": busy, "wait_for_completion": True},
                )
            ]
        ),
    )
    fail_run = _trigger(client, fail_parent)
    poll_once()
    body = client.get(f"/runs/{fail_run}").json()
    assert body["status"] == "failed"
    fire = _attempt(body, "fire")
    assert fire["status"] == "failed"
    assert "concurrency limit reached" in fire["error_summary"]
    assert len(_runs_of(client, busy)) == 1

    wait_parent = _publish(
        client,
        "conflict-wait-parent",
        _definition(
            [
                _node(
                    "fire",
                    "trigger_task",
                    {
                        "target_dag_id": busy,
                        "wait_for_completion": False,
                        "on_conflict": "wait",
                        "poke_interval_seconds": 5,
                        "timeout_seconds": 120,
                    },
                )
            ]
        ),
    )
    wait_run = _trigger(client, wait_parent)
    poll_once()
    body = client.get(f"/runs/{wait_run}").json()
    assert body["status"] == "running"
    fire = _attempt(body, "fire")
    assert fire["status"] == "rescheduled"
    assert "concurrency limit" in fire["reschedule_summary"]
    assert len(_runs_of(client, busy)) == 1
    audits = client.get("/audits?limit=100").json()["items"]
    rejected = [
        row
        for row in audits
        if row["action"] == "trigger_rejected" and row["resource_id"] == str(busy)
    ]
    # One rejection from the fail-mode parent above and one from this wait
    # parent's first conflict.
    assert len(rejected) == 2

    # Still occupied on the next poke: wait mode parks again without another
    # rejection audit row.
    _rewind(client, wait_run, "fire")
    wake_due_reschedules()
    evaluate_ready_control_nodes()
    body = client.get(f"/runs/{wait_run}").json()
    assert _attempt(body, "fire")["status"] == "rescheduled"
    audits = client.get("/audits?limit=100").json()["items"]
    rejected = [
        row
        for row in audits
        if row["action"] == "trigger_rejected" and row["resource_id"] == str(busy)
    ]
    assert len(rejected) == 2

    # Free the slot; the next poke triggers the real child run.
    cancelled = client.post(f"/runs/{holder_run}/cancel", json={})
    assert cancelled.status_code == 200, cancelled.text
    _rewind(client, wait_run, "fire")
    poll_once()
    body = client.get(f"/runs/{wait_run}").json()
    assert body["status"] == "success"
    fire = _attempt(body, "fire")
    assert fire["status"] == "success"
    child_id = fire["sensor_state"]["child_run_id"]
    runs = {row["id"]: row for row in _runs_of(client, busy)}
    assert len(runs) == 2
    assert runs[child_id]["parent_run_id"] == wait_run
    assert runs[child_id]["trigger_depth"] == 1


# ---------------------------------------------------------------------------
# AC-3: validation, authorization, depth, unpublished targets, previews
# ---------------------------------------------------------------------------


def test_trigger_task_rejects_self_and_missing_or_unpublished_target(client, node_mode):
    target = _simple_target(client, "valid-target")
    created = client.post("/dags", json={"name": "self-parent", "concurrency": 2})
    assert created.status_code == 201
    self_id = created.json()["id"]
    self_def = _definition(
        [_node("fire", "trigger_task", {"target_dag_id": self_id})]
    )
    draft = client.put(f"/dags/{self_id}/draft", json={"definition": self_def})
    assert draft.status_code == 422, draft.text
    assert "a task cannot trigger itself" in draft.json()["detail"]
    publish = client.post(
        f"/dags/{self_id}/versions", json={"definition": self_def}
    )
    assert publish.status_code == 422, publish.text
    assert "a task cannot trigger itself" in publish.json()["detail"]

    missing_def = _definition(
        [_node("fire", "trigger_task", {"target_dag_id": 999999})]
    )
    parent = _publish(client, "missing-target-parent", _definition([_node("x", "bash", {"command": "true"})]))
    draft = client.put(f"/dags/{parent}/draft", json={"definition": missing_def})
    assert draft.status_code == 422
    assert "target task 999999 not found" in draft.json()["detail"]
    publish = client.post(
        f"/dags/{parent}/versions", json={"definition": missing_def}
    )
    assert publish.status_code == 422
    assert "target task 999999 not found" in publish.json()["detail"]

    # Missing config fields are refused on publish and on draft once present.
    empty_def = _definition([_node("fire", "trigger_task", {"wait_for_completion": 1})])
    draft = client.put(f"/dags/{parent}/draft", json={"definition": empty_def})
    assert draft.status_code == 200, draft.text
    publish = client.post(
        f"/dags/{parent}/versions", json={"definition": empty_def}
    )
    assert publish.status_code == 422
    assert "target_dag_id is required" in publish.json()["detail"]

    bad_poke = _definition(
        [_node("fire", "trigger_task", {"target_dag_id": target, "poke_interval_seconds": 4})]
    )
    draft = client.put(f"/dags/{parent}/draft", json={"definition": bad_poke})
    assert draft.status_code == 422
    assert "poke_interval_seconds" in draft.json()["detail"]

    # A target without any published version is accepted at publish time, but
    # the runtime refuses to trigger it cleanly.
    unpublished = client.post("/dags", json={"name": "unpublished-target"})
    assert unpublished.status_code == 201
    unpublished_id = unpublished.json()["id"]
    unpublished_parent = _publish(
        client,
        "unpublished-parent",
        _definition(
            [
                _node(
                    "fire",
                    "trigger_task",
                    {"target_dag_id": unpublished_id, "wait_for_completion": False},
                )
            ]
        ),
    )
    run_id = _trigger(client, unpublished_parent)
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    fire = _attempt(body, "fire")
    assert fire["status"] == "failed"
    assert "no active published version" in fire["error_summary"]
    assert _runs_of(client, unpublished_id) == []


def test_trigger_task_depth_cap_and_chain_depths(client, node_mode):
    leaf = _simple_target(client, "depth-leaf")
    mid_parent = _publish(
        client,
        "depth-mid",
        _definition(
            [
                _node(
                    "fire",
                    "trigger_task",
                    {"target_dag_id": leaf, "wait_for_completion": False},
                )
            ]
        ),
    )
    top = _publish(
        client,
        "depth-top",
        _definition(
            [
                _node(
                    "fire",
                    "trigger_task",
                    {"target_dag_id": mid_parent, "wait_for_completion": False},
                )
            ]
        ),
    )
    top_run = _trigger(client, top)
    poll_once()
    assert client.get(f"/runs/{top_run}").json()["status"] == "success"
    mid_runs = _runs_of(client, mid_parent)
    leaf_runs = _runs_of(client, leaf)
    assert len(mid_runs) == 1 and len(leaf_runs) == 1
    assert mid_runs[0]["trigger_depth"] == 1
    assert mid_runs[0]["parent_run_id"] == top_run
    assert mid_runs[0]["triggered_by"] == f"task:{top}:run:{top_run}"
    assert leaf_runs[0]["trigger_depth"] == 2
    assert leaf_runs[0]["parent_run_id"] == mid_runs[0]["id"]
    assert leaf_runs[0]["triggered_by"] == f"task:{mid_parent}:run:{mid_runs[0]['id']}"

    # A run already at MAX_TRIGGER_DEPTH may not trigger one more hop.
    cap_target = _simple_target(client, "depth-cap-target")
    cap_parent = _publish(
        client,
        "depth-cap-parent",
        _definition(
            [
                _node(
                    "fire",
                    "trigger_task",
                    {"target_dag_id": cap_target, "wait_for_completion": False},
                )
            ]
        ),
    )
    cap_run = _trigger(client, cap_parent)
    with get_session_factory()() as session:
        session.execute(
            update(Run).where(Run.id == cap_run).values(trigger_depth=MAX_TRIGGER_DEPTH)
        )
        session.commit()
    poll_once()
    body = client.get(f"/runs/{cap_run}").json()
    assert body["status"] == "failed"
    fire = _attempt(body, "fire")
    assert fire["status"] == "failed"
    assert "trigger_depth_exceeded" in fire["error_summary"]
    assert _runs_of(client, cap_target) == []


def test_trigger_task_rbac_edit_runtime_and_revocation(client, node_mode):
    target = _simple_target(client, "secret-target-name")
    create_local_user(client, "trigger-editor")
    folder = create_folder(client, "Trigger folder")
    grant_folder_acl(client, folder, "trigger-editor", "Editor")
    headers = login(client, "trigger-editor")
    created = client.post(
        "/dags",
        headers=headers,
        json={"name": "rbac-parent", "folder_id": folder, "concurrency": 2},
    )
    assert created.status_code == 201, created.text
    parent = int(created.json()["id"])
    definition = _definition(
        [
            _node(
                "fire",
                "trigger_task",
                {
                    "target_dag_id": target,
                    "wait_for_completion": False,
                    "poke_interval_seconds": 5,
                },
            )
        ]
    )
    draft = client.put(
        f"/dags/{parent}/draft", headers=headers, json={"definition": definition}
    )
    assert draft.status_code == 422, draft.text
    assert "task.trigger or task.view on target task" in draft.json()["detail"]
    assert "secret-target-name" not in draft.text
    publish = client.post(
        f"/dags/{parent}/versions", headers=headers, json={"definition": definition}
    )
    assert publish.status_code == 422, publish.text
    assert "task.trigger or task.view on target task" in publish.json()["detail"]
    assert "secret-target-name" not in publish.text

    # Export/import clears inaccessible or missing trigger_task targets without
    # returning 422, binding to hidden tasks, or leaking names from the DB.
    source = _publish(
        client,
        "import-source",
        _definition([_node("fire", "trigger_task", {"target_dag_id": target})]),
    )
    exported = client.get(f"/dags/{source}/export").json()
    assert exported["task_refs"] == {str(target): {"name": "secret-target-name"}}
    legacy_exported = {k: v for k, v in exported.items() if k != "task_refs"}
    for dry_run in (True, False):
        cleared = client.post(
            "/dags/import",
            headers=headers,
            json={
                "document": legacy_exported,
                "name": f"Import cleared {dry_run}",
                "folder_id": folder,
                "dry_run": dry_run,
            },
        )
        assert cleared.status_code == (200 if dry_run else 201), cleared.text
        cleared_body = cleared.json()
        assert cleared_body["definition"]["nodes"][0]["config"]["target_dag_id"] is None
        assert cleared_body["warnings"]["missing_tasks"] == [
            {"node_id": "fire", "field": "target_dag_id", "name": str(target)}
        ]
        assert "secret-target-name" not in cleared.text
    allowed_import = client.post(
        "/dags/import",
        json={"document": exported, "name": "Import allowed", "dry_run": True},
    )
    assert allowed_import.status_code == 200, allowed_import.text
    assert allowed_import.json()["definition"]["nodes"][0]["config"]["target_dag_id"] == target
    missing = json.loads(json.dumps(exported))
    missing["definition"]["nodes"][0]["config"]["target_dag_id"] = 999999
    for dry_run in (True, False):
        warned = client.post(
            "/dags/import",
            json={"document": missing, "name": f"Import missing {dry_run}", "dry_run": dry_run},
        )
        assert warned.status_code == (200 if dry_run else 201), warned.text
        warned_body = warned.json()
        assert warned_body["definition"]["nodes"][0]["config"]["target_dag_id"] is None
        assert warned_body["warnings"]["missing_tasks"] == [
            {"node_id": "fire", "field": "target_dag_id", "name": "999999"}
        ]

    # Clone checks the trigger_task target with the cloning actor's ACL too.
    source_dag_reader = client.post(
        "/roles",
        json={
            "name": "Trigger Source Dag Reader",
            "permissions": ["task.view", "task.view_dag", "task.download_artifacts"],
        },
    )
    assert source_dag_reader.status_code == 201, source_dag_reader.text
    grant_task_acl(client, source, "trigger-editor", "Viewer")
    grant_task_acl(client, source, "trigger-editor", "Trigger Source Dag Reader")
    cloned = client.post(
        f"/dags/{source}/clone",
        headers=headers,
        json={"name": "Clone denied", "folder_id": folder, "source": "active"},
    )
    assert cloned.status_code == 422, cloned.text
    assert "task.trigger or task.view on target task" in cloned.json()["detail"]
    assert "secret-target-name" not in cloned.text

    # Viewer on the target may edit/publish (task.view), but cannot trigger it.
    grant_task_acl(client, target, "trigger-editor", "Viewer")
    assert client.put(
        f"/dags/{parent}/draft", headers=headers, json={"definition": definition}
    ).status_code == 200
    published = client.post(
        f"/dags/{parent}/versions", headers=headers, json={"definition": definition}
    )
    assert published.status_code == 201, published.text
    run_id = _trigger(client, parent, headers=headers)
    poll_once()
    body = client.get(f"/runs/{run_id}", headers=headers).json()
    assert body["status"] == "failed"
    fire = _attempt(body, "fire")
    assert fire["status"] == "failed"
    assert "not triggerable by this run's actor" in fire["error_summary"]
    assert _runs_of(client, target) == []

    # Runner adds task.trigger, so the same manual trigger succeeds.
    grant_task_acl(client, target, "trigger-editor", "Runner")
    run_id = _trigger(client, parent, headers=headers)
    poll_once()
    body = client.get(f"/runs/{run_id}", headers=headers).json()
    assert body["status"] == "success"
    fire = _attempt(body, "fire")
    assert fire["status"] == "success"
    assert len(_runs_of(client, target)) == 1

    # Revoking the target ACL after admission makes the worker refuse.
    run_id = _trigger(client, parent, headers=headers)
    client.put(f"/dags/{target}/acls", json={"entries": []})
    poll_once()
    body = client.get(f"/runs/{run_id}", headers=headers).json()
    assert body["status"] == "failed"
    fire = _attempt(body, "fire")
    assert fire["status"] == "failed"
    assert "not triggerable by this run's actor" in fire["error_summary"]
    assert len(_runs_of(client, target)) == 1


def test_trigger_task_scheduled_root_keeps_publish_authorization(client, node_mode):
    from uuid import uuid4

    from app.database import immediate_transaction
    from app.services.trigger import trigger_locked_run

    target = _simple_target(client, "scheduled-child-target")
    parent = _publish(
        client,
        "scheduled-parent",
        _definition(
            [
                _node(
                    "fire",
                    "trigger_task",
                    {"target_dag_id": target, "wait_for_completion": False},
                )
            ]
        ),
    )
    with immediate_transaction() as tx:
        payload = trigger_locked_run(
            tx.session,
            parent,
            "scheduler",
            scheduled=True,
            schedule_fire_key=f"test-{uuid4().hex}",
            scheduled_for=utcnow(),
        )
        tx.commit()
    run_id = int(payload["id"])
    poll_once()
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    fire = _attempt(body, "fire")
    assert fire["status"] == "success"
    child_id = fire["sensor_state"]["child_run_id"]
    child = client.get(f"/runs/{child_id}").json()
    assert child["parent_run_id"] == run_id
    assert child["trigger_depth"] == 1
    assert child["triggered_by"] == f"task:{parent}:run:{run_id}"
    assert child["status"] == "success"


def test_trigger_task_previews_do_not_spawn_formal_child_runs(client, node_mode):
    target = _simple_target(client, "Preview Target")
    definition = _definition(
        [
            _node(
                "fire",
                "trigger_task",
                {
                    "target_dag_id": target,
                    "wait_for_completion": True,
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 60,
                },
            )
        ]
    )
    parent = _publish(client, "preview-parent", definition)
    expected = f"debug/dry-run preview: would trigger task Preview Target ({target})"

    def preview_log(run_id: int) -> str:
        run = client.get(f"/runs/{run_id}").json()
        attempt = _attempt(run, "fire")
        return " ".join(_messages(client, run_id, attempt["id"]))

    dry = client.post(f"/dags/{parent}/dry-run", json={"definition": definition})
    assert dry.status_code == 201, dry.text
    dry_body = dry.json()
    assert dry_body["status"] == "success"
    assert dry_body["dry_run"] is True
    assert expected in preview_log(int(dry_body["id"]))
    assert _runs_of(client, target) == []

    debug = client.post(f"/dags/{parent}/debug", json={"definition": definition})
    assert debug.status_code == 201, debug.text
    debug_body = debug.json()
    assert debug_body["status"] == "success"
    assert expected in preview_log(int(debug_body["id"]))
    assert _runs_of(client, target) == []

    try_run = client.post(
        f"/dags/{parent}/try-run",
        json={"node_id": "fire", "definition": definition},
    )
    assert try_run.status_code == 201, try_run.text
    try_id = int(try_run.json()["id"])
    poll_once()
    try_body = client.get(f"/runs/{try_id}").json()
    assert try_body["status"] == "success"
    assert expected in preview_log(try_id)
    assert _runs_of(client, target) == []

    # Previews fail cleanly for an unpublished target and an invalid input map.
    unpublished = client.post("/dags", json={"name": "preview-unpublished"})
    assert unpublished.status_code == 201
    unpublished_id = int(unpublished.json()["id"])
    bad_target = _definition(
        [_node("fire", "trigger_task", {"target_dag_id": unpublished_id})]
    )
    dry_bad = client.post(f"/dags/{parent}/dry-run", json={"definition": bad_target})
    assert dry_bad.status_code == 201, dry_bad.text
    assert dry_bad.json()["status"] == "failed"
    assert "no active published version" in preview_log(int(dry_bad.json()["id"]))
    assert _runs_of(client, unpublished_id) == []

    schema_target = _publish(
        client,
        "preview-schema-target",
        _definition(
            [
                _node(
                    "start",
                    "start",
                    {},
                    inputs=[{"name": "region", "type": "string", "required": True}],
                ),
                _node("work", "bash", {"command": "true"}),
            ],
            edges=[{"source": "start", "target": "work"}],
        ),
    )
    bad_inputs = _definition(
        [
            _node(
                "fire",
                "trigger_task",
                {"target_dag_id": schema_target, "inputs": {"other": "x"}},
            )
        ]
    )
    debug_bad = client.post(f"/dags/{parent}/debug", json={"definition": bad_inputs})
    assert debug_bad.status_code == 201, debug_bad.text
    assert debug_bad.json()["status"] == "failed"
    assert "target inputs rejected" in preview_log(int(debug_bad.json()["id"]))
    assert _runs_of(client, schema_target) == []


def test_child_run_connection_scope_inherits_root_actor_teams(client, node_mode):
    from app.models.dag import Dag
    from app.models.dag_version import DagVersion
    from app.models.run import Run, RunStatus
    from app.services.connection_scope import run_connection_team_ids

    dag_id = _simple_target(client, "team-scope-child")
    versions = client.get(f"/dags/{dag_id}/versions").json()
    version_id = int(versions[0]["id"])
    create_local_user(client, "team-runner")
    team = create_team(client, "Trigger Team")
    add_team_member(client, team, "team-runner")
    created_source = client.post(
        "/data-sources",
        json={
            "name": "team-scoped-db",
            "jdbc_url": "jdbc:postgresql://127.0.0.1:5432/team",
            "username": "db",
            "password": "secret",
            "team_id": team,
        },
    )
    assert created_source.status_code == 201, created_source.text

    with get_session_factory()() as session:
        root = Run(
            dag_id=dag_id,
            dag_version_id=version_id,
            status=RunStatus.RUNNING,
            triggered_by="team-runner",
            scheduled=False,
        )
        session.add(root)
        session.flush()
        child = Run(
            dag_id=dag_id,
            dag_version_id=version_id,
            status=RunStatus.QUEUED,
            triggered_by=f"task:{dag_id}:run:{root.id}",
            parent_run_id=root.id,
            trigger_depth=1,
        )
        session.add(child)
        session.commit()
        root_allowed = run_connection_team_ids(
            session, triggered_by="team-runner", scheduled=False
        )
        child_allowed = run_connection_team_ids(
            session, triggered_by=child.triggered_by, scheduled=False, run=child
        )
        synthetic_only = run_connection_team_ids(
            session, triggered_by=child.triggered_by, scheduled=False
        )
    assert team in (root_allowed or set())
    assert child_allowed == root_allowed
    # Without the run lineage, the synthetic marker is just an unknown user
    # with no team scope and is restricted to Global connections.
    assert synthetic_only == frozenset()
