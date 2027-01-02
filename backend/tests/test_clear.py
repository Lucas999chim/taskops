"""Clear execution: same run id, read-only history, downstream cascade."""

from __future__ import annotations

import pytest
from sqlalchemy import delete, select, text
from sqlalchemy.exc import DatabaseError, IntegrityError

from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptReadOnlyError
from app.models.attempt_xcom import AttemptXcom
from app.models.audit import Audit, AuditAppendOnlyError
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import CLEAR_CONFIRM_TEXT, RunStatus
from app.services.cascade import TraversalError, plan_clear_nodes
from app.services.job_claim import claim_next_job
from app.services.logs import attempt_log_file
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

CHAIN = {
    "nodes": [
        {"id": "extract", "display_name": "extract", "operator": "empty"},
        {"id": "transform", "display_name": "transform", "operator": "empty"},
        {"id": "load", "display_name": "load", "operator": "empty"},
    ],
    "edges": [
        {"source": "extract", "target": "transform"},
        {"source": "transform", "target": "load"},
    ],
}

DIAMOND = {
    "nodes": [
        {"id": "a", "display_name": "a"},
        {"id": "b", "display_name": "b"},
        {"id": "c", "display_name": "c"},
        {"id": "d", "display_name": "d"},
    ],
    "edges": [
        {"source": "a", "target": "b"},
        {"source": "a", "target": "c"},
        {"source": "b", "target": "d"},
        {"source": "c", "target": "d"},
    ],
}


def _dag(client, name: str, definition: dict | None = None, *, concurrency: int = 1) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": concurrency})
    assert created.status_code == 201, created.text
    assert created.json()["pass_output_to_downstream"] is False
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": CHAIN if definition is None else definition},
    )
    assert version.status_code == 201, version.text
    return dag_id


def _finish(client, dag_id: int, status: str = "success") -> dict:
    triggered = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert triggered.status_code == 201, triggered.text
    body = triggered.json()
    assert claim_next_job() == body["id"]
    if status == "cancelled":
        done = client.post(f"/runs/{body['id']}/cancel")
    else:
        done = client.post(f"/runs/{body['id']}/complete", json={"status": status})
    assert done.status_code == 200, done.text
    return done.json()


def _clear(client, run_id: int, **overrides):
    body = {"confirm_text": CLEAR_CONFIRM_TEXT, "actor": "ada"}
    body.update(overrides)
    return client.post(f"/runs/{run_id}/clear", json=body)


def test_plan_orders_downstream_and_honors_the_switch():
    assert plan_clear_nodes(CHAIN, cascade=True, node_id=None) == [
        "extract",
        "transform",
        "load",
    ]
    assert plan_clear_nodes(CHAIN, cascade=False, node_id=None) == ["extract"]
    assert plan_clear_nodes(CHAIN, cascade=True, node_id="transform") == ["transform", "load"]
    assert plan_clear_nodes(CHAIN, cascade=False, node_id="load") == ["load"]
    assert plan_clear_nodes(DIAMOND, cascade=True, node_id=None) == ["a", "b", "c", "d"]
    assert plan_clear_nodes({"nodes": [], "edges": []}, cascade=True, node_id=None) == []


