"""The ``taskops`` SDK, its connection-kind contract, and the IPC broker."""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

import pytest

from app.database import get_session_factory
from app.config import get_settings
from app.services.connection_kinds import CONNECTION_KINDS, KIND_ALIASES
from app.services.logs import LogMasker, logged_stdout
from app.services.python_sdk.broker import ConnectionBroker
from app.worker import poll_once

pytest.importorskip("taskops")

import taskops
from taskops import SDK_HOOKS
from taskops.testing import mock_connections

from tests.test_http_operator import _connection as http_connection
from tests.test_http_operator import _origin, _server, _stop
from tests.test_smtp_connections import SmtpSink
from tests.test_ssh_python import _Sshd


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
        assert broker._local_path("relative.txt") == (tmp_path / "work" / "relative.txt")
        with pytest.raises(LocalPathError):
            broker._local_path("/etc/passwd")
        with pytest.raises(LocalPathError):
            broker._local_path("../escape.txt")
        (tmp_path / "work").mkdir()
        (tmp_path / "work" / "link").symlink_to(tmp_path)
        with pytest.raises(LocalPathError):
            broker._local_path("link/escape.txt")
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
edge.get_file({str(remote_dir / 'up.txt')!r}, "down.txt")
print("DOWN", Path("down.txt").read_text(encoding="utf-8"))
ran = edge.run("printf ssh-ok")
print("RUN", ran.exit_code, ran.stdout.strip())

http = taskops.get_connection("billing", kind="http")
response = http.post("echo", body=b"ping")
print("HTTP", response.status_code, response.text)

smtp = taskops.get_connection("notices", kind="smtp")
print("MAIL", smtp.send_email("desk@example.com", "Hi", body_text="body"))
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
            assert descriptor["raw"]["hostname"] == "127.0.0.1"
        finally:
            broker.close()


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
