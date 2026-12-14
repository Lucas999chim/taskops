"""ssh and python execution on the same path as bash and sql_execute."""

from __future__ import annotations

import getpass
import hashlib
import inspect
import os
import socket
import subprocess
import threading
import time
from pathlib import Path

from sqlalchemy import select

import pytest

from app.database import get_session_factory
from app.models.host import Host
from app.services.credentials import open_ssh_launch
from app.services.operators import python as python_module
from app.services.operators import ssh as ssh_module
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


def _version(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int) -> dict:
    response = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert response.status_code == 201, response.text
    return response.json()


def test_operator_modules_do_not_read_secrets():
    python_source = inspect.getsource(python_module)
    ssh_source = inspect.getsource(ssh_module)
    for source in (python_source, ssh_source):
        assert "decrypt_secret" not in source
        assert "password_ciphertext" not in source
        assert "private_key_ciphertext" not in source
        assert "credential_ref" not in source
        assert "app.services.credentials" not in source
        assert "app.services.secrets" not in source
        assert "app.models" not in source
    assert "subprocess" in python_source
    assert "Popen" in python_source


def test_python_runs_inline_in_a_separate_interpreter(client, tmp_path):
    marker = tmp_path / "py-pid.txt"
    dag_id = _version(
        client,
        "py-inline",
        {
            "nodes": [
                {
                    "id": "script", "display_name": "script",
                    "operator": "python",
                    "config": {
                        "code": (
                            "import os\n"
                            "from pathlib import Path\n"
                            f"Path({str(marker)!r}).write_text("
                            "str(os.getpid()) + ' ' + str(os.getsid(0)))\n"
                            "print('py-ok')\n"
                        )
                    },
                }
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    attempt = next(row for row in body["attempts"] if row["node_id"] == "script")
    assert attempt["status"] == "success"
    assert attempt["operator"] == "python"
    assert attempt["log_path"] == f"logs/{dag_id}/{run_id}/{attempt['id']}.log"
    pid_text, sid_text = marker.read_text(encoding="utf-8").split()
    assert int(pid_text) != os.getpid()
    assert pid_text == sid_text
    content = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log").json()["content"]
    assert "py-ok" in content
    assert "started python" in content
    assert "running python: inline interpreter" in content
    assert "python exited with code 0: inline interpreter" in content


def test_python_rejects_a_file_and_a_failure_cancels_downstream(client, tmp_path):
    marker = tmp_path / "should-not-exist"
    dag_id = _version(
        client,
        "py-file",
        {
            "nodes": [
                {
                    "id": "file", "display_name": "file",
                    "operator": "python",
                    "config": {"path": "/etc/passwd", "code": "print(1)"},
                }
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    attempt = next(row for row in body["attempts"] if row["node_id"] == "file")
    log = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log").json()["content"]
    assert "inline source only" in log
    assert "root:" not in log

    dag_id = _version(
        client,
        "py-fail",
        {
            "nodes": [
                {"id": "bad", "display_name": "bad", "operator": "python", "config": {"code": "raise SystemExit(4)"}},
                {
                    "id": "later", "display_name": "later",
                    "operator": "bash",
                    "config": {"command": f"echo ran > {marker}"},
                },
            ],
            "edges": [{"source": "bad", "target": "later"}],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    by_node = {row["node_id"]: row["status"] for row in body["attempts"]}
    assert by_node["bad"] == "failed"
    assert by_node["later"] == "cancelled"
    assert marker.exists() is False


def test_python_cancel_kills_the_process_group(client, tmp_path):
    child_file = tmp_path / "child.pid"
    dag_id = _version(
        client,
        "py-cancel",
        {
            "nodes": [
                {
                    "id": "sleep", "display_name": "sleep",
                    "operator": "python",
                    "config": {
                        "code": (
                            "import pathlib, subprocess, time\n"
                            f"pathlib.Path({str(child_file)!r}).write_text('x')\n"
                            "child = subprocess.Popen(['sleep', '30'])\n"
                            f"pathlib.Path({str(child_file)!r}).write_text(str(child.pid))\n"
                            "time.sleep(30)\n"
                        ),
                        "timeout_seconds": 30,
                    },
                }
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    worker = threading.Thread(target=poll_once)
    worker.start()
    deadline = time.monotonic() + 8
    child_pid = None
    while time.monotonic() < deadline:
        text = child_file.read_text(encoding="utf-8") if child_file.exists() else ""
        if text.isdigit():
            child_pid = int(text)
            break
        time.sleep(0.05)
    else:
        worker.join(timeout=1)
        raise AssertionError("python child did not start")

    cancelled = client.post(f"/runs/{run_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    worker.join(timeout=8)
    assert worker.is_alive() is False
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "cancelled"
    row = next(item for item in body["attempts"] if item["node_id"] == "sleep")
    assert row["status"] == "cancelled"
    assert row["operator"] == "python"
    log = client.get(f"/runs/{run_id}/attempts/{row['id']}/log").json()["content"]
    assert "cancelled python" in log
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline and _alive(child_pid):
        time.sleep(0.05)
    assert _alive(child_pid) is False


def test_ssh_uses_host_key_and_hides_it(client, tmp_path):
    with _Sshd(tmp_path) as server:
        created = client.post(
            "/hosts",
            json={
                "name": "edge",
                "hostname": "127.0.0.1",
                "port": server.port,
                "username": server.username,
                "private_key": server.private_key,
                "password": "unused-secret",
            },
        )
        assert created.status_code == 201, created.text
        assert created.json()["has_private_key"] is True
        assert created.json()["has_password"] is True
        assert server.private_key not in created.text
        assert "unused-secret" not in created.text
        listed = client.get("/hosts")
        assert server.private_key not in listed.text
        assert "private_key_ciphertext" not in listed.text
        assert "unused-secret" not in listed.text

        with get_session_factory()() as session:
            row = session.scalars(select(Host)).one()
            assert row.private_key_ciphertext
            assert server.private_key not in row.private_key_ciphertext
            launch = open_ssh_launch(session, "edge")
        try:
            assert "unused-secret" not in repr(launch.__dict__)
            cells = []
            closure = launch._starter.__closure__
            if closure is not None:
                cells = [cell.cell_contents for cell in closure]
            assert server.private_key not in repr(cells)
            assert "unused-secret" not in repr(cells)
        finally:
            launch.close()

        marker = tmp_path / "from-ssh.txt"
        dag_id = _version(
            client,
            "ssh-ok",
            {
                "nodes": [
                    {
                        "id": "prep", "display_name": "prep",
                        "operator": "python",
                        "config": {
                            "code": (
                                "from pathlib import Path\n"
                                f"Path({str(marker)!r}).write_text('token')\n"
                            )
                        },
                    },
                    {
                        "id": "remote", "display_name": "remote",
                        "operator": "ssh",
                        "config": {
                            "host": "edge",
                            "command": f"grep -q token {marker} && echo ssh-ok",
                        },
                    },
                ],
                "edges": [{"source": "prep", "target": "remote"}],
            },
        )
        run_id = _trigger(client, dag_id)["id"]
        assert poll_once() == run_id
        body = client.get(f"/runs/{run_id}").json()
        assert body["status"] == "success", body
        by_node = {row["node_id"]: row for row in body["attempts"]}
        assert by_node["prep"]["operator"] == "python"
        assert by_node["remote"]["operator"] == "ssh"
        assert by_node["prep"]["status"] == "success"
        assert by_node["remote"]["status"] == "success"
        log = client.get(f"/runs/{run_id}/attempts/{by_node['remote']['id']}/log").json()
        assert log["log_path"] == f"logs/{dag_id}/{run_id}/{by_node['remote']['id']}.log"
        assert "ssh-ok" in log["content"]
        assert "started ssh" in log["content"]
        assert "ssh exited with code 0" in log["content"]
        assert server.private_key not in log["content"]
        assert "unused-secret" not in log["content"]


def test_ssh_failure_cancels_downstream(client, tmp_path):
    marker = tmp_path / "nope"
    with _Sshd(tmp_path) as server:
        _host(client, "edge", server)
        dag_id = _version(
            client,
            "ssh-fail",
            {
                "nodes": [
                    {"id": "bad", "display_name": "bad", "operator": "ssh", "config": {"host": "edge", "command": "exit 5"}},
                    {
                        "id": "later", "display_name": "later",
                        "operator": "python",
                        "config": {
                            "code": f"from pathlib import Path\nPath({str(marker)!r}).write_text('ran')\n"
                        },
                    },
                ],
                "edges": [{"source": "bad", "target": "later"}],
            },
        )
        run_id = _trigger(client, dag_id)["id"]
        assert poll_once() == run_id
        body = client.get(f"/runs/{run_id}").json()
        assert body["status"] == "failed"
        by_node = {row["node_id"]: row for row in body["attempts"]}
        assert by_node["bad"]["status"] == "failed"
        assert by_node["later"]["status"] == "cancelled"
        assert marker.exists() is False
        log = client.get(f"/runs/{run_id}/attempts/{by_node['bad']['id']}/log").json()["content"]
        assert "ssh exited with code 5" in log
        assert server.private_key not in log


def test_ssh_timeout_is_not_retried(client, tmp_path):
    with _Sshd(tmp_path) as server:
        _host(client, "edge", server)
        dag_id = _version(
            client,
            "ssh-timeout",
            {
                "nodes": [
                    {
                        "id": "slow",
                        "display_name": "slow",
                        "operator": "ssh",
                        "config": {
                            "host": "edge",
                            "command": "sleep 5",
                            "timeout_seconds": 1,
                            "max_retries": 3,
                        },
                    }
                ],
                "edges": [],
            },
        )
        run_id = _trigger(client, dag_id)["id"]
        assert poll_once() == run_id
        body = client.get(f"/runs/{run_id}").json()
        assert body["status"] == "failed", body
        rows = [row for row in body["attempts"] if row["node_id"] == "slow"]
        assert len(rows) == 1, rows
        assert rows[0]["status"] == "failed"
        log = client.get(f"/runs/{run_id}/attempts/{rows[0]['id']}/log").json()["content"]
        assert "ssh failed: timeout" in log
        assert server.private_key not in log


def test_ssh_cancel_kills_the_process_group(client, tmp_path):
    started = tmp_path / "ssh-started"
    marker = tmp_path / "ssh-finished"
    with _Sshd(tmp_path) as server:
        _host(client, "edge", server)
        dag_id = _version(
            client,
            "ssh-cancel",
            {
                "nodes": [
                    {
                        "id": "sleep", "display_name": "sleep",
                        "operator": "ssh",
                        "config": {
                            "host": "edge",
                            "command": f"echo up > {started}; sleep 30; echo done > {marker}",
                            "timeout_seconds": 30,
                        },
                    }
                ],
                "edges": [],
            },
        )
        run_id = _trigger(client, dag_id)["id"]
        worker = threading.Thread(target=poll_once)
        worker.start()
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if started.exists():
                break
            time.sleep(0.05)
        else:
            worker.join(timeout=1)
            raise AssertionError(f"ssh did not start: {server.log.read_text(encoding='utf-8')}")

        cancelled = client.post(f"/runs/{run_id}/cancel")
        assert cancelled.status_code == 200, cancelled.text
        worker.join(timeout=8)
        assert worker.is_alive() is False
        body = client.get(f"/runs/{run_id}").json()
        assert body["status"] == "cancelled"
        row = next(item for item in body["attempts"] if item["node_id"] == "sleep")
        assert row["status"] == "cancelled"
        log = client.get(f"/runs/{run_id}/attempts/{row['id']}/log").json()["content"]
        assert "cancelled ssh" in log
        assert marker.exists() is False
        assert server.private_key not in log


def test_ssh_password_is_decrypted_only_for_askpass(client, tmp_path, monkeypatch):
    password = "s3cret-ssh-pass"
    record = tmp_path / "askpass-record"
    bindir = tmp_path / "bin"
    bindir.mkdir()
    fake = bindir / "ssh"
    fake.write_text(
        "#!/usr/bin/env python3\n"
        "import hashlib, os, subprocess, sys\n"
        "from pathlib import Path\n"
        f"record = Path({str(record)!r})\n"
        "askpass = os.environ.get('SSH_ASKPASS')\n"
        "if not askpass:\n"
        "    record.write_text('no-askpass')\n"
        "    raise SystemExit(9)\n"
        "pw = subprocess.check_output([askpass], text=True)\n"
        "digest = hashlib.sha256(pw.encode()).hexdigest()\n"
        "record.write_text(digest + '\\n' + ' '.join(sys.argv))\n"
        "print('from-ssh')\n",
        encoding="utf-8",
    )
    fake.chmod(0o755)
    monkeypatch.setenv("PATH", str(bindir) + os.pathsep + os.environ.get("PATH", ""))

    created = client.post(
        "/hosts",
        json={
            "name": "ask",
            "hostname": "127.0.0.1",
            "port": 22,
            "username": "someone",
            "password": password,
        },
    )
    assert created.status_code == 201, created.text
    assert password not in created.text
    dag_id = _version(
        client,
        "ssh-pass",
        {
            "nodes": [
                {
                    "id": "remote", "display_name": "remote",
                    "operator": "ssh",
                    "config": {"host": "ask", "command": "echo hi"},
                }
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    attempt = next(row for row in body["attempts"] if row["node_id"] == "remote")
    content = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log").json()["content"]
    assert "from-ssh" in content
    assert password not in content
    recorded = record.read_text(encoding="utf-8")
    digest, argv = recorded.split("\n", 1)
    assert digest == hashlib.sha256(password.encode()).hexdigest()
    assert password not in argv
    assert "SSH_ASKPASS" not in content


def test_ssh_missing_host_and_credential(client):
    created = client.post(
        "/hosts",
        json={"name": "bare", "hostname": "127.0.0.1", "username": "someone"},
    )
    assert created.status_code == 201, created.text
    assert created.json()["has_password"] is False
    assert created.json()["has_private_key"] is False
    dag_id = _version(
        client,
        "ssh-missing",
        {
            "nodes": [
                {"id": "gone", "display_name": "gone", "operator": "ssh", "config": {"host": "missing", "command": "echo hi"}},
                {"id": "bare", "display_name": "bare", "operator": "ssh", "config": {"host": "bare", "command": "echo hi"}},
            ],
            "edges": [{"source": "gone", "target": "bare"}],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    by_node = {row["node_id"]: row for row in body["attempts"]}
    assert by_node["gone"]["status"] == "failed"
    assert by_node["bare"]["status"] == "cancelled"
    log = client.get(f"/runs/{run_id}/attempts/{by_node['gone']['id']}/log").json()["content"]
    assert "host not found" in log


def test_ssh_decrypt_failure_does_not_log_the_ciphertext(client):
    created = client.post(
        "/hosts",
        json={
            "name": "bad-secret",
            "hostname": "127.0.0.1",
            "password": "real-secret",
        },
    )
    assert created.status_code == 201, created.text
    with get_session_factory()() as session:
        row = session.scalars(select(Host).where(Host.name == "bad-secret")).one()
        row.password_ciphertext = "not-a-fernet-token"
        session.commit()
    dag_id = _version(
        client,
        "ssh-decrypt",
        {
            "nodes": [
                {
                    "id": "remote", "display_name": "remote",
                    "operator": "ssh",
                    "config": {"host": "bad-secret", "command": "echo hi"},
                }
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    attempt = next(row for row in body["attempts"] if row["node_id"] == "remote")
    assert attempt["status"] == "failed"
    log = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log").json()["content"]
    assert "credential decrypt failed" in log
    assert "not-a-fernet-token" not in log
    assert "real-secret" not in log


def test_duplicate_host_name(client):
    payload = {"name": "same-host", "hostname": "127.0.0.1"}
    assert client.post("/hosts", json=payload).status_code == 201
    assert client.post("/hosts", json=payload).status_code == 409


class _Sshd:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.port = 0
        self.username = getpass.getuser()
        self.private_key = ""
        self.log = root / "sshd.log"
        self._process: subprocess.Popen[str] | None = None
        self._log_handle = None

    def __enter__(self) -> "_Sshd":
        subprocess.check_call(
            ["ssh-keygen", "-t", "ed25519", "-N", "", "-q", "-f", str(self.root / "id_ed25519")]
        )
        subprocess.check_call(
            ["ssh-keygen", "-t", "ed25519", "-N", "", "-q", "-f", str(self.root / "ssh_host")]
        )
        self.private_key = (self.root / "id_ed25519").read_text(encoding="utf-8")
        authorized = self.root / "authorized_keys"
        authorized.write_text((self.root / "id_ed25519.pub").read_text(encoding="utf-8"), encoding="utf-8")
        authorized.chmod(0o600)
        self.port = _free_port()
        config = self.root / "sshd_config"
        config.write_text(
            "\n".join(
                [
                    f"Port {self.port}",
                    "ListenAddress 127.0.0.1",
                    f"HostKey {self.root / 'ssh_host'}",
                    f"PidFile {self.root / 'sshd.pid'}",
                    f"AuthorizedKeysFile {authorized}",
                    "PasswordAuthentication no",
                    "KbdInteractiveAuthentication no",
                    "PubkeyAuthentication yes",
                    "UsePAM no",
                    "StrictModes no",
                    "PermitRootLogin no",
                    f"AllowUsers {self.username}",
                    "Subsystem sftp internal-sftp",
                    "",
                ]
            ),
            encoding="utf-8",
        )
        self._log_handle = self.log.open("w", encoding="utf-8")
        self._process = subprocess.Popen(
            ["/usr/sbin/sshd", "-f", str(config), "-D", "-e"],
            stdout=self._log_handle,
            stderr=subprocess.STDOUT,
            text=True,
        )
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if self._process.poll() is not None:
                break
            if "Server listening" in self.log.read_text(encoding="utf-8"):
                return self
            time.sleep(0.05)
        detail = self.log.read_text(encoding="utf-8") if self.log.exists() else ""
        raise RuntimeError(f"sshd did not listen: {detail}")

    def __exit__(self, *_args) -> None:
        if self._process is not None and self._process.poll() is None:
            self._process.terminate()
            try:
                self._process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self._process.kill()
        if self._log_handle is not None:
            self._log_handle.close()


def _host(client, name: str, server: _Sshd) -> None:
    created = client.post(
        "/hosts",
        json={
            "name": name,
            "hostname": "127.0.0.1",
            "port": server.port,
            "username": server.username,
            "private_key": server.private_key,
        },
    )
    assert created.status_code == 201, created.text
    assert server.private_key not in created.text


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True