def test_plan_rejects_cycles_missing_nodes_and_bad_shapes():
    cycle = {
        "nodes": [{"id": "a", "display_name": "a"}, {"id": "b", "display_name": "b"}],
        "edges": [
            {"source": "a", "target": "b"},
            {"source": "b", "target": "a"},
        ],
    }
    with pytest.raises(TraversalError) as cycle_error:
        plan_clear_nodes(cycle, cascade=True, node_id=None)
    assert cycle_error.value.cause == "no_start_node"
    with pytest.raises(TraversalError) as walked:
        plan_clear_nodes(cycle, cascade=True, node_id="a")
    assert walked.value.cause == "downstream_cycle"
    assert plan_clear_nodes(cycle, cascade=False, node_id="a") == ["a"]

    side_cycle = {
        "nodes": [{"id": "a", "display_name": "a"}, {"id": "b", "display_name": "b"}, {"id": "c", "display_name": "c"}],
        "edges": [
            {"source": "a", "target": "b"},
            {"source": "c", "target": "c"},
        ],
    }
    assert plan_clear_nodes(side_cycle, cascade=True, node_id=None) == ["a", "b"]

    with pytest.raises(TraversalError) as missing:
        plan_clear_nodes(CHAIN, cascade=True, node_id="missing")
    assert missing.value.cause == "node_not_in_graph"
    with pytest.raises(TraversalError) as dangling:
        plan_clear_nodes(
            {"nodes": [{"id": "a", "display_name": "a"}], "edges": [{"source": "a", "target": "gone"}]},
            cascade=False,
            node_id=None,
        )
    assert dangling.value.cause == "edge_endpoint_missing"
    with pytest.raises(TraversalError):
        plan_clear_nodes({"nodes": [{"id": "a", "display_name": "a"}, {"id": "a", "display_name": "a"}], "edges": []}, cascade=True, node_id=None)
    with pytest.raises(TraversalError):
        plan_clear_nodes(["not-a-graph"], cascade=True, node_id=None)


def test_clear_refuses_queued_and_running_and_writes_audit(client):
    dag_id = _dag(client, "blocked")
    triggered = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    run_id = triggered.json()["id"]
    queued = _clear(client, run_id)
    assert queued.status_code == 409, queued.text
    assert queued.json()["detail"]["reason"] == "clear_refused_while_queued_or_running"
    assert client.get(f"/runs/{run_id}").json()["attempts"][0]["read_only"] is False

    assert claim_next_job() == run_id
    running = _clear(client, run_id)
    assert running.status_code == 409
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running"
    assert len(body["attempts"]) == 1
    assert body["attempts"][0]["status"] == "running"
    assert body["attempts"][0]["read_only"] is False

    audits = client.get("/audits").json()["items"]
    rejected = [row for row in audits if row["action"] == "clear_rejected"]
    assert len(rejected) == 2
    assert [row["detail"]["status"] for row in rejected] == ["running", "queued"]
    assert not any(row["action"] == "clear" for row in audits)


def test_confirm_text_must_match_exactly(client):
    dag_id = _dag(client, "confirm")
    run_id = _finish(client, dag_id)["id"]
    mismatch = _clear(client, run_id, confirm_text="I understand there is no automatic rollback, and I confirm. ")
    assert mismatch.status_code == 400
    assert mismatch.json()["detail"]["reason"] == "confirm_text_mismatch"
    changed_punctuation = _clear(
        client, run_id, confirm_text="I understand there is no automatic rollback and I confirm."
    )
    assert changed_punctuation.status_code == 400
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    assert len(body["attempts"]) == 1
    assert body["attempts"][0]["read_only"] is False
    reasons = [
        row["detail"]["reason"]
        for row in client.get("/audits").json()["items"]
        if row["action"] == "clear_rejected"
    ]
    assert reasons == ["confirm_text_mismatch", "confirm_text_mismatch"]


def test_clear_reopens_same_run_and_cascades_downstream(client):
    dag_id = _dag(client, "cascade")
    finished = _finish(client, dag_id)
    run_id = finished["id"]
    original_attempt = finished["attempts"][0]["id"]

    cleared = _clear(client, run_id)
    assert cleared.status_code == 200, cleared.text
    body = cleared.json()
    assert body["id"] == run_id
    assert body["status"] == "queued"
    assert body["started_at"] is None
    assert body["finished_at"] is None
    assert body["triggered_by"] == "local-admin"

    old = body["attempts"][0]
    assert old["id"] == original_attempt
    assert old["status"] == "success"
    assert old["read_only"] is True
    assert old["node_id"] is None

    fresh = body["attempts"][1:]
    assert [row["node_id"] for row in fresh] == ["extract", "transform", "load"]
    assert [row["status"] for row in fresh] == ["queued", "queued", "queued"]
    assert [row["read_only"] for row in fresh] == [False, False, False]
    assert [row["attempt_number"] for row in fresh] == [1, 1, 1]
    for row in fresh:
        assert row["log_path"] == f"logs/{dag_id}/{run_id}/{row['id']}.log"

    audits = [row for row in client.get("/audits").json()["items"] if row["action"] == "clear"]
    assert len(audits) == 1
    assert audits[0]["actor"] == "local-admin"
    assert audits[0]["resource_type"] == "run"
    assert audits[0]["resource_id"] == str(run_id)
    assert audits[0]["detail"]["cascade"] is True
    assert audits[0]["detail"]["node_ids"] == ["extract", "transform", "load"]
    assert audits[0]["detail"]["previous_status"] == "success"
    assert audits[0]["detail"]["read_only_attempt_ids"] == [original_attempt]

    with get_session_factory()() as session:
        dag = session.get(Dag, dag_id)
        assert dag is not None
        assert dag.pass_output_to_downstream is False


