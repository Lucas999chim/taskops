"""Happy path, concurrency 409, and the separate worker claim lock."""

from __future__ import annotations

import threading
import time

import pytest
from sqlalchemy import func, select, text
from sqlalchemy.exc import DatabaseError, IntegrityError

from app.database import get_engine, get_session_factory, immediate_transaction
from app.errors import ConcurrencyConflict, InvalidTransition
from app.models.audit import Audit, AuditAppendOnlyError
from app.models.run import CLEAR_CONFIRM_TEXT, Run, RunStatus
from app.services.clear_policy import evaluate_clear
from app.services.job_claim import claim_next_job
from app.services.lifecycle import ALLOWED_TRANSITIONS, transition_run
from app.services.trigger import trigger_dag


def _dag(client, name: str, *, concurrency: int = 1) -> int:
    created = client.post(
        "/dags",
        json={"name": name, "concurrency": concurrency},
    )
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["pass_output_to_downstream"] is False
    dag_id = body["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [{"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "true"}}],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int, actor: str = "developer"):
    return client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": actor})


def test_health(client):
    assert client.get("/health").json() == {"status": "ok"}


def test_duplicate_dag_name_and_trigger_without_version(client):
    first = client.post("/dags", json={"name": "same"})
    assert first.status_code == 201, first.text
    duplicate = client.post("/dags", json={"name": "same"})
    assert duplicate.status_code == 409
    missing = client.post("/dags/1/trigger", json={})
    assert missing.status_code == 400
    assert missing.json()["detail"] == "This task is unpublished. You can only edit, debug, and dry-run it."
    assert client.post("/dags/999/trigger", json={}).status_code == 404


def test_happy_path_then_retrigger(client):
    dag_id = _dag(client, "daily")
    first = _trigger(client, dag_id)
    assert first.status_code == 201, first.text
    body = first.json()
    assert body["status"] == "queued"
    assert body["triggered_by"] == "local-admin"
    attempt = body["attempts"][0]
    assert attempt["status"] == "queued"
    assert attempt["log_path"] == f"logs/{dag_id}/{body['id']}/{attempt['id']}.log"

    assert claim_next_job() == body["id"]
    running = client.get(f"/runs/{body['id']}")
    assert running.status_code == 200
    running_body = running.json()
    assert running_body["status"] == "running"
    assert running_body["attempts"][0]["status"] == "running"
    assert running_body["started_at"] is not None

    done = client.post(f"/runs/{body['id']}/complete", json={"status": "success"})
    assert done.status_code == 200, done.text
    assert done.json()["status"] == "success"
    assert done.json()["attempts"][0]["status"] == "success"
    assert done.json()["finished_at"] is not None

    second = _trigger(client, dag_id, "developer")
    assert second.status_code == 201, second.text
    assert second.json()["id"] != body["id"]

    actions = [row["action"] for row in client.get("/audits").json()["items"]]
    assert actions.count("trigger") == 2
    assert "trigger_rejected" not in actions


def test_concurrency_conflict_returns_holder_and_audit(client):
    dag_id = _dag(client, "exclusive")
    first = _trigger(client, dag_id, "ada")
    assert first.status_code == 201, first.text
    holder_id = first.json()["id"]

    conflict = _trigger(client, dag_id, "grace")
    assert conflict.status_code == 409, conflict.text
    detail = conflict.json()["detail"]
    assert detail["message"] == "concurrency conflict"
    assert detail["holder"] == {
        "run_id": holder_id,
        "status": "queued",
        "triggered_by": "local-admin",
    }

    audits = client.get("/audits").json()["items"]
    rejected = [row for row in audits if row["action"] == "trigger_rejected"]
    assert len(rejected) == 1
    assert rejected[0]["actor"] == "local-admin"
    assert rejected[0]["resource_type"] == "dag"
    assert rejected[0]["resource_id"] == str(dag_id)
    assert rejected[0]["detail"]["reason"] == "concurrency"
    assert rejected[0]["detail"]["concurrency"] == 1
    assert rejected[0]["detail"]["holder"]["run_id"] == holder_id

    again = _trigger(client, dag_id, "grace")
    assert again.status_code == 409
    rejected = [
        row
        for row in client.get("/audits").json()["items"]
        if row["action"] == "trigger_rejected"
    ]
    assert len(rejected) == 2

    with get_session_factory()() as session:
        assert session.scalar(select(func.count()).select_from(Run)) == 1


