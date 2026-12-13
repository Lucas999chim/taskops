"""Attempt timing and failure summary persisted on the row (RFC-2 PR #4).

The API must answer from ``attempts.started_at`` / ``finished_at`` /
``error_summary`` when those columns hold a value, and only open the attempt
log for a row that predates them (or has not been written yet). Deleting the
file proves the read path does not depend on disk after a row completes.
"""

from __future__ import annotations

from datetime import datetime, timezone

from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.run import Run, RunStatus
from app.services.logs import attempt_log_file

DEFINITION = {
    "nodes": [
        {"id": "start", "display_name": "Start", "operator": "start", "config": {}},
        {"id": "work", "display_name": "Work", "operator": "bash", "config": {}},
    ],
    "edges": [{"source": "start", "target": "work"}],
}

FAILED_STARTED = datetime(2026, 5, 1, 10, 0, 0, tzinfo=timezone.utc)
FAILED_FINISHED = datetime(2026, 5, 1, 10, 0, 5, tzinfo=timezone.utc)
SUCCESS_STARTED = datetime(2026, 5, 1, 10, 0, 1, tzinfo=timezone.utc)
SUCCESS_FINISHED = datetime(2026, 5, 1, 10, 0, 2, tzinfo=timezone.utc)
FAILED_MESSAGE = "boom from the database row"


def _publish(client, name: str) -> tuple[int, int]:
    created = client.post("/dags", json={"name": name, "concurrency": 10})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": DEFINITION})
    assert version.status_code == 201, version.text
    return dag_id, version.json()["id"]


def _seed(
    client,
    *,
    name: str,
    with_db_values: bool,
    run_status: RunStatus = RunStatus.FAILED,
) -> tuple[int, int, int, int]:
    """Seed one failed and one succeeded attempt; return ids and dag/run ids."""
    dag_id, version_id = _publish(client, name)
    moment = datetime(2026, 5, 1, 9, 59, 0)
    with get_session_factory()() as session:
        run = Run(
            dag_id=dag_id,
            dag_version_id=version_id,
            status=RunStatus.SUCCESS if with_db_values else run_status,
            triggered_by="local-admin",
            created_at=moment,
            started_at=moment,
            finished_at=moment,
        )
        session.add(run)
        session.flush()
        failed = Attempt(
            run_id=run.id,
            node_id="work",
            attempt_number=1,
            status=RunStatus.FAILED,
            created_at=moment,
        )
        succeeded = Attempt(
            run_id=run.id,
            node_id="start",
            attempt_number=1,
            status=RunStatus.SUCCESS,
            created_at=moment,
        )
        if with_db_values:
            failed.started_at = FAILED_STARTED
            failed.finished_at = FAILED_FINISHED
            failed.error_summary = FAILED_MESSAGE
            succeeded.started_at = SUCCESS_STARTED
            succeeded.finished_at = SUCCESS_FINISHED
        session.add_all([failed, succeeded])
        session.commit()
        return run.id, dag_id, failed.id, succeeded.id


def _forbid_disk(*_args, **_kwargs):
    raise AssertionError("a completed attempt must not open its log file")


def test_completed_attempts_answer_from_columns_without_the_log(client, monkeypatch):
    run_id, dag_id, failed_id, succeeded_id = _seed(
        client, name="db-first", with_db_values=True
    )
    # The files do not exist; any fallback call would also fail loudly here.
    monkeypatch.setattr("app.services.serialization.log_row_details", _forbid_disk)
    monkeypatch.setattr("app.services.node_run_explorer.log_row_details", _forbid_disk)
    monkeypatch.setattr("app.services.run_logs.log_time_bounds", _forbid_disk)
    monkeypatch.setattr("app.services.run_logs.log_error_summary", _forbid_disk)

    detail = {
        row["node_id"]: row for row in client.get(f"/runs/{run_id}").json()["attempts"]
    }
    assert detail["work"]["started_at"] == "2026-05-01T10:00:00.000Z"
    assert detail["work"]["finished_at"] == "2026-05-01T10:00:05.000Z"
    assert detail["work"]["error_summary"] == FAILED_MESSAGE
    assert detail["start"]["started_at"] == "2026-05-01T10:00:01.000Z"
    assert detail["start"]["finished_at"] == "2026-05-01T10:00:02.000Z"
    assert detail["start"]["error_summary"] is None

    rows = {
        row["node_id"]: row
        for row in client.get(f"/node-runs?dag_id={dag_id}").json()["items"]
    }
    assert rows["work"]["attempt_id"] == failed_id
    assert rows["work"]["started_at"] == "2026-05-01T10:00:00.000Z"
    assert rows["work"]["finished_at"] == "2026-05-01T10:00:05.000Z"
    assert rows["work"]["error_summary"] == FAILED_MESSAGE
    assert rows["start"]["attempt_id"] == succeeded_id
    assert rows["start"]["started_at"] == "2026-05-01T10:00:01.000Z"
    assert rows["start"]["finished_at"] == "2026-05-01T10:00:02.000Z"
    assert rows["start"]["error_summary"] is None

    logs = {
        row["node_id"]: row
        for row in client.get(f"/runs/{run_id}/logs").json()["nodes"]
    }
    assert logs["work"]["started_at"] == "2026-05-01T10:00:00.000Z"
    assert logs["work"]["finished_at"] == "2026-05-01T10:00:05.000Z"
    assert logs["work"]["error"] == FAILED_MESSAGE
    assert logs["start"]["started_at"] == "2026-05-01T10:00:01.000Z"
    assert logs["start"]["finished_at"] == "2026-05-01T10:00:02.000Z"


def test_attempt_without_columns_still_reads_the_log(client):
    run_id, dag_id, failed_id, _succeeded_id = _seed(
        client, name="log-fallback", with_db_values=False
    )
    path = attempt_log_file(dag_id, run_id, failed_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "[2026-01-01T00:00:01.000Z] INFO - starting\n"
        "[2026-01-01T00:00:04.000Z] ERROR - legacy failure\n",
        encoding="utf-8",
    )

    row = next(
        item
        for item in client.get(f"/node-runs?dag_id={dag_id}").json()["items"]
        if item["node_id"] == "work"
    )
    assert row["started_at"] == "2026-01-01T00:00:01.000Z"
    assert row["finished_at"] == "2026-01-01T00:00:04.000Z"
    assert row["error_summary"] == "legacy failure"

    detail = {
        item["node_id"]: item
        for item in client.get(f"/runs/{run_id}").json()["attempts"]
    }
    assert detail["work"]["started_at"] == "2026-01-01T00:00:01.000Z"
    assert detail["work"]["finished_at"] == "2026-01-01T00:00:04.000Z"

    logs = {
        item["node_id"]: item
        for item in client.get(f"/runs/{run_id}/logs").json()["nodes"]
    }
    assert logs["work"]["started_at"] == "2026-01-01T00:00:01.000Z"
    assert logs["work"]["finished_at"] == "2026-01-01T00:00:04.000Z"
    assert logs["work"]["error"] == "legacy failure"
