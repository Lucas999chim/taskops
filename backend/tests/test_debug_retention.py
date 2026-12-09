"""Try-run retention keeps only the latest ten attempts per task node."""

from __future__ import annotations

from sqlalchemy import select

from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.dag_version import DagVersion
from app.models.run import Run
from app.services.logs import log_root
from app.worker import poll_once

GRAPH = {
    "nodes": [
        {
            "id": "n",
            "display_name": "say hi",
            "operator": "bash",
            "config": {"command": "true"},
            "position": {"x": 40, "y": 120},
        }
    ],
    "edges": [],
}


def _dag(client, name: str = "retained") -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 2})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": GRAPH})
    assert published.status_code == 201, published.text
    return dag_id


def test_eleventh_try_run_prunes_the_oldest_attempt(client, tmp_path):
    dag_id = _dag(client)
    run_ids: list[int] = []
    for _ in range(11):
        response = client.post(f"/dags/{dag_id}/try-run", json={"node_id": "n"})
        assert response.status_code == 201, response.text
        run_id = response.json()["id"]
        run_ids.append(run_id)
        assert poll_once() == run_id
        finished = client.get(f"/runs/{run_id}").json()
        assert finished["status"] == "success", finished

    with get_session_factory()() as session:
        rows = list(
            session.scalars(
                select(Run)
                .where(Run.dag_id == dag_id, Run.try_node_id == "n")
                .order_by(Run.id.asc())
            ).all()
        )
    assert [row.id for row in rows] == run_ids[1:]
    assert len(rows) == 10

    deleted = client.get(f"/runs/{run_ids[0]}")
    assert deleted.status_code == 404

    with get_session_factory()() as session:
        assert session.scalar(
            select(Attempt.id).where(Attempt.run_id == run_ids[0])
        ) is None
        versions = session.scalars(
            select(DagVersion).where(DagVersion.dag_id == dag_id)
        ).all()
    # The published snapshot plus ten live try-run snapshots remain; the
    # pruned run's unpublished version is gone.
    assert len(versions) == 11
    assert sum(1 for row in versions if not row.published) == 10
    assert not (log_root() / str(dag_id) / str(run_ids[0])).exists()

    listed = client.get(f"/dags/{dag_id}/debug-runs")
    assert listed.status_code == 200, listed.text
    assert listed.json()["total"] == 10

    audits = client.get("/audits").json()["items"]
    pruned = [row for row in audits if row["action"] == "debug_prune"]
    assert len(pruned) == 1
    assert pruned[0]["detail"]["node_id"] == "n"
    assert pruned[0]["detail"]["pruned_run_ids"] == [run_ids[0]]


def test_ten_or_fewer_try_runs_are_not_pruned(client):
    dag_id = _dag(client, "ten")
    run_ids = []
    for _ in range(10):
        response = client.post(f"/dags/{dag_id}/try-run", json={"node_id": "n"})
        assert response.status_code == 201, response.text
        run_ids.append(response.json()["id"])

    with get_session_factory()() as session:
        rows = list(
            session.scalars(
                select(Run.id).where(Run.dag_id == dag_id, Run.try_node_id == "n")
            ).all()
        )
    assert sorted(rows) == run_ids
    for run_id in run_ids:
        assert client.get(f"/runs/{run_id}").status_code == 200