def test_running_holder_still_conflicts_and_claim_is_not_a_rejection(client):
    dag_id = _dag(client, "held")
    first = _trigger(client, dag_id)
    run_id = first.json()["id"]
    assert claim_next_job() == run_id

    conflict = _trigger(client, dag_id, "other")
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["holder"]["status"] == "running"
    actions = [row["action"] for row in client.get("/audits").json()["items"]]
    assert actions == ["trigger_rejected", "trigger"]


def test_concurrency_allows_n_formal_runs_and_rejects_the_next(client):
    dag_id = _dag(client, "parallel", concurrency=2)
    assert _trigger(client, dag_id).status_code == 201
    assert _trigger(client, dag_id).status_code == 201
    conflict = _trigger(client, dag_id)
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["message"] == "concurrency conflict"


def test_cancel_queued_releases_a_concurrency_slot(client):
    dag_id = _dag(client, "cancel-me")
    first = _trigger(client, dag_id)
    run_id = first.json()["id"]
    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    assert cancelled.json()["status"] == "cancelled"
    assert cancelled.json()["attempts"][0]["status"] == "cancelled"
    assert _trigger(client, dag_id).status_code == 201


def test_invalid_transition_leaves_attempt_queued(client):
    dag_id = _dag(client, "no-skip")
    run_id = _trigger(client, dag_id).json()["id"]
    skipped = client.post(f"/runs/{run_id}/complete", json={"status": "success"})
    assert skipped.status_code == 400
    assert skipped.json()["detail"]["current"] == "queued"
    assert skipped.json()["detail"]["target"] == "success"
    current = client.get(f"/runs/{run_id}").json()
    assert current["status"] == "queued"
    assert current["attempts"][0]["status"] == "queued"


def test_cancel_has_no_intermediate_status():
    assert {status.value for status in RunStatus} == {
        "queued",
        "running",
        "success",
        "failed",
        "cancelled",
    }
    assert ALLOWED_TRANSITIONS[RunStatus.QUEUED] == frozenset(
        {RunStatus.RUNNING, RunStatus.CANCELLED}
    )
    assert ALLOWED_TRANSITIONS[RunStatus.RUNNING] == frozenset(
        {RunStatus.SUCCESS, RunStatus.FAILED, RunStatus.CANCELLED}
    )
    for terminal in (RunStatus.SUCCESS, RunStatus.FAILED, RunStatus.CANCELLED):
        assert ALLOWED_TRANSITIONS[terminal] == frozenset()


def test_terminal_run_cannot_be_cancelled(client):
    dag_id = _dag(client, "done")
    run_id = _trigger(client, dag_id).json()["id"]
    assert claim_next_job() == run_id
    assert client.post(f"/runs/{run_id}/complete", json={"status": "failed"}).status_code == 200
    again = client.post(f"/runs/{run_id}/cancel")
    assert again.status_code == 400
    assert client.get(f"/runs/{run_id}").json()["status"] == "failed"


def test_direct_illegal_transition(client):
    dag_id = _dag(client, "direct")
    run_id = _trigger(client, dag_id).json()["id"]
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        assert run is not None
        try:
            transition_run(session, run, RunStatus.SUCCESS)
            raise AssertionError("queued -> success should fail")
        except InvalidTransition as exc:
            assert exc.current is RunStatus.QUEUED
            assert exc.target is RunStatus.SUCCESS
        session.rollback()


def test_claim_empty_queue(client):
    assert claim_next_job() is None


def test_claim_is_oldest_queued_run(client):
    first = _trigger(client, _dag(client, "one")).json()["id"]
    second = _trigger(client, _dag(client, "two")).json()["id"]
    assert claim_next_job() == first
    assert claim_next_job() == second
    assert claim_next_job() is None