def test_omitted_cascade_defaults_on_and_switch_can_disable(client):
    dag_id = _dag(client, "default-on")
    run_id = _finish(client, dag_id)["id"]
    defaulted = client.post(
        f"/runs/{run_id}/clear",
        json={"confirm_text": CLEAR_CONFIRM_TEXT},
    )
    assert defaulted.status_code == 200, defaulted.text
    assert [row["node_id"] for row in defaulted.json()["attempts"] if not row["read_only"]] == [
        "extract",
        "transform",
        "load",
    ]
    # The reopened run is queued again. Release it before the next claim.
    assert client.post(f"/runs/{run_id}/cancel").status_code == 200

    other = _dag(client, "switch-off")
    run_id = _finish(client, other)["id"]
    narrowed = _clear(client, run_id, cascade=False)
    assert narrowed.status_code == 200, narrowed.text
    writable = [row for row in narrowed.json()["attempts"] if not row["read_only"]]
    assert [row["node_id"] for row in writable] == ["extract"]
    assert narrowed.json()["attempts"][0]["read_only"] is True


def test_node_id_limits_the_downstream_walk(client):
    dag_id = _dag(client, "from-middle")
    run_id = _finish(client, dag_id)["id"]
    cleared = _clear(client, run_id, node_id="transform")
    assert cleared.status_code == 200, cleared.text
    writable = [row["node_id"] for row in cleared.json()["attempts"] if not row["read_only"]]
    assert writable == ["transform", "load"]


