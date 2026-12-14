"""Two workers racing for the same queued run: exactly one may claim it."""

from __future__ import annotations

import threading

from sqlalchemy import select

import pytest

from app.database import get_session_factory
from app.models.run import Run
from app.services.job_claim import claim_next_job

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


def _queued_run(client) -> int:
    created = client.post("/dags", json={"name": "claim-race", "concurrency": 2})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "n",
                        "display_name": "n",
                        "operator": "bash",
                        "config": {"command": "true"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    triggered = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert triggered.status_code == 201, triggered.text
    return triggered.json()["id"]


def test_two_workers_race_for_one_queued_run(client):
    run_id = _queued_run(client)
    barrier = threading.Barrier(2)
    results: list[tuple[str, int | None]] = []

    def claim(worker: str) -> None:
        barrier.wait()
        results.append((worker, claim_next_job(worker_id=worker)))

    threads = [threading.Thread(target=claim, args=(name,)) for name in ("worker-a", "worker-b")]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    claimed = sorted(result for _, result in results if result is not None)
    assert claimed == [run_id]
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        assert run is not None
        assert run.worker_id in {"worker-a", "worker-b"}
        assert run.heartbeat_at is not None
