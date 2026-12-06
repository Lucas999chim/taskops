"""Global run list is newest first and does not include attempt bodies."""

from __future__ import annotations

from datetime import datetime, timedelta

from sqlalchemy import select

from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus


def _dag(client, name: str) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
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


def test_global_runs_are_newest_first_across_tasks(client):
    alpha = _dag(client, "alpha")
    beta = _dag(client, "beta")
    first = client.post(f"/dags/{alpha}/trigger", json={"triggered_by": "ada"})
    second = client.post(f"/dags/{beta}/trigger", json={"triggered_by": "grace"})
    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text

    listed = client.get("/runs")
    assert listed.status_code == 200, listed.text
    rows = listed.json()["items"]
    assert [row["id"] for row in rows] == [second.json()["id"], first.json()["id"]]
    assert rows[0]["dag_id"] == beta
    assert rows[0]["dag_name"] == "beta"
    assert rows[0]["status"] == "queued"
    assert rows[0]["triggered_by"] == "local-admin"
    assert rows[1]["dag_name"] == "alpha"
    assert "attempts" not in rows[0]
    assert rows[0]["id"] == client.get(f"/runs/{rows[0]['id']}").json()["id"]


def test_global_runs_empty(client):
    assert client.get("/runs").json()["items"] == []


def _seed_run(
    dag_id: int,
    *,
    scheduled_for: datetime | None,
    created_at: datetime,
    started_at: datetime | None,
    attempts: list[tuple[str, RunStatus, bool]],
    status: RunStatus = RunStatus.SUCCESS,
) -> int:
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
            status=status,
            triggered_by="scheduler" if scheduled_for else "local-admin",
            scheduled=scheduled_for is not None,
            scheduled_for=scheduled_for,
            created_at=created_at,
            started_at=started_at,
            finished_at=started_at + timedelta(seconds=5) if started_at else None,
        )
        session.add(run)
        session.flush()
        for node_id, attempt_status, read_only in attempts:
            session.add(
                Attempt(
                    run_id=run.id,
                    node_id=node_id,
                    attempt_number=1,
                    retry_index=1 if read_only else 0,
                    status=attempt_status,
                    read_only=read_only,
                    created_at=created_at,
                )
            )
        session.commit()
        return run.id


def test_global_runs_include_queue_delay_and_node_progress(client):
    dag_id = _dag(client, "enriched")
    due = datetime(2026, 1, 1, 9, 0, 0)
    scheduled_id = _seed_run(
        dag_id,
        scheduled_for=due,
        created_at=due + timedelta(seconds=1),
        started_at=due + timedelta(seconds=42),
        attempts=[
            ("a", RunStatus.SUCCESS, False),
            ("b", RunStatus.SUCCESS, False),
            ("c", RunStatus.FAILED, False),
            # An older read-only generation must not be counted twice.
            ("c", RunStatus.FAILED, True),
        ],
        status=RunStatus.FAILED,
    )
    manual_created = datetime(2026, 1, 2, 9, 0, 0)
    manual_id = _seed_run(
        dag_id,
        scheduled_for=None,
        created_at=manual_created,
        started_at=manual_created + timedelta(seconds=2),
        attempts=[("a", RunStatus.RUNNING, False)],
        status=RunStatus.RUNNING,
    )

    rows = {row["id"]: row for row in client.get("/runs").json()["items"]}
    scheduled = rows[scheduled_id]
    manual = rows[manual_id]

    assert scheduled["scheduled"] is True
    assert scheduled["scheduled_for"] == "2026-01-01T09:00:00"
    assert scheduled["queue_delay_ms"] == 42_000
    assert scheduled["nodes_total"] == 3
    assert scheduled["nodes_succeeded"] == 2
    assert scheduled["nodes_failed"] == 1
    assert scheduled["nodes_running"] == 0

    assert manual["scheduled_for"] is None
    # Manual runs measure from created_at.
    assert manual["queue_delay_ms"] == 2_000
    assert manual["nodes_total"] == 1
    assert manual["nodes_running"] == 1


def test_global_runs_queue_delay_is_null_until_started(client):
    dag_id = _dag(client, "queued")
    due = datetime(2026, 3, 1, 0, 0, 0)
    run_id = _seed_run(
        dag_id,
        scheduled_for=due,
        created_at=due,
        started_at=None,
        attempts=[],
        status=RunStatus.QUEUED,
    )
    row = next(item for item in client.get("/runs").json()["items"] if item["id"] == run_id)
    assert row["scheduled_for"] == "2026-03-01T00:00:00"
    assert row["queue_delay_ms"] is None
    assert row["nodes_total"] == 0