def test_cycle_rejects_the_whole_clear_and_audits(client):
    definition = {
        "nodes": [{"id": "a", "display_name": "a"}, {"id": "b", "display_name": "b"}],
        "edges": [
            {"source": "a", "target": "b"},
            {"source": "b", "target": "a"},
        ],
    }
    created = client.post("/dags", json={"name": "cycle", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    # Publishing rejects a cycle now (422), so seed a legacy snapshot directly
    # to keep exercising Clear's defensive traversal.
    with get_session_factory()() as session:
        session.add(
            DagVersion(
                dag_id=dag_id,
                version=1,
                definition=definition,
                published=True,
            )
        )
        session.commit()
    finished = _finish(client, dag_id)
    run_id = finished["id"]
    attempt_id = finished["attempts"][0]["id"]

    rejected = _clear(client, run_id, cascade=True)
    assert rejected.status_code == 400, rejected.text
    assert rejected.json()["detail"]["reason"] == "downstream_traversal_failed"
    assert rejected.json()["detail"]["cause"] == "no_start_node"

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    assert body["finished_at"] is not None
    assert len(body["attempts"]) == 1
    assert body["attempts"][0]["id"] == attempt_id
    assert body["attempts"][0]["status"] == "success"
    assert body["attempts"][0]["read_only"] is False

    audits = [row for row in client.get("/audits").json()["items"] if row["action"] == "clear_rejected"]
    assert len(audits) == 1
    assert audits[0]["detail"]["reason"] == "downstream_traversal_failed"
    assert audits[0]["detail"]["cause"] == "no_start_node"
    assert not any(row["action"] == "clear" for row in client.get("/audits").json()["items"])


def test_dangling_edge_rejects_without_changing_attempts(client):
    definition = {"nodes": [{"id": "a", "display_name": "a", "operator": "empty"}], "edges": [{"source": "a", "target": "missing"}]}
    dag_id = _dag(client, "dangling", definition)
    run_id = _finish(client, dag_id)["id"]
    rejected = _clear(client, run_id, cascade=False)
    assert rejected.status_code == 400
    assert rejected.json()["detail"]["cause"] == "edge_endpoint_missing"
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    assert len(body["attempts"]) == 1
    assert body["attempts"][0]["read_only"] is False


def test_empty_graph_cannot_be_published_or_triggered(client):
    created = client.post("/dags", json={"name": "empty"})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    refused = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": {"nodes": [], "edges": []}},
    )
    assert refused.status_code == 400
    assert refused.json()["detail"] == "empty graph cannot be published"
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 400
    assert triggered.json()["detail"] == "This task is unpublished. You can only edit, debug, and dry-run it."


@pytest.mark.parametrize("status", ["failed", "cancelled"])
def test_terminal_statuses_other_than_success_can_clear(client, status: str):
    dag_id = _dag(client, f"terminal-{status}")
    run_id = _finish(client, dag_id, status)["id"]
    cleared = _clear(client, run_id, cascade=False)
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["status"] == "queued"
    assert cleared.json()["attempts"][0]["status"] == status
    assert cleared.json()["attempts"][0]["read_only"] is True


def test_claim_after_clear_leaves_history_read_only(client):
    dag_id = _dag(client, "reclaim")
    run_id = _finish(client, dag_id)["id"]
    original = _clear(client, run_id, cascade=False).json()["attempts"][0]["id"]
    assert claim_next_job() == run_id
    running = client.get(f"/runs/{run_id}").json()
    assert running["status"] == "running"
    history = running["attempts"][0]
    assert history["id"] == original
    assert history["status"] == "success"
    assert history["read_only"] is True
    assert running["attempts"][1]["status"] == "running"
    assert running["attempts"][1]["node_id"] == "extract"

    done = client.post(f"/runs/{run_id}/complete", json={"status": "failed"})
    assert done.status_code == 200, done.text
    finished = done.json()
    assert finished["attempts"][0]["status"] == "success"
    assert finished["attempts"][0]["read_only"] is True
    assert finished["attempts"][1]["status"] == "failed"

    again = _clear(client, run_id, cascade=False)
    assert again.status_code == 200, again.text
    extract = [row for row in again.json()["attempts"] if row["node_id"] == "extract"]
    assert [row["attempt_number"] for row in extract] == [1, 2]
    assert extract[0]["read_only"] is True
    assert extract[0]["status"] == "failed"
    assert extract[1]["read_only"] is False
    assert extract[1]["status"] == "queued"
    assert extract[1]["attempt_number"] == 2


def test_read_only_attempt_rejects_orm_and_sql_updates(client):
    dag_id = _dag(client, "frozen")
    run_id = _finish(client, dag_id)["id"]
    original = _clear(client, run_id, cascade=False).json()["attempts"][0]["id"]

    with get_session_factory()() as session:
        attempt = session.get(Attempt, original)
        assert attempt is not None
        assert attempt.read_only is True
        attempt.status = RunStatus.QUEUED
        with pytest.raises(AttemptReadOnlyError):
            session.flush()
        session.rollback()

    with get_session_factory()() as session:
        with pytest.raises((IntegrityError, DatabaseError)):
            session.execute(
                text("UPDATE attempts SET status = 'queued' WHERE id = :id"),
                {"id": original},
            )
            session.commit()

    with get_session_factory()() as session:
        attempt = session.get(Attempt, original)
        assert attempt is not None
        assert attempt.status is RunStatus.SUCCESS
        assert attempt.read_only is True


def test_concurrency_blocks_reopen_when_another_run_is_active(client):
    dag_id = _dag(client, "exclusive", concurrency=1)
    first = _finish(client, dag_id)["id"]
    second = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "grace"})
    assert second.status_code == 201, second.text
    rejected = _clear(client, first)
    assert rejected.status_code == 409, rejected.text
    assert rejected.json()["detail"]["reason"] == "concurrency"
    body = client.get(f"/runs/{first}").json()
    assert body["status"] == "success"
    assert len(body["attempts"]) == 1
    assert body["attempts"][0]["read_only"] is False
    audits = [row for row in client.get("/audits").json()["items"] if row["action"] == "clear_rejected"]
    assert audits[0]["detail"]["reason"] == "concurrency"


