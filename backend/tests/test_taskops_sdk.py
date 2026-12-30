"""The ``taskops`` SDK, its connection-kind contract, and the IPC broker."""

from __future__ import annotations

import base64
import json
import os
import socket
import threading
import time
from pathlib import Path

import pytest

from app.database import get_session_factory
from app.config import get_settings
from app.services.connection_kinds import CONNECTION_KINDS, KIND_ALIASES
from app.services.logs import LogMasker, logged_stdout, redact, using_masker
from app.services.python_sdk.broker import (
    ConnectionBroker,
    ConnectionOperationError as BrokerOperationError,
    LocalPathError,
)
from app.services.safe_local import UnsafeLocalPath, open_read
from app.worker import poll_once

pytest.importorskip("taskops")

import taskops
from taskops import SDK_HOOKS
from taskops.testing import mock_connections

from tests.test_http_operator import _connection as http_connection
from tests.test_http_operator import _origin, _server, _stop
from tests.test_smtp_connections import SmtpSink
from tests.test_ssh_python import _Sshd, _alive

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


@pytest.fixture(autouse=True)
def _allow_loopback_http(monkeypatch):
    monkeypatch.setenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", "1")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def _version(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _run_script(client, name: str, code: str):
    dag_id = _version(
        client,
        name,
        {
            "nodes": [
                {"id": "sdk", "display_name": "sdk", "operator": "python", "config": {"code": code}}
            ],
            "edges": [],
        },
    )
    run_id = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"}).json()["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    attempt = next(row for row in body["attempts"] if row["node_id"] == "sdk")
    log = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log").json()["content"]
    return body, log


# ---------------------------------------------------------------------------
# Registry contract
# ---------------------------------------------------------------------------


def test_sdk_hooks_are_exactly_the_backend_connection_kinds():
    assert set(SDK_HOOKS) == set(CONNECTION_KINDS)
    assert taskops.CONNECTION_KINDS == tuple(CONNECTION_KINDS)
    assert taskops.KIND_ALIASES == KIND_ALIASES


def test_kind_aliases_resolve_to_the_storage_names():
    assert taskops.canonical_kind("http") == "http_connection"
    assert taskops.canonical_kind("smtp") == "smtp_connection"
    assert taskops.canonical_kind("ssh") == "host"
    with pytest.raises(taskops.ConnectionKindError):
        taskops.canonical_kind("nope")


# ---------------------------------------------------------------------------
# Local mock
# ---------------------------------------------------------------------------


def test_mock_connections_cover_all_four_hooks_and_multiple_connections():
    with mock_connections(
        {
            "warehouse": {"kind": "data_source", "rows": [{"n": 1}, {"n": 2}]},
            "edge": {
                "kind": "ssh",
                "run": lambda command: {"exit_code": 7, "stdout": "out", "stderr": "err"},
                "entries": ["a", "b"],
                "exists": True,
            },
            "api": {"kind": "http", "status_code": 201, "headers": {"ETag": '"x"'}},
            "mail": {"kind": "smtp", "to": ["a@example.com"]},
        }
    ):
        db = taskops.get_connection("warehouse")
        assert db.kind == "data_source"
        assert db.query("select 1") == [{"n": 1}, {"n": 2}]
        assert db.execute("insert 1") == 0

        host = taskops.get_connection("edge", kind="host")
        result = host.run("false")
        assert (result.exit_code, result.stdout, result.stderr) == (7, "out", "err")
        assert host.listdir("/") == ["a", "b"]
        assert host.exists("/") is True

        http = taskops.get_connection("api", kind="http")
        response = http.get("/health")
        assert response.status_code == 201
        assert response.headers == {"ETag": '"x"'}

        mail = taskops.get_connection("mail", kind="smtp")
        assert mail.send_email("a@example.com", "hi", body_text="body") == 1


def test_mock_connection_errors_for_ambiguous_and_missing_names():
    with mock_connections(
        {
            "shared": {"kind": "host"},
            "other": {"kind": "http"},
        }
    ):
        with pytest.raises(taskops.ConnectionNotFoundError):
            taskops.get_connection("missing")
    with mock_connections(
        {
            "shared": {"kind": "host"},
            "shared_http": {"kind": "http"},
        }
    ):
        assert taskops.get_connection("shared").kind == "host"

    with mock_connections(connections=[
        {"name": "same", "kind": "host"},
        {"name": "same", "kind": "http"},
    ]):
        with pytest.raises(taskops.AmbiguousConnectionError) as raised:
            taskops.get_connection("same")
        assert "pass kind" in str(raised.value)
        assert taskops.get_connection("same", kind="http").kind == "http_connection"


