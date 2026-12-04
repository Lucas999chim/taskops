"""Exercise bash, sql_execute, python, ssh, and timedelta on a claimed run.

From backend/:

    python scripts/exercise_operators.py

Uses an isolated PostgreSQL schema and an external PostgreSQL database, plus
the FastAPI test client. The worker claim and the operator execution run in
this process.
"""

from __future__ import annotations

import getpass
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path


def main() -> None:
    root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(root))
    sys.path.insert(0, str(root / "scripts"))
    from _postgres import ExternalDatabase, use_isolated_schema

    use_isolated_schema()
    warehouse = ExternalDatabase()
    workspace = Path(tempfile.mkdtemp())
    marker = workspace / "order.txt"
    os.environ["LOG_DIR"] = str(workspace / "logs")
    os.environ["SECRET_KEY"] = "exercise-secret"
    os.environ["LOCAL_ADMIN_USERNAME"] = "local-admin"
    os.environ["LOCAL_ADMIN_PASSWORD"] = "exercise-password"
    os.environ["LDAP_URL"] = ""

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

    password = warehouse.password
    with TestClient(app) as client:
        logged_in = client.post(
            "/auth/login",
            json={"username": "local-admin", "password": "exercise-password"},
        )
        _expect(logged_in, 200)
        client.headers["Authorization"] = f"Bearer {logged_in.json()['token']}"

        source = client.post(
            "/data-sources",
            json={
                "name": "warehouse",
                "jdbc_url": warehouse.jdbc_url,
                "driver": "postgresql",
                "username": warehouse.username,
                "password": password,
            },
        )
        _expect(source, 201)
        if source.json()["has_password"] is not True or password in source.text:
            raise SystemExit("data source response exposed the password")
        print(f"data source {source.json()['id']} has_password=true")

        dag = client.post("/dags", json={"name": "ops", "concurrency": 1})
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
                                "sql": "CREATE TABLE t AS SELECT 7 AS n",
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
        triggered = client.post(f"/dags/{dag_id}/trigger", json={})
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
        with warehouse.connect() as connection:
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

        failed_dag = client.post("/dags", json={"name": "fail", "concurrency": 1})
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
        failed_run = client.post(f"/dags/{failed_id}/trigger", json={})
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

        sshd, private_key, port = _start_sshd(workspace)
        try:
            host = client.post(
                "/hosts",
                json={
                    "name": "edge",
                    "hostname": "127.0.0.1",
                    "port": port,
                    "username": getpass.getuser(),
                    "private_key": private_key,
                },
            )
            _expect(host, 201)
            if private_key in host.text or host.json()["has_private_key"] is not True:
                raise SystemExit("host response exposed the private key")
            print(f"host {host.json()['id']} has_private_key=true")

            py_marker = workspace / "from-python.txt"
            ssh_dag = client.post("/dags", json={"name": "ssh-python"})
            _expect(ssh_dag, 201)
            ssh_id = ssh_dag.json()["id"]
            ssh_version = client.post(
                f"/dags/{ssh_id}/versions",
                json={
                    "definition": {
                        "nodes": [
                            {
                                "id": "script",
                                "operator": "python",
                                "config": {
                                    "code": (
                                        "from pathlib import Path\n"
                                        f"Path({str(py_marker)!r}).write_text('py-token')\n"
                                        "print('py-ok')\n"
                                    )
                                },
                            },
                            {
                                "id": "remote",
                                "operator": "ssh",
                                "config": {
                                    "host": "edge",
                                    "command": f"grep -q py-token {py_marker} && echo ssh-ok",
                                },
                            },
                        ],
                        "edges": [{"source": "script", "target": "remote"}],
                    }
                },
            )
            _expect(ssh_version, 201)
            ssh_run = client.post(f"/dags/{ssh_id}/trigger", json={})
            _expect(ssh_run, 201)
            if poll_once() != ssh_run.json()["id"]:
                raise SystemExit("worker did not claim the ssh/python run")
            ssh_body = client.get(f"/runs/{ssh_run.json()['id']}")
            _expect(ssh_body, 200)
            _print_attempts("ssh/python", ssh_body.json())
            if ssh_body.json()["status"] != "success":
                raise SystemExit("ssh/python run did not succeed")
            ssh_nodes = {
                row["node_id"]: row for row in ssh_body.json()["attempts"] if row["node_id"]
            }
            if ssh_nodes["script"]["operator"] != "python" or ssh_nodes["script"]["status"] != "success":
                raise SystemExit("python attempt did not succeed")
            if ssh_nodes["remote"]["operator"] != "ssh" or ssh_nodes["remote"]["status"] != "success":
                raise SystemExit("ssh attempt did not succeed")
            if py_marker.read_text(encoding="utf-8").strip() != "py-token":
                raise SystemExit("python did not write the marker")
            remote_log = client.get(
                f"/runs/{ssh_run.json()['id']}/attempts/{ssh_nodes['remote']['id']}/log"
            )
            _expect(remote_log, 200)
            if "ssh-ok" not in remote_log.json()["content"] or private_key in remote_log.json()["content"]:
                raise SystemExit("ssh log missing output or contains the private key")
            if private_key in client.get("/hosts").text:
                raise SystemExit("host list contains the private key")

        finally:
            _stop_sshd(sshd)

        wait_marker = workspace / "timedelta-ran"
        wait_id = _dag(
            client,
            "timedelta",
            {
                "nodes": [
                    {"id": "wait", "operator": "timedelta", "config": {"seconds": 0.4}},
                    {
                        "id": "later",
                        "operator": "bash",
                        "config": {"command": f"echo ran > {wait_marker}"},
                    },
                ],
                "edges": [{"source": "wait", "target": "later"}],
            },
        )
        wait_run = client.post(f"/dags/{wait_id}/trigger", json={})
        _expect(wait_run, 201)
        started = time.monotonic()
        if poll_once() != wait_run.json()["id"]:
            raise SystemExit("worker did not claim the timedelta run")
        if time.monotonic() - started < 0.4:
            raise SystemExit("timedelta returned before the configured wait")
        wait_body = client.get(f"/runs/{wait_run.json()['id']}")
        _expect(wait_body, 200)
        _print_attempts("timedelta", wait_body.json())
        wait_nodes = {row["node_id"]: row for row in wait_body.json()["attempts"] if row["node_id"]}
        if wait_body.json()["status"] != "success":
            raise SystemExit("timedelta run did not succeed")
        if wait_nodes["wait"]["operator"] != "timedelta" or wait_nodes["wait"]["status"] != "success":
            raise SystemExit("timedelta attempt did not succeed")
        if wait_nodes["later"]["status"] != "success" or wait_marker.read_text(encoding="utf-8").strip() != "ran":
            raise SystemExit("downstream did not run after timedelta")
        wait_log = client.get(
            f"/runs/{wait_run.json()['id']}/attempts/{wait_nodes['wait']['id']}/log"
        )
        _expect(wait_log, 200)
        if "running timedelta: wait 0.4s" not in wait_log.json()["content"] or "timedelta exited with code 0" not in wait_log.json()["content"]:
            raise SystemExit("timedelta log did not record the wait")

        cancel_marker = workspace / "timedelta-cancel"
        cancel_id = _dag(
            client,
            "timedelta-cancel",
            {
                "nodes": [
                    {"id": "wait", "operator": "timedelta", "config": {"seconds": 30}},
                    {
                        "id": "later",
                        "operator": "bash",
                        "config": {"command": f"echo ran > {cancel_marker}"},
                    },
                ],
                "edges": [{"source": "wait", "target": "later"}],
            },
        )
        cancel_run = client.post(f"/dags/{cancel_id}/trigger", json={})
        _expect(cancel_run, 201)
        cancel_run_id = cancel_run.json()["id"]
        worker = threading.Thread(target=poll_once)
        worker.start()
        deadline = time.monotonic() + 5
        waiting = False
        while time.monotonic() < deadline:
            current = client.get(f"/runs/{cancel_run_id}")
            _expect(current, 200)
            row = next(
                (item for item in current.json()["attempts"] if item["node_id"] == "wait"),
                None,
            )
            if row is not None and row["status"] == "running":
                waiting = True
                break
            time.sleep(0.05)
        if not waiting:
            worker.join(timeout=1)
            raise SystemExit("timedelta cancel target did not start")
        started = time.monotonic()
        cancelled = client.post(f"/runs/{cancel_run_id}/cancel")
        _expect(cancelled, 200)
        worker.join(timeout=5)
        if worker.is_alive() or time.monotonic() - started >= 5:
            raise SystemExit("cancel did not interrupt the timedelta wait")
        cancel_body = client.get(f"/runs/{cancel_run_id}")
        _expect(cancel_body, 200)
        _print_attempts("timedelta cancel", cancel_body.json())
        cancel_nodes = {row["node_id"]: row for row in cancel_body.json()["attempts"]}
        if cancel_body.json()["status"] != "cancelled" or cancel_nodes["wait"]["status"] != "cancelled":
            raise SystemExit("timedelta cancel did not cancel the attempt")
        if cancel_nodes["later"]["status"] != "cancelled" or cancel_marker.exists():
            raise SystemExit("downstream ran after timedelta was cancelled")
        cancel_log = client.get(
            f"/runs/{cancel_run_id}/attempts/{cancel_nodes['wait']['id']}/log"
        )
        _expect(cancel_log, 200)
        if "cancelled timedelta" not in cancel_log.json()["content"]:
            raise SystemExit("timedelta cancel did not kill the process group")

    print("ok")