def test_missing_run_does_not_audit(client):
    missing = _clear(client, 999)
    assert missing.status_code == 404
    assert client.get("/audits").json()["items"] == []


def test_clear_audit_stays_append_only(client):
    dag_id = _dag(client, "audit-clear")
    run_id = _finish(client, dag_id)["id"]
    assert _clear(client, run_id, cascade=False).status_code == 200
    with get_session_factory()() as session:
        row = session.scalars(select(Audit).where(Audit.action == "clear")).one()
        row.actor = "mutated"
        with pytest.raises(AuditAppendOnlyError):
            session.flush()
        session.rollback()

_XCOM_CHAIN = {
    "nodes": [
        {
            "id": "a",
            "display_name": "a",
            "operator": "bash",
            "pass_output_to_downstream": True,
            "config": {"command": "printf '%s\\n' 'XCOM {\"token\":\"alpha\"}'"},
        },
        {
            "id": "b",
            "display_name": "b",
            "operator": "bash",
            "config": {"command": "printf '%s' '{{ xcom.a.token }}'"},
        },
    ],
    "edges": [{"source": "a", "target": "b"}],
}


def _run_now(client, dag_id: int) -> dict:
    triggered = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    assert poll_once() == run_id
    return client.get(f"/runs/{run_id}").json()


def _node(body: dict, node_id: str) -> list[dict]:
    return [row for row in body["attempts"] if row["node_id"] == node_id]


def _log(dag_id: int, run_id: int, attempt_id: int) -> str:
    return attempt_log_file(dag_id, run_id, attempt_id).read_text(
        encoding="utf-8", errors="replace"
    )


def test_clear_downstream_only_reads_persisted_upstream_xcom(client):
    dag_id = _dag(client, "xcom-downstream", _XCOM_CHAIN)
    finished = _run_now(client, dag_id)
    assert finished["status"] == "success"
    a_rows = _node(finished, "a")
    b_rows = _node(finished, "b")
    assert len(a_rows) == 1 and len(b_rows) == 1
    a_log_before = _log(dag_id, finished["id"], a_rows[0]["id"])
    assert "xcom pushed token" in a_log_before
    assert "alpha" in _log(dag_id, finished["id"], b_rows[0]["id"])

    cleared = _clear(client, finished["id"], node_id="a", node_ids=["b"])
    assert cleared.status_code == 200, cleared.text
    assert [row["node_id"] for row in cleared.json()["attempts"] if not row["read_only"]] == ["b"]

    assert poll_once() == finished["id"]
    done = client.get(f"/runs/{finished['id']}").json()
    assert done["status"] == "success"
    assert len(_node(done, "a")) == 1
    assert _log(dag_id, done["id"], a_rows[0]["id"]) == a_log_before
    new_b = _node(done, "b")[-1]
    assert new_b["attempt_number"] == 2
    assert "alpha" in _log(dag_id, done["id"], new_b["id"])


def _changing_xcom_command() -> str:
    return (
        'if [ -f "$COUNTER" ]; then '
        "printf '%s\\n' 'XCOM {\"token\":\"beta\"}'; "
        "else "
        "printf '%s\\n' 'XCOM {\"token\":\"alpha\",\"old\":\"stale\"}'; "
        'touch "$COUNTER"; fi'
    )