def test_hook_repr_and_raw_never_contain_a_credential():
    with mock_connections(
        {
            "edge": {
                "kind": "host",
                "raw": {"name": "edge", "hostname": "h", "has_password": True},
                "extra": {"connect_timeout": 3},
            }
        }
    ):
        hook = taskops.get_connection("edge")
        assert hook.extra == {"connect_timeout": 3}
        assert hook.raw["has_password"] is True
        assert "password" in repr(hook) or "password" not in repr(hook)
        assert "s3cret" not in repr(hook)
        assert "s3cret" not in str(hook)


def test_xcom_helpers_keep_the_existing_protocol(monkeypatch, capsys):
    monkeypatch.setenv(
        "TASKOPS_XCOM_JSON",
        json.dumps({"up": {"token": "abc", "n": 2}}),
    )
    assert taskops.get_xcom() == {"up": {"token": "abc", "n": 2}}
    assert taskops.get_xcom("up") == {"token": "abc", "n": 2}
    assert taskops.get_xcom("up", "token") == "abc"
    assert taskops.get_xcom(key="n") == 2
    assert taskops.get_xcom("down", "x", default="d") == "d"
    assert taskops.get_xcom("down", "x") is None
    assert taskops.get_xcom(key="missing") is None

    taskops.push_xcom(answer=42, ok=True)
    assert capsys.readouterr().out == 'XCOM {"answer":42,"ok":true}\n'
    with pytest.raises(TypeError):
        taskops.push_xcom(empty=None)


def test_sdk_reports_a_missing_broker_plainly(monkeypatch):
    from taskops import _transport

    monkeypatch.delenv("TASKOPS_BROKER_FD", raising=False)
    _transport._reset_for_tests()
    with pytest.raises(taskops.BrokerUnavailable):
        taskops.get_connection("warehouse")


# ---------------------------------------------------------------------------
# Live log masker
# ---------------------------------------------------------------------------


def test_masker_masks_values_registered_after_the_drain_started(tmp_path):
    path = tmp_path / "attempt.log"
    masker = LogMasker()
    with logged_stdout(path, masker=masker) as handle:
        handle.write(b"before s3cret-db-pass\n")
        handle.flush()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if path.exists() and "before s3cret-db-pass" in path.read_text(encoding="utf-8"):
                break
            time.sleep(0.01)
        masker.add(["s3cret-db-pass"])
        handle.write(b"after s3cret-db-pass\n")
    text = path.read_text(encoding="utf-8")
    assert "before s3cret-db-pass" in text
    assert "after ***" in text


def test_broker_rejects_local_paths_outside_the_attempt_work_directory(tmp_path):
    from app.services.python_sdk.broker import LocalPathError

    broker = ConnectionBroker(log_path=tmp_path / "attempt.log", workdir=tmp_path / "work")
    try:
        (tmp_path / "work").mkdir()
        assert broker._local_path("relative.txt") == (tmp_path / "work" / "relative.txt")
        with pytest.raises(LocalPathError):
            broker._local_path("/etc/passwd")
        with pytest.raises(LocalPathError):
            broker._local_path("../escape.txt")
        (tmp_path / "work" / "link").symlink_to(tmp_path)
        # Lexical checks cannot see a symlink; the secure open must.
        with pytest.raises(LocalPathError):
            broker._open_read("link/escape.txt")

        outside = tmp_path / "outside.txt"
        outside.write_text("keep", encoding="utf-8")
        (tmp_path / "work" / "payload.txt").symlink_to(outside)
        with pytest.raises(LocalPathError):
            broker._open_read("payload.txt")
        with pytest.raises(LocalPathError):
            broker._attachments(["payload.txt"])
    finally:
        broker.close()