def test_concurrent_triggers_one_wins(client):
    dag_id = _dag(client, "race")
    barrier = threading.Barrier(2)
    results: list[tuple[str, int]] = []

    def go() -> None:
        barrier.wait()
        try:
            payload = trigger_dag(dag_id=dag_id, triggered_by="developer")
            results.append(("ok", payload["id"]))
        except ConcurrencyConflict as exc:
            results.append(("conflict", exc.holder.run_id))

    threads = [threading.Thread(target=go) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    kinds = sorted(kind for kind, _ in results)
    assert kinds == ["conflict", "ok"]
    ok_id = next(run_id for kind, run_id in results if kind == "ok")
    conflict_id = next(run_id for kind, run_id in results if kind == "conflict")
    assert conflict_id == ok_id
    with get_session_factory()() as session:
        runs = session.scalars(select(Run).where(Run.dag_id == dag_id)).all()
        assert len(runs) == 1
        rejected = session.scalars(
            select(Audit).where(Audit.action == "trigger_rejected")
        ).all()
        assert len(rejected) == 1


def test_concurrent_cancel_and_complete_do_not_wait_for_lock(client):
    dag_id = _dag(client, "cancel-complete-race")
    run_id = _trigger(client, dag_id).json()["id"]
    assert claim_next_job() == run_id
    barrier = threading.Barrier(2)
    results: list[tuple[str, int, float]] = []

    def go(kind: str) -> None:
        barrier.wait()
        started = time.monotonic()
        if kind == "cancel":
            response = client.post(f"/runs/{run_id}/cancel")
        else:
            response = client.post(f"/runs/{run_id}/complete", json={"status": "success"})
        results.append((kind, response.status_code, time.monotonic() - started))

    threads = [
        threading.Thread(target=go, args=(kind,)) for kind in ("cancel", "complete")
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)

    assert all(not thread.is_alive() for thread in threads)
    assert sorted(code for _, code, _ in results) == [200, 400]
    assert max(elapsed for _, _, elapsed in results) < 5
    winner = next(kind for kind, code, _ in results if code == 200)
    expected = "cancelled" if winner == "cancel" else "success"
    assert client.get(f"/runs/{run_id}").json()["status"] == expected


def test_transition_returns_503_while_write_lock_is_held(client):
    dag_id = _dag(client, "lock-held")
    run_id = _trigger(client, dag_id).json()["id"]
    held = threading.Event()
    release = threading.Event()

    def hold_lock() -> None:
        with immediate_transaction() as tx:
            held.set()
            release.wait(timeout=10)
            tx.session.rollback()

    thread = threading.Thread(target=hold_lock)
    thread.start()
    try:
        assert held.wait(timeout=5)
        started = time.monotonic()
        response = client.post(f"/runs/{run_id}/cancel")
        elapsed = time.monotonic() - started
    finally:
        release.set()
        thread.join(timeout=10)

    assert response.status_code == 503, response.text
    assert response.json()["detail"] == "run is busy, retry"
    assert elapsed < 10
    assert client.get(f"/runs/{run_id}").json()["status"] == "queued"


def test_transition_restores_sqlite_busy_timeout(client):
    engine = get_engine()
    if engine.dialect.name != "sqlite":
        pytest.skip("SQLite connection PRAGMA only")
    dag_id = _dag(client, "busy-timeout-restore")
    run_id = _trigger(client, dag_id).json()["id"]
    assert client.post(f"/runs/{run_id}/cancel").status_code == 200

    # The short timeout belongs to one critical section, not to the pooled
    # connection. Drain the pool so every connection the request may have
    # returned is checked, not just the most recently used one.
    held = []
    try:
        for _ in range(10):
            connection = engine.connect()
            held.append(connection)
            busy_timeout = connection.exec_driver_sql("PRAGMA busy_timeout").scalar()
            assert busy_timeout == 30000
    finally:
        for connection in held:
            connection.close()


def test_failed_transition_restores_sqlite_busy_timeout(client):
    engine = get_engine()
    if engine.dialect.name != "sqlite":
        pytest.skip("SQLite connection PRAGMA only")
    dag_id = _dag(client, "busy-timeout-503")
    run_id = _trigger(client, dag_id).json()["id"]
    held = threading.Event()
    release = threading.Event()

    def hold_lock() -> None:
        with immediate_transaction() as tx:
            held.set()
            release.wait(timeout=10)
            tx.session.rollback()

    thread = threading.Thread(target=hold_lock)
    thread.start()
    try:
        assert held.wait(timeout=5)
        response = client.post(f"/runs/{run_id}/cancel")
    finally:
        release.set()
        thread.join(timeout=10)

    assert response.status_code == 503, response.text
    connections = []
    try:
        for _ in range(10):
            connection = engine.connect()
            connections.append(connection)
            busy_timeout = connection.exec_driver_sql("PRAGMA busy_timeout").scalar()
            assert busy_timeout == 30000
    finally:
        for connection in connections:
            connection.close()


def test_audit_append_only(client):
    dag_id = _dag(client, "audited")
    assert _trigger(client, dag_id).status_code == 201
    with get_session_factory()() as session:
        row = session.scalars(select(Audit)).one()
        row.actor = "mutated"
        try:
            session.flush()
            raise AssertionError("update should fail")
        except AuditAppendOnlyError:
            session.rollback()
        row = session.scalars(select(Audit)).one()
        assert row.actor == "local-admin"
        session.delete(row)
        try:
            session.flush()
            raise AssertionError("delete should fail")
        except AuditAppendOnlyError:
            session.rollback()

    with get_session_factory()() as session:
        with pytest.raises((IntegrityError, DatabaseError)):
            session.execute(text("UPDATE audits SET actor = 'x'"))
            session.commit()
    with get_session_factory()() as session:
        with pytest.raises((IntegrityError, DatabaseError)):
            session.execute(text("DELETE FROM audits"))
            session.commit()
    with get_session_factory()() as session:
        assert session.scalars(select(Audit)).one().actor == "local-admin"


def test_clear_policy_refuses_queued_and_running_and_requires_exact_text(client):
    dag_id = _dag(client, "clear")
    run_id = _trigger(client, dag_id).json()["id"]
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        assert run is not None
        refused = evaluate_clear(status=RunStatus.QUEUED, confirm_text=CLEAR_CONFIRM_TEXT)
        assert refused.allowed is False
        assert refused.reason == "clear_refused_while_queued_or_running"
        assert refused.cascade is True
        running = evaluate_clear(status=RunStatus.RUNNING, confirm_text=CLEAR_CONFIRM_TEXT, cascade=False)
        assert running.allowed is False
        assert running.cascade is False
        mismatch = evaluate_clear(
            status=RunStatus.SUCCESS,
            confirm_text="I understand there is no automatic rollback, and I confirm. ",
        )
        assert mismatch.allowed is False
        assert mismatch.reason == "confirm_text_mismatch"
        allowed = evaluate_clear(status=RunStatus.SUCCESS, confirm_text=CLEAR_CONFIRM_TEXT, cascade=False)
        assert allowed.allowed is True
        assert allowed.cascade is False
        assert allowed.confirm_text == "I understand there is no automatic rollback, and I confirm."
        assert run.status is RunStatus.QUEUED


def test_role_names_are_viewer_operator_developer_admin():
    from app.models.role_mapping import RoleName

    assert [role.value for role in RoleName] == [
        "viewer",
        "operator",
        "developer",
        "admin",
    ]


def test_trigger_actor_is_the_logged_in_user_not_a_role(client):
    from app.models.role_mapping import RoleName

    dag_id = _dag(client, "default-actor")
    response = client.post(f"/dags/{dag_id}/trigger", json={})
    assert response.status_code == 201, response.text
    actor = response.json()["triggered_by"]
    assert actor == "local-admin"
    assert actor not in {role.value for role in RoleName}
