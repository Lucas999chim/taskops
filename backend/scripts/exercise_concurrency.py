"""Exercise the happy path and the concurrency 409 conflict.

From backend/:

    python scripts/exercise_concurrency.py

Uses a temporary SQLite file and the FastAPI test client, so the API process
does not need to be running. The worker claim is the in-process job-claim lock,
not the trigger lock.
"""

from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path


def main() -> None:
    root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(root))
    database = Path(tempfile.mkdtemp()) / "exercise.db"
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

        created = client.post("/dags", json={"name": "demo", "concurrency": 1})
        _expect(created, 201)
        dag_id = created.json()["id"]
        print(f"created dag {dag_id} concurrency={created.json()['concurrency']}")

        version = client.post(
            f"/dags/{dag_id}/versions",
            json={
                "definition": {
                    "nodes": [{"id": "n", "operator": "bash", "config": {"command": "true"}}],
                    "edges": [],
                }
            },
        )
        _expect(version, 201)
        print(f"created version {version.json()['version']}")

        first = client.post(f"/dags/{dag_id}/trigger", json={})
        _expect(first, 201)
        run_id = first.json()["id"]
        attempt = first.json()["attempts"][0]
        print(f"trigger local-admin -> {first.status_code} run {run_id} {attempt['status']}")
        if attempt["status"] != "queued":
            raise SystemExit("attempt did not start queued")

        conflict = client.post(f"/dags/{dag_id}/trigger", json={})
        _expect(conflict, 409)
        holder = conflict.json()["detail"]["holder"]
        print(f"second trigger -> 409 holder={holder}")
        if holder["run_id"] != run_id or holder["status"] != "queued":
            raise SystemExit("409 holder does not match the queued run")
        if holder["triggered_by"] != "local-admin":
            raise SystemExit("409 holder triggered_by is wrong")

        claimed = claim_next_job()
        print(f"worker claim -> run {claimed}")
        if claimed != run_id:
            raise SystemExit("worker did not claim the queued run")

        running = client.get(f"/runs/{run_id}")
        _expect(running, 200)
        if running.json()["status"] != "running":
            raise SystemExit("run did not move to running")
        if running.json()["attempts"][0]["status"] != "running":
            raise SystemExit("attempt did not stay in sync")

        still = client.post(f"/dags/{dag_id}/trigger", json={})
        _expect(still, 409)
        print(f"trigger while running -> 409 status={still.json()['detail']['holder']['status']}")

        done = client.post(f"/runs/{run_id}/complete", json={"status": "success"})
        _expect(done, 200)
        if done.json()["attempts"][0]["status"] != "success":
            raise SystemExit("attempt did not follow the run to success")
        print(f"complete -> {done.json()['status']}")

        again = client.post(f"/dags/{dag_id}/trigger", json={})
        _expect(again, 201)
        print(f"trigger after success -> {again.status_code} run {again.json()['id']}")

        rejected = [
            row
            for row in client.get("/audits").json()["items"]
            if row["action"] == "trigger_rejected"
        ]
        print(f"trigger_rejected audits: {len(rejected)}")
        if len(rejected) != 2:
            raise SystemExit("expected two trigger_rejected audits")

    print("ok")


def _expect(response, status: int) -> None:
    if response.status_code != status:
        raise SystemExit(f"expected {status}, got {response.status_code}: {response.text}")


if __name__ == "__main__":
    main()
