"""Exercise bash and sql_execute on a claimed run.

From backend/:

    python scripts/exercise_operators.py

Uses a temporary SQLite file and the FastAPI test client. The worker claim
and the operator execution run in this process.
"""

from __future__ import annotations

import os
import sqlite3
import sys
import tempfile
from pathlib import Path


def main() -> None:
    root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(root))
    workspace = Path(tempfile.mkdtemp())
    database = workspace / "exercise.db"
    warehouse = workspace / "warehouse.db"
    marker = workspace / "order.txt"
    os.environ["DATABASE_URL"] = f"sqlite:///{database}"
    os.environ["LOG_DIR"] = str(workspace / "logs")

    from cryptography.fernet import Fernet

    os.environ["CREDENTIAL_KEY"] = Fernet.generate_key().decode()

    from fastapi.testclient import TestClient

    from app.config import get_settings
    from app.database import reset_engine
    from app.main import app
    from app.services.secrets import _key_material
    from app.worker import poll_once

    _key_material.cache_clear()
    get_settings.cache_clear()
    reset_engine()

    password = "s3cret-db-pass"
    with TestClient(app) as client:
        source = client.post(
            "/data-sources",
            json={
                "name": "warehouse",
                "jdbc_url": f"jdbc:sqlite:{warehouse}",
                "username": "etl",
                "password": password,
            },
        )
        _expect(source, 201)
        if source.json()["has_password"] is not True or password in source.text:
            raise SystemExit("data source response exposed the password")
        print(f"data source {source.json()['id']} has_password=true")

        dag = client.post("/dags", json={"name": "ops", "single_run": True})
        _expect(dag, 201)
        if dag.json()["pass_output_to_downstream"] is not False:
            raise SystemExit("pass_output_to_downstream default changed")
        dag_id = dag.json()["id"]
        version = client.post(
            f"/dags/{dag_id}/versions",
            json={
                "definition": {
                    "nodes": [
                        {
                            "id": "write",
                            "operator": "bash",
                            "config": {"command": f"echo hello > {marker}"},
                        },
                        {
                            "id": "load",
                            "operator": "sql_execute",
                            "config": {
                                "data_source": "warehouse",
                                "sql": "CREATE TABLE t(n integer); INSERT INTO t(n) VALUES (7);",
                            },
                        },
                        {
                            "id": "read",
                            "operator": "sql_execute",
                            "config": {
                                "data_source": "warehouse",
                                "sql": "SELECT n FROM t;",
                            },
                        },
                    ],
                    "edges": [
                        {"source": "write", "target": "load"},
                        {"source": "load", "target": "read"},
                    ],
                }
            },
        )
        _expect(version, 201)
        triggered = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
        _expect(triggered, 201)
        run_id = triggered.json()["id"]
        print(f"trigger -> run {run_id} queued attempts={len(triggered.json()['attempts'])}")

        claimed = poll_once()
        print(f"worker -> run {claimed}")
        if claimed != run_id:
            raise SystemExit("worker did not claim the queued run")
        finished = client.get(f"/runs/{run_id}")
        _expect(finished, 200)
        _print_attempts("execute", finished.json())
        if finished.json()["status"] != "success":
            raise SystemExit("operator run did not succeed")
        nodes = [row for row in finished.json()["attempts"] if row["node_id"]]
        if [row["status"] for row in nodes] != ["success", "success", "success"]:
            raise SystemExit("node attempts did not succeed in order")
        if marker.read_text(encoding="utf-8").strip() != "hello":
            raise SystemExit("bash did not write the marker")
        with sqlite3.connect(warehouse) as connection:
            if connection.execute("SELECT n FROM t").fetchone() != (7,):
                raise SystemExit("sql_execute did not write the row")

        for row in nodes:
            log = client.get(f"/runs/{run_id}/attempts/{row['id']}/log", params={"offset": 0})
            _expect(log, 200)
            body = log.json()
            if password in body.get("content", ""):
                raise SystemExit("attempt log contains the data source password")
            if "next_offset" not in body or "eof" not in body:
                raise SystemExit("log response is missing continue-read fields")
            continued = client.get(
                f"/runs/{run_id}/attempts/{row['id']}/log",
                params={"offset": body["next_offset"]},
            )
            _expect(continued, 200)
            if continued.json()["content"] != "" or continued.json()["eof"] is not True:
                raise SystemExit("continue-read repeated bytes or missed eof")
            downloaded = client.get(
                f"/runs/{run_id}/attempts/{row['id']}/log",
                params={"download": True},
            )
            _expect(downloaded, 200)
            if downloaded.content != body["content"].encode("utf-8"):
                raise SystemExit("download did not return the whole attempt log")
            print(
                f"  log {row['node_id']}: {body['log_path']} "
                f"bytes={body['next_offset']} eof={body['eof']}"
            )
        if password in client.get("/data-sources").text:
            raise SystemExit("data source list contains the password")

        failed_dag = client.post("/dags", json={"name": "fail", "single_run": False})
        _expect(failed_dag, 201)
        failed_id = failed_dag.json()["id"]
        failed_version = client.post(
            f"/dags/{failed_id}/versions",
            json={
                "definition": {
                    "nodes": [
                        {"id": "bad", "operator": "bash", "config": {"command": "exit 2"}},
                        {
                            "id": "later",
                            "operator": "bash",
                            "config": {"command": f"echo ran > {workspace / 'nope'}"},
                        },
                    ],
                    "edges": [{"source": "bad", "target": "later"}],
                }
            },
        )
        _expect(failed_version, 201)
        failed_run = client.post(f"/dags/{failed_id}/trigger", json={"triggered_by": "ada"})
        _expect(failed_run, 201)
        if poll_once() != failed_run.json()["id"]:
            raise SystemExit("worker did not claim the failing run")
        failed_body = client.get(f"/runs/{failed_run.json()['id']}")
        _expect(failed_body, 200)
        _print_attempts("failed bash", failed_body.json())
        by_node = {row["node_id"]: row["status"] for row in failed_body.json()["attempts"]}
        if failed_body.json()["status"] != "failed" or by_node["bad"] != "failed":
            raise SystemExit("failing bash did not fail the run")
        if by_node["later"] != "cancelled":
            raise SystemExit("downstream bash was not cancelled")
        if (workspace / "nope").exists():
            raise SystemExit("downstream bash ran after the failure")

    print("ok")


def _print_attempts(label: str, body: dict) -> None:
    print(f"{label} -> run {body['id']} {body['status']}")
    for row in body["attempts"]:
        print(
            f"  attempt {row['id']} node={row['node_id']} "
            f"n={row['attempt_number']} {row['status']}"
        )


def _expect(response, status: int) -> None:
    if response.status_code != status:
        raise SystemExit(f"expected {status}, got {response.status_code}: {response.text}")


if __name__ == "__main__":
    main()