def _print_attempts(label: str, body: dict) -> None:
    print(f"{label} -> run {body['id']} {body['status']}")
    for row in body["attempts"]:
        print(
            f"  attempt {row['id']} node={row['node_id']} "
            f"op={row.get('operator')} n={row['attempt_number']} {row['status']}"
        )


def _start_sshd(workspace: Path) -> tuple[subprocess.Popen[str], str, int]:
    subprocess.check_call(
        ["ssh-keygen", "-t", "ed25519", "-N", "", "-q", "-f", str(workspace / "id_ed25519")]
    )
    subprocess.check_call(
        ["ssh-keygen", "-t", "ed25519", "-N", "", "-q", "-f", str(workspace / "ssh_host")]
    )
    private_key = (workspace / "id_ed25519").read_text(encoding="utf-8")
    authorized = workspace / "authorized_keys"
    authorized.write_text((workspace / "id_ed25519.pub").read_text(encoding="utf-8"), encoding="utf-8")
    authorized.chmod(0o600)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    config = workspace / "sshd_config"
    config.write_text(
        "\n".join(
            [
                f"Port {port}",
                "ListenAddress 127.0.0.1",
                f"HostKey {workspace / 'ssh_host'}",
                f"PidFile {workspace / 'sshd.pid'}",
                f"AuthorizedKeysFile {authorized}",
                "PasswordAuthentication no",
                "KbdInteractiveAuthentication no",
                "PubkeyAuthentication yes",
                "UsePAM no",
                "StrictModes no",
                "PermitRootLogin no",
                f"AllowUsers {getpass.getuser()}",
                "",
            ]
        ),
        encoding="utf-8",
    )
    log_handle = (workspace / "sshd.log").open("w", encoding="utf-8")
    process = subprocess.Popen(
        ["/usr/sbin/sshd", "-f", str(config), "-D", "-e"],
        stdout=log_handle,
        stderr=subprocess.STDOUT,
        text=True,
    )
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if process.poll() is not None:
            break
        if "Server listening" in (workspace / "sshd.log").read_text(encoding="utf-8"):
            return process, private_key, port
        time.sleep(0.05)
    process.terminate()
    raise SystemExit(f"sshd did not listen: {(workspace / 'sshd.log').read_text(encoding='utf-8')}")


def _stop_sshd(process: subprocess.Popen[str]) -> None:
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()


def _dag(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name})
    _expect(created, 201)
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    _expect(version, 201)
    return dag_id


def _expect(response, status: int) -> None:
    if response.status_code != status:
        raise SystemExit(f"expected {status}, got {response.status_code}: {response.text}")


if __name__ == "__main__":
    main()
