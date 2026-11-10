"""Exercise Clear on the same run id.

From backend/:

    python scripts/exercise_clear.py

Uses a temporary SQLite file and the FastAPI test client. Cascade walks the
dag version's nodes. Operators are not executed, and no log file is created.
"""

from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

CONFIRM = "I understand there is no automatic rollback, and I confirm."

CHAIN = {
    "nodes": [
        {"id": "extract"},
        {"id": "transform"},
        {"id": "load"},
    ],
    "edges": [
        {"source": "extract", "target": "transform"},
        {"source": "transform", "target": "load"},
    ],
}

CYCLE = {
    "nodes": [{"id": "a"}, {"id": "b"}],
    "edges": [
        {"source": "a", "target": "b"},
        {"source": "b", "target": "a"},
    ],
}


def main() -> None:
    root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(root))
    database = Path(tempfile.mkdtemp()) / "exercise_clear.db"
    os.environ["DATABASE_URL"] = f"sqlite:///{database}"
    os.environ["SECRET_KEY"] = "exercise-secret"
    os.environ["LOCAL_ADMIN_USERNAME"] = "local-admin"
    os.environ["LOCAL_ADMIN_PASSWORD"] = "exercise-password"
    os.environ["LDAP_URL"] = ""

    from fastapi.testclient import TestClient

    from app.config import get_settings
    from app.database import reset_engine
    from app.main import app
    from app.services.job_claim import claim_next_job

    get_settings.cache_clear()
    reset_engine()

    with TestClient(app) as client:
        logged_in = client.post(
            "/auth/login",
            json={"username": "local-admin", "password": "exercise-password"},
        )
        _expect(logged_in, 200)
        client.headers["Authorization"] = f"Bearer {logged_in.json()['token']}"

        run_id, dag_id = _finished_run(client, "chain", CHAIN, claim_next_job)
        print(f"finished run {run_id} on dag {dag_id}")

        wrong = _clear(client, run_id, confirm_text="I understand there is no automatic rollback, and I confirm. ")
        _expect(wrong, 400)
        print(f"clear bad confirm -> 400 {wrong.json()['detail']['reason']}")

        held = client.post("/dags", json={"name": "held", "concurrency": 1})
        _expect(held, 201)
        held_version = client.post(
            f"/dags/{held.json()['id']}/versions",
            json={
                "definition": {
                    "nodes": [{"id": "n", "operator": "bash", "config": {"command": "true"}}],
                    "edges": [],
                }
            },
        )
        _expect(held_version, 201)
        queued = client.post(f"/dags/{held.json()['id']}/trigger", json={})
        _expect(queued, 201)
        blocked = _clear(client, queued.json()["id"])
        _expect(blocked, 409)
        print(f"clear queued -> 409 {blocked.json()['detail']['reason']}")
        released = client.post(f"/runs/{queued.json()['id']}/cancel")
        _expect(released, 200)

        cycle_run, _cycle_dag = _finished_run(client, "cycle", CYCLE, claim_next_job)
        rejected = _clear(client, cycle_run, cascade=True)
        _expect(rejected, 400)
        detail = rejected.json()["detail"]
        print(f"clear cycle -> 400 reason={detail['reason']} cause={detail['cause']}")
        if detail["reason"] != "downstream_traversal_failed":
            raise SystemExit("cycle was not reported as a traversal failure")
        left = client.get(f"/runs/{cycle_run}")
        _expect(left, 200)
        if left.json()["status"] != "success" or len(left.json()["attempts"]) != 1:
            raise SystemExit("rejected clear changed the run")
        if left.json()["attempts"][0]["read_only"] is not False:
            raise SystemExit("rejected clear marked an attempt read-only")

        downstream_run, _downstream_dag = _finished_run(client, "downstream", CHAIN, claim_next_job)
        cascaded = _clear(client, downstream_run)
        _expect(cascaded, 200)
        _print_attempts("clear cascade default", cascaded.json())
        cascaded_nodes = [
            row["node_id"] for row in cascaded.json()["attempts"] if not row["read_only"]
        ]
        if cascaded_nodes != ["extract", "transform", "load"]:
            raise SystemExit("default cascade did not walk downstream in order")
        if cascaded.json()["id"] != downstream_run:
            raise SystemExit("default cascade changed the run id")

        narrowed = _clear(client, run_id, cascade=False)
        _expect(narrowed, 200)
        _print_attempts("clear cascade off", narrowed.json())
        writable = [row for row in narrowed.json()["attempts"] if not row["read_only"]]
        if [row["node_id"] for row in writable] != ["extract"]:
            raise SystemExit("cascade off should re-attempt only the root")
        if narrowed.json()["id"] != run_id:
            raise SystemExit("clear changed the run id")
        if narrowed.json()["attempts"][0]["read_only"] is not True:
            raise SystemExit("the original attempt was not kept read-only")
        if narrowed.json()["attempts"][0]["status"] != "success":
            raise SystemExit("the original attempt status changed")

        cleared = [
            row for row in client.get("/audits").json()["items"] if row["action"] == "clear"
        ]
        refused = [
            row
            for row in client.get("/audits").json()["items"]
            if row["action"] == "clear_rejected"
        ]
        print(f"clear audits: {len(cleared)}  clear_rejected audits: {len(refused)}")
        if len(cleared) != 2 or len(refused) != 3:
            raise SystemExit("expected two clear audits and three clear_rejected audits")

    print("ok")


def _finished_run(client, name: str, definition: dict, claim_next_job) -> tuple[int, int]:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    _expect(created, 201)
    if created.json()["pass_output_to_downstream"] is not False:
        raise SystemExit("pass_output_to_downstream default changed")
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    _expect(version, 201)
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    _expect(triggered, 201)
    run_id = triggered.json()["id"]
    if claim_next_job() != run_id:
        raise SystemExit("worker did not claim the queued run")
    done = client.post(f"/runs/{run_id}/complete", json={"status": "success"})
    _expect(done, 200)
    return run_id, dag_id


def _clear(client, run_id: int, **overrides):
    body = {"confirm_text": CONFIRM}
    body.update(overrides)
    return client.post(f"/runs/{run_id}/clear", json=body)


def _print_attempts(label: str, body: dict) -> None:
    print(f"{label} -> run {body['id']} {body['status']}")
    for row in body["attempts"]:
        print(
            f"  attempt {row['id']} node={row['node_id']} "
            f"n={row['attempt_number']} {row['status']} read_only={row['read_only']}"
        )


def _expect(response, status: int) -> None:
    if response.status_code != status:
        raise SystemExit(f"expected {status}, got {response.status_code}: {response.text}")


if __name__ == "__main__":
    main()