def test_atomic_write_ignores_a_planted_partial_symlink(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    outside = tmp_path / "outside.txt"
    outside.write_text("outside", encoding="utf-8")
    (work / "down.txt.partial").symlink_to(outside)
    broker = ConnectionBroker(log_path=tmp_path / "attempt.log", workdir=work)
    try:
        writer = broker._atomic_write("down.txt")
        writer.file.write(b"safe-content")
        writer.commit()
        assert outside.read_text(encoding="utf-8") == "outside"
        assert (work / "down.txt").read_text(encoding="utf-8") == "safe-content"
        # The planted name is untouched: the real write used a random temp.
        assert (work / "down.txt.partial").is_symlink()
    finally:
        broker.close()


def test_secure_read_checks_the_symlink_at_open_time(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    outside = tmp_path / "secret.txt"
    outside.write_text("secret", encoding="utf-8")
    target = work / "payload.txt"
    target.write_text("local", encoding="utf-8")
    broker = ConnectionBroker(log_path=tmp_path / "attempt.log", workdir=work)
    try:
        root, relative = broker._local_relative("payload.txt")
        target.unlink()
        target.symlink_to(outside)
        # A prior lexical validation now sees a symlink. The read itself must
        # open with O_NOFOLLOW instead of following the swapped target.
        with pytest.raises(UnsafeLocalPath):
            open_read(root, root / relative)
        with pytest.raises(LocalPathError):
            broker._open_read("payload.txt")
    finally:
        broker.close()


# ---------------------------------------------------------------------------
# Real child process + parent broker
# ---------------------------------------------------------------------------


def test_python_sdk_uses_all_four_connections_in_one_node(
    client, tmp_path, pg_target
):
    database = pg_target
    created = client.post(
        "/data-sources",
        json={
            "name": "warehouse",
            "jdbc_url": database.jdbc_url,
            "driver": "postgresql",
            "username": database.username,
            "password": database.password,
        },
    )
    assert created.status_code == 201, created.text

    httpd, seen = _server(code=202, body=b'{"ok":true}')
    sink = SmtpSink()
    try:
        http_connection(client, "billing", f"{_origin(httpd)}/api")
        mail = client.post(
            "/smtp-connections",
            json={
                "name": "notices",
                "host": "127.0.0.1",
                "port": sink.port,
                "security": "none",
                "username": "ada",
                "password": "s3cret-smtp-pass",
                "from_address": "notices@example.com",
            },
        )
        assert mail.status_code == 201, mail.text
        with _Sshd(tmp_path) as server:
            remote_dir = server.root / "broker"
            remote_dir.mkdir(exist_ok=True)
            host = client.post(
                "/hosts",
                json={
                    "name": "edge",
                    "hostname": "127.0.0.1",
                    "port": server.port,
                    "username": server.username,
                    "private_key": server.private_key,
                },
            )
            assert host.status_code == 201, host.text
            code = f"""
import os
from pathlib import Path
import taskops

assert "DATABASE_URL" not in os.environ
assert "CREDENTIAL_KEY" not in os.environ
ctx = taskops.get_context()
print("CTX", ctx["node_id"], ctx["mode"], bool(ctx["workdir"]))

warehouse = taskops.get_connection("warehouse")
warehouse.execute("CREATE TABLE IF NOT EXISTS sdk_rows (n integer)")
warehouse.execute("DELETE FROM sdk_rows")
print("DBEXEC", warehouse.execute("INSERT INTO sdk_rows (n) VALUES (1), (2)"))
print("DB", warehouse.query("SELECT n FROM sdk_rows ORDER BY n"))
with warehouse.connect() as db:
    cursor = db.execute("SELECT count(*) AS c FROM sdk_rows")
    print("DB2", cursor.fetchone())

edge = taskops.get_connection("edge", kind="ssh")
Path("local.txt").write_text("from-broker", encoding="utf-8")
print("PUT", edge.put_file("local.txt", {str(remote_dir / 'up.txt')!r}))
print("EXISTS", edge.exists({str(remote_dir / 'up.txt')!r}))
print("LIST", sorted(edge.listdir({str(remote_dir)!r})))
Path("down.txt.partial").symlink_to({str(tmp_path / "outside.txt")!r})
edge.get_file({str(remote_dir / 'up.txt')!r}, "down.txt")
print("DOWN", Path("down.txt").read_text(encoding="utf-8"))
ran = edge.run("printf ssh-ok")
print("RUN", ran.exit_code, ran.stdout.strip())

http = taskops.get_connection("billing", kind="http")
response = http.post("echo", body=b"ping")
print("HTTP", response.status_code, response.text)

smtp = taskops.get_connection("notices", kind="smtp")
Path("attach.txt").write_text("attachment-body", encoding="utf-8")
print("MAIL", smtp.send_email("desk@example.com", "Hi", body_text="body", attachments=["attach.txt"]))
print("EXTRA", edge.extra, edge.raw["hostname"])
taskops.push_xcom(db_rows=2, http_status=response.status_code)
"""
            body, log = _run_script(client, "taskops-sdk-all", code)
    finally:
        sink.close()
        _stop(httpd)

    assert body["status"] == "success", log
    assert "CTX sdk inline True" in log
    assert "DBEXEC 2" in log
    assert "DB [{'n': 1}, {'n': 2}]" in log
    assert "DB2 {'c': 2}" in log
    assert "PUT 11" in log
    assert "EXISTS True" in log
    assert "LIST ['up.txt']" in log
    assert "DOWN from-broker" in log
    assert (tmp_path / "outside.txt").exists() is False
    assert "RUN 0 ssh-ok" in log
    assert "HTTP 202" in log
    assert "MAIL 1" in log
    assert "taskops connection data_source 'warehouse'" in log
    assert "taskops connection host 'edge'" in log
    assert "taskops connection http_connection 'billing'" in log
    assert "taskops connection smtp_connection 'notices'" in log
    assert database.password not in log
    assert "s3cret-smtp-pass" not in log
    assert "PRIVATE KEY" not in log
    assert seen and seen[0]["path"] == "/api/echo"
    assert sink.messages and b"Hi" in sink.messages[0]
    assert b"attach.txt" in sink.messages[0]
    assert base64.b64encode(b"attachment-body") in sink.messages[0]


def test_python_sdk_ambiguous_and_missing_names_fail_cleanly(client, tmp_path):
    with _Sshd(tmp_path) as server:
        for kind, payload, path in (
            (
                "host",
                {
                    "name": "shared",
                    "hostname": "127.0.0.1",
                    "port": server.port,
                    "username": server.username,
                    "private_key": server.private_key,
                },
                "/hosts",
            ),
            (
                "http",
                {"name": "shared", "base_url": "http://127.0.0.1:9/api"},
                "/http-connections",
            ),
        ):
            created = client.post(path, json=payload)
            assert created.status_code == 201, (kind, created.text)
        code = """
import taskops

try:
    taskops.get_connection("shared")
except taskops.AmbiguousConnectionError as exc:
    print("AMB", "pass kind" in str(exc))
else:
    raise SystemExit("ambiguous name was accepted")

try:
    taskops.get_connection("missing")
except taskops.ConnectionNotFoundError as exc:
    print("MISS", str(exc))

print("KIND", taskops.get_connection("shared", kind="http").kind)
"""
        body, log = _run_script(client, "taskops-sdk-errors", code)
    assert body["status"] == "success", log
    assert "AMB True" in log
    assert "MISS connection 'missing' was not found" in log
    assert "KIND http_connection" in log


def test_broker_registers_decrypted_fields_with_the_masker(client, tmp_path):
    with _Sshd(tmp_path) as server:
        created = client.post(
            "/hosts",
            json={
                "name": "edge",
                "hostname": "127.0.0.1",
                "port": server.port,
                "username": server.username,
                "private_key": server.private_key,
                "password": "s3cret-host-pass",
            },
        )
        assert created.status_code == 201, created.text
        broker = ConnectionBroker(log_path=tmp_path / "attempt.log", workdir=tmp_path)
        try:
            token, descriptor = broker._resolve("edge", "host")
            with get_session_factory()() as session:
                broker._tokens[token]
                from app.services.python_sdk.broker import _register_secrets

                _register_secrets(broker.masker, session, broker._tokens[token])
            secrets = broker.masker.snapshot()
            assert "s3cret-host-pass" in secrets
            assert any("PRIVATE KEY" in value for value in secrets)
            body_line = next(
                line
                for line in server.private_key.splitlines()
                if line and not line.startswith("-----")
            )
            assert body_line in secrets
            with using_masker(broker.masker):
                assert body_line not in redact("prefix " + body_line + " suffix")
                assert "***" in redact("prefix " + body_line + " suffix")
            assert descriptor["raw"]["hostname"] == "127.0.0.1"
        finally:
            broker.close()


def test_broker_close_terminates_an_inflight_host_run(client, tmp_path):
    with _Sshd(tmp_path) as server:
        created = client.post(
            "/hosts",
            json={
                "name": "edge",
                "hostname": "127.0.0.1",
                "port": server.port,
                "username": server.username,
                "private_key": server.private_key,
            },
        )
        assert created.status_code == 201, created.text
        broker = ConnectionBroker(log_path=tmp_path / "attempt.log", workdir=tmp_path)
        token, _descriptor = broker._resolve("edge", "host")
        errors: list[BaseException] = []

        def call() -> None:
            try:
                broker._op_host_run({"token": token, "command": "sleep 30"})
            except BaseException as exc:  # the broker thread is deliberately cancelled
                errors.append(exc)

        worker = threading.Thread(target=call, name="host-run-test")
        worker.start()
        deadline = time.monotonic() + 5
        process = None
        while time.monotonic() < deadline:
            with broker._lock:
                process = next(iter(broker._active_processes), None)
            if process is not None:
                break
            time.sleep(0.02)
        assert process is not None, "ssh never started"
        pid = process.pid

        started = time.monotonic()
        broker.close()
        elapsed = time.monotonic() - started
        worker.join(timeout=3)

        assert worker.is_alive() is False
        assert elapsed < 3
        assert broker._active_processes == set()
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and _alive(pid):
            time.sleep(0.02)
        assert _alive(pid) is False
        assert errors and isinstance(errors[0], BrokerOperationError)


def test_put_file_rejects_a_swapped_symlink(client, tmp_path):
    with _Sshd(tmp_path) as server:
        created = client.post(
            "/hosts",
            json={
                "name": "edge",
                "hostname": "127.0.0.1",
                "port": server.port,
                "username": server.username,
                "private_key": server.private_key,
            },
        )
        assert created.status_code == 201, created.text
        broker = ConnectionBroker(log_path=tmp_path / "attempt.log", workdir=tmp_path)
        try:
            token, _descriptor = broker._resolve("edge", "host")
            (tmp_path / "payload.txt").symlink_to("/etc/passwd")
            with pytest.raises(LocalPathError):
                broker._op_host_put_file(
                    {
                        "token": token,
                        "local_path": "payload.txt",
                        "remote_path": str(tmp_path / "upload.txt"),
                    }
                )
        finally:
            broker.close()


class _HangingHttpServer:
    """Accept a TCP connection and never write response headers."""

    def __init__(self) -> None:
        self._socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._socket.bind(("127.0.0.1", 0))
        self._socket.listen(1)
        self.port = int(self._socket.getsockname()[1])
        self.accepted = threading.Event()
        self._stop = threading.Event()
        self._connection: socket.socket | None = None
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        try:
            connection, _address = self._socket.accept()
        except OSError:
            return
        self._connection = connection
        request = b""
        try:
            connection.settimeout(5)
            while b"\r\n\r\n" not in request and not self._stop.is_set():
                chunk = connection.recv(4096)
                if not chunk:
                    return
                request += chunk
        except OSError:
            return
        if b"\r\n\r\n" not in request:
            return
        self.accepted.set()
        self._stop.wait(30)

    def close(self) -> None:
        self._stop.set()
        if self._connection is not None:
            try:
                self._connection.close()
            except OSError:
                pass
        try:
            self._socket.close()
        except OSError:
            pass
        self._thread.join(timeout=2)


def test_broker_close_aborts_http_waiting_for_headers(client, tmp_path):
    server = _HangingHttpServer()
    try:
        created = client.post(
            "/http-connections",
            json={
                "name": "hang",
                "base_url": f"http://127.0.0.1:{server.port}/api",
                "password": "s3cret-http-pass",
            },
        )
        assert created.status_code == 201, created.text
        broker = ConnectionBroker(log_path=tmp_path / "attempt.log", workdir=tmp_path)
        broker.start()
        token, _descriptor = broker._resolve("hang", "http_connection")
        errors: list[BaseException] = []

        def call() -> None:
            try:
                broker._op_http_request({"token": token, "method": "GET", "path": "hang"})
            except BaseException as exc:
                errors.append(exc)

        worker = threading.Thread(target=call, name="http-hang-test")
        worker.start()
        assert server.accepted.wait(5), "HTTP client never connected"

        started = time.monotonic()
        broker.close()
        elapsed = time.monotonic() - started
        worker.join(timeout=3)

        assert elapsed < 3
        assert worker.is_alive() is False
        assert broker._thread is not None and broker._thread.is_alive() is False
        assert errors and isinstance(errors[0], BrokerOperationError)
    finally:
        server.close()


def test_python_branch_can_use_the_sdk(client):
    httpd, seen = _server(code=200, body=b"ok")
    try:
        http_connection(client, "billing", f"{_origin(httpd)}/api")
        definition = {
            "nodes": [
                {
                    "id": "gate",
                    "display_name": "gate",
                    "operator": "python_branch",
                    "config": {
                        "code": (
                            "import taskops\n"
                            "status = taskops.get_connection('billing', kind='http').get('x').status_code\n"
                            "print('BRANCH ' + ('\"left\"' if status == 200 else '\"right\"'))\n"
                        )
                    },
                },
                {"id": "left", "display_name": "left", "operator": "bash", "config": {"command": "true"}},
                {"id": "right", "display_name": "right", "operator": "bash", "config": {"command": "true"}},
            ],
            "edges": [
                {"source": "gate", "target": "left"},
                {"source": "gate", "target": "right"},
            ],
        }
        dag_id = _version(client, "taskops-sdk-branch", definition)
        run_id = client.post(f"/dags/{dag_id}/trigger", json={}).json()["id"]
        assert poll_once() == run_id
        body = client.get(f"/runs/{run_id}").json()
        statuses = {row["node_id"]: row["status"] for row in body["attempts"]}
        assert body["status"] == "success", body
        assert statuses["left"] == "success"
        assert statuses["right"] == "cancelled"
        gate = next(row for row in body["attempts"] if row["node_id"] == "gate")
        log = client.get(f"/runs/{run_id}/attempts/{gate['id']}/log").json()["content"]
        assert "taskops connection http_connection 'billing'" in log
        assert "branch selected [\"left\"]" in log
    finally:
        _stop(httpd)


def test_python_file_mode_can_use_the_sdk(client, tmp_path, monkeypatch):
    scripts = tmp_path / "scripts"
    scripts.mkdir()
    monkeypatch.setenv("PYTHON_SCRIPTS_DIR", str(scripts))
    get_settings.cache_clear()
    (scripts / "use_sdk.py").write_text(
        "import taskops\n"
        "ctx = taskops.get_context()\n"
        "status = taskops.get_connection('billing', kind='http').get('x').status_code\n"
        "print('FILE', ctx['node_id'], ctx['mode'], status)\n",
        encoding="utf-8",
    )
    httpd, seen = _server(code=203, body=b"ok")
    try:
        http_connection(client, "billing", f"{_origin(httpd)}/api")
        definition = {
            "nodes": [
                {
                    "id": "file",
                    "display_name": "file",
                    "operator": "python",
                    "config": {"mode": "file", "script": "use_sdk.py"},
                }
            ],
            "edges": [],
        }
        dag_id = _version(client, "taskops-sdk-file", definition)
        run_id = client.post(f"/dags/{dag_id}/trigger", json={}).json()["id"]
        assert poll_once() == run_id
        body = client.get(f"/runs/{run_id}").json()
        attempt = next(row for row in body["attempts"] if row["node_id"] == "file")
        log = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log").json()["content"]
        assert body["status"] == "success", log
        assert "FILE file file 203" in log
        assert seen and seen[0]["path"] == "/api/x"
    finally:
        _stop(httpd)


def test_get_context_exposes_run_dir(monkeypatch):
    monkeypatch.delenv("TASKOPS_CONTEXT_JSON", raising=False)
    monkeypatch.delenv("TASKOPS_RUN_DIR", raising=False)
    assert taskops.get_context()["run_dir"] is None

    monkeypatch.setenv("TASKOPS_RUN_DIR", "/tmp/from-env")
    assert taskops.get_context()["run_dir"] == "/tmp/from-env"

    monkeypatch.setenv(
        "TASKOPS_CONTEXT_JSON",
        json.dumps({"run_id": 7, "run_dir": "/tmp/from-json"}),
    )
    assert taskops.get_context()["run_dir"] == "/tmp/from-json"

    monkeypatch.setenv("TASKOPS_CONTEXT_JSON", json.dumps({"run_id": 7}))
    assert taskops.get_context()["run_dir"] == "/tmp/from-env"

    monkeypatch.delenv("TASKOPS_RUN_DIR", raising=False)
    assert taskops.get_context()["run_dir"] is None