def test_clear_upstream_replaces_old_xcom_keys(client, tmp_path):
    counter = tmp_path / "a-xcom-count"
    definition = {
        "nodes": [
            {
                "id": "a",
                "display_name": "a",
                "operator": "bash",
                "pass_output_to_downstream": True,
                "config": {
                    "command": _changing_xcom_command(),
                    "env": {"COUNTER": str(counter)},
                },
            },
            {
                "id": "b",
                "display_name": "b",
                "operator": "bash",
                "config": {"command": "printf '%s' '{{ xcom.a.token }}'"},
            },
        ],
        "edges": [{"source": "a", "target": "b"}],
    }
    dag_id = _dag(client, "xcom-replace", definition)
    finished = _run_now(client, dag_id)
    assert finished["status"] == "success"
    assert "alpha" in _log(dag_id, finished["id"], _node(finished, "b")[0]["id"])
    with get_session_factory()() as session:
        before = list(
            session.scalars(
                select(AttemptXcom).where(
                    AttemptXcom.run_id == finished["id"],
                    AttemptXcom.node_id == "a",
                )
            ).all()
        )
    assert {row.key for row in before} == {"token", "old"}

    cleared = _clear(client, finished["id"])
    assert cleared.status_code == 200, cleared.text
    assert poll_once() == finished["id"]
    done = client.get(f"/runs/{finished['id']}").json()
    assert done["status"] == "success"
    assert len(_node(done, "a")) == 2
    with get_session_factory()() as session:
        after = list(
            session.scalars(
                select(AttemptXcom).where(
                    AttemptXcom.run_id == finished["id"],
                    AttemptXcom.node_id == "a",
                )
            ).all()
        )
    assert {row.key for row in after} == {"token"}
    assert after[0].value == "beta"
    newest_b = _node(done, "b")[-1]
    newest_log = _log(dag_id, done["id"], newest_b["id"])
    assert "beta" in newest_log
    assert "alpha" not in newest_log


def test_clear_downstream_without_stored_xcom_fails_on_the_missing_key(client):
    dag_id = _dag(client, "xcom-legacy", _XCOM_CHAIN)
    finished = _run_now(client, dag_id)
    assert finished["status"] == "success"
    with get_session_factory()() as session:
        session.execute(delete(AttemptXcom).where(AttemptXcom.run_id == finished["id"]))
        session.commit()

    cleared = _clear(client, finished["id"], node_id="a", node_ids=["b"])
    assert cleared.status_code == 200, cleared.text
    assert poll_once() == finished["id"]
    done = client.get(f"/runs/{finished['id']}").json()
    assert done["status"] == "failed"
    assert len(_node(done, "a")) == 1
    newest_b = _node(done, "b")[-1]
    assert newest_b["status"] == "failed"
    assert "xcom missing: a.token" in _log(dag_id, done["id"], newest_b["id"])


def test_clear_branch_downstream_keeps_the_published_json_type(client):
    definition = {
        "nodes": [
            {
                "id": "a",
                "display_name": "a",
                "operator": "bash",
                "pass_output_to_downstream": True,
                "config": {"command": "printf '%s\\n' 'XCOM {\"n\":3,\"ok\":true}'"},
            },
            {
                "id": "b",
                "display_name": "b",
                "operator": "branch",
                "config": {"left_node": "a", "left_field": "n", "op": ">", "right": 2},
            },
            {
                "id": "yes",
                "display_name": "yes",
                "operator": "bash",
                "config": {"command": "true"},
            },
            {
                "id": "no",
                "display_name": "no",
                "operator": "bash",
                "config": {"command": "true"},
            },
        ],
        "edges": [
            {"source": "a", "target": "b"},
            {"source": "b", "target": "yes", "label": "true"},
            {"source": "b", "target": "no", "label": "false"},
        ],
    }
    dag_id = _dag(client, "xcom-branch", definition)
    finished = _run_now(client, dag_id)
    assert finished["status"] == "success"
    assert len(_node(finished, "a")) == 1

    cleared = _clear(client, finished["id"], node_id="a", node_ids=["b"])
    assert cleared.status_code == 200, cleared.text
    assert poll_once() == finished["id"]
    done = client.get(f"/runs/{finished['id']}").json()
    assert done["status"] == "success"
    assert len(_node(done, "a")) == 1
    newest_b = _node(done, "b")[-1]
    assert newest_b["status"] == "success"
    assert "branch selected true" in _log(dag_id, done["id"], newest_b["id"])
