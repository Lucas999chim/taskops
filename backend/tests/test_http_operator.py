from __future__ import annotations

import base64
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.database import get_session_factory
from app.models.http_connection import HttpConnection
from app.services.logs import log_message
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

_PASSWORD = "s3cret-http-pass"
_BODY = b"response-marker-9f3"


@pytest.fixture(autouse=True)
def _allow_loopback_targets(monkeypatch):
    """The suite's HTTP servers listen on 127.0.0.1; default the guard off here.

    The SSRF regression tests delete this variable again to exercise the
    production default.
    """
    monkeypatch.setenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", "1")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def _server(*, code: int = 201, body: bytes = _BODY, delay: float = 0) -> tuple[ThreadingHTTPServer, list[dict]]:
    seen: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def _take(self) -> None:
            payload = _read_body(self)
            seen.append(
                {
                    "method": self.command,
                    "path": self.path,
                    "authorization": self.headers.get("Authorization"),
                    "content_type": self.headers.get("Content-Type"),
                    "headers": {key.lower(): value for key, value in self.headers.items()},
                    "body": payload,
                }
            )
            if delay:
                time.sleep(delay)
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("ETag", '"a"')
            self.send_header("Set-Cookie", "session=secret")
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                return

        do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _take

        def log_message(self, fmt: str, *args: object) -> None:
            return

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    return httpd, seen


def _read_body(handler: BaseHTTPRequestHandler) -> bytes:
    length = handler.headers.get("Content-Length")
    if length is not None:
        return handler.rfile.read(int(length))
    if "chunked" not in handler.headers.get("Transfer-Encoding", "").lower():
        return b""
    chunks: list[bytes] = []
    while True:
        line = handler.rfile.readline()
        size = int(line.split(b";", 1)[0], 16)
        if size == 0:
            handler.rfile.readline()
            return b"".join(chunks)
        chunks.append(handler.rfile.read(size))
        handler.rfile.read(2)


def _stop(httpd: ThreadingHTTPServer) -> None:
    httpd.shutdown()
    httpd.server_close()


def _origin(httpd: ThreadingHTTPServer) -> str:
    host, port = httpd.server_address[:2]
    return f"http://{host}:{port}"


def _connection(client, name: str, base_url: str, **fields: object) -> None:
    created = client.post(
        "/http-connections",
        json={"name": name, "base_url": base_url, "password": _PASSWORD, "username": "etl", **fields},
    )
    assert created.status_code == 201, created.text
    assert _PASSWORD not in created.text


def _publish(client, name: str, nodes: list[dict], edges: list[dict] | None = None) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": {"nodes": nodes, "edges": [] if edges is None else edges}},
    )
    assert version.status_code == 201, version.text
    return dag_id


def _http_node(config: dict, *, node_id: str = "call", inputs: list[dict] | None = None,
               publish: bool = False) -> dict:
    node = {"id": node_id, "display_name": node_id, "operator": "http", "config": config}
    if publish:
        # The XCom endpoint reads attempt_xcom, so a test that reads the
        # response file's published values needs the flag on.
        node["pass_output_to_downstream"] = True
    if inputs is not None:
        node["inputs"] = inputs
    return node


def _keep(monkeypatch) -> None:
    return None


def _run(client, dag_id: int, inputs: dict | None = None) -> dict:
    queued = client.post(f"/dags/{dag_id}/trigger", json={} if inputs is None else {"inputs": inputs})
    assert queued.status_code == 201, queued.text
    run_id = queued.json()["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}")
    assert body.status_code == 200, body.text
    return body.json()


def _attempt(body: dict, node_id: str = "call") -> dict:
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _log(client, run_id: int, attempt_id: int) -> tuple[str, list[str]]:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    content = response.json()["content"]
    return content, [log_message(line) for line in content.splitlines()]


def _xcom(client, run_id: int, attempt_id: int) -> dict:
    response = client.get(f"/runs/{run_id}/xcom")
    assert response.status_code == 200, response.text
    match = next(row for row in response.json()["attempts"] if row["attempt_id"] == attempt_id)
    assert match["xcom"]["status"] == "ok", match["xcom"]
    return match["xcom"]["values"]


def _directory(dag_id: int, run_id: int) -> Path:
    return get_settings().operator_workdir_path() / "files" / str(dag_id) / str(run_id)


def _files(dag_id: int, run_id: int) -> list[Path]:
    root = _directory(dag_id, run_id)
    if not root.exists():
        return []
    # Reserved .taskops-* metadata (artifact manifest and its lock) is not an artifact.
    return sorted(
        path
        for path in root.iterdir()
        if path.is_file() and not path.name.startswith(".taskops-")
    )


def _token() -> str:
    return base64.b64encode(f"etl:{_PASSWORD}".encode()).decode("ascii")


def _hidden(text: str) -> None:
    assert _PASSWORD not in text
    assert _token() not in text
    assert f"Basic {_token()}" not in text
    assert "Authorization" not in text


def test_text_body_is_sent_and_the_response_is_a_file(client, monkeypatch):
    _keep(monkeypatch)
    httpd, seen = _server()
    try:
        origin = _origin(httpd)
        _connection(client, "billing", f"{origin}/api")
        dag_id = _publish(
            client,
            "http-text",
            [
                _http_node(
                    {
                        "http_connection": "billing",
                        "method": "POST",
                        "path": "orders",
                        "headers": [{"name": "Accept", "value": "text/csv"}],
                        "body_source": "text",
                        "body": "hello, world",
                    },
                    publish=True,
                )
            ],
        )
        body = _run(client, dag_id)
    finally:
        _stop(httpd)
    assert body["status"] == "success"
    attempt = _attempt(body)
    content, messages = _log(client, body["id"], attempt["id"])
    assert "started http" in messages
    assert any(message.startswith("running http: POST ") and "/api/orders" in message for message in messages)
    assert any(message.startswith("http exited with code 0:") for message in messages)
    assert "acquired connection slot" in content
    _hidden(content)
    _hidden(json.dumps(body))
    name = f"http-{attempt['id']}.body"
    values = _xcom(client, body["id"], attempt["id"])
    assert values["output_path"] == name
    assert values["status_code"] == 201
    assert json.loads(values["headers"]) == {
        "content-type": "application/json",
        "content-length": str(len(_BODY)),
        "etag": '"a"',
    }
    assert "set-cookie" not in values["headers"]
    assert _BODY.decode() not in json.dumps(values)
    published = _files(dag_id, body["id"])
    assert [path.name for path in published] == [name]
    assert published[0].read_bytes() == _BODY
    assert seen[0]["method"] == "POST"
    assert seen[0]["path"] == "/api/orders"
    assert seen[0]["body"] == b"hello, world"
    assert seen[0]["content_type"] is None
    assert seen[0]["headers"]["accept"] == "text/csv"
    assert seen[0]["authorization"] == f"Basic {_token()}"
    _hidden(client.get(f"/runs/{body['id']}/xcom").text)


def test_file_body_is_the_upstream_file(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    client.post(
        "/data-sources",
        json={
            "name": "warehouse",
            "jdbc_url": database.jdbc_url,
            "driver": "postgresql",
            "username": database.username,
            "password": database.password,
        },
    )
    httpd, seen = _server()
    try:
        _connection(client, "billing-file", f"{_origin(httpd)}/api")
        dag_id = _publish(
            client,
            "http-file",
            [
                {
                    "id": "export",
                    "display_name": "export",
                    "operator": "sql_export",
                    "pass_output_to_downstream": True,
                    "config": {
                        "data_source": "warehouse",
                        "format": "csv",
                        "sql": "SELECT 'payload-line' AS body",
                    },
                },
                _http_node(
                    {
                        "http_connection": "billing-file",
                        "method": "PUT",
                        "path": "/upload",
                        "body_source": "file",
                        "body_file": "{{ xcom.export.output_path }}",
                    },
                    node_id="call",
                    publish=True,
                ),
            ],
            [{"source": "export", "target": "call"}],
        )
        body = _run(client, dag_id)
    finally:
        _stop(httpd)
    assert body["status"] == "success"
    export = _attempt(body, "export")
    call = _attempt(body, "call")
    source = _directory(dag_id, body["id"]) / "export.csv"
    assert seen[0]["path"] == "/upload"
    assert seen[0]["body"] == source.read_bytes()
    assert b"payload-line" in seen[0]["body"]
    assert seen[0]["content_type"] is None
    assert _xcom(client, body["id"], call["id"])["output_path"] == f"http-{call['id']}.body"


def test_missing_file_and_escape_fail_before_the_request(client, monkeypatch):
    _keep(monkeypatch)
    httpd, seen = _server()
    try:
        _connection(client, "billing-miss", f"{_origin(httpd)}/api")
        missing = _publish(
            client,
            "http-missing-file",
            [
                _http_node(
                    {
                        "http_connection": "billing-miss",
                        "method": "POST",
                        "path": "/upload",
                        "body_source": "file",
                        "body_file": "missing.bin",
                    }
                )
            ],
        )
        escaped = _publish(
            client,
            "http-escape",
            [
                _http_node(
                    {
                        "http_connection": "billing-miss",
                        "method": "POST",
                        "path": "/upload",
                        "body_source": "file",
                        "body_file": "../secret",
                    }
                )
            ],
        )
        missing_body = _run(client, missing)
        escaped_body = _run(client, escaped)
    finally:
        _stop(httpd)
    assert seen == []
    for dag_id, body, reason in (
        (missing, missing_body, "file is missing"),
        (escaped, escaped_body, "path escapes the run directory"),
    ):
        assert body["status"] == "failed"
        attempt = _attempt(body)
        _content, messages = _log(client, body["id"], attempt["id"])
        assert f"http failed: {reason}" in messages
        assert not any("exited" in message for message in messages)
        assert not any(
            path.name.endswith(".body") or path.name.endswith(".partial") for path in _files(dag_id, body["id"])
        )


def test_absolute_path_is_not_joined_and_the_query_stays_out_of_the_log(client, monkeypatch):
    _keep(monkeypatch)
    httpd, seen = _server(code=200)
    try:
        origin = _origin(httpd)
        _connection(client, "unsigned", f"{origin}/api")
        dag_id = _publish(
            client,
            "http-absolute",
            [
                _http_node(
                    {
                        "http_connection": "unsigned",
                        "method": "PUT",
                        "path": f"{origin}/upload?sig=s3cret-query",
                        "body_source": "text",
                        "body": "signed",
                    }
                )
            ],
        )
        body = _run(client, dag_id)
    finally:
        _stop(httpd)
    assert body["status"] == "success"
    assert seen[0]["path"] == "/upload?sig=s3cret-query"
    assert seen[0]["body"] == b"signed"
    assert seen[0]["authorization"] == f"Basic {_token()}"
    content, messages = _log(client, body["id"], _attempt(body)["id"])
    assert any("/upload?…" in message for message in messages)
    assert "s3cret-query" not in content
    assert "/api/upload" not in content
    _hidden(content)


def test_status_outside_the_default_set_is_not_published(client, monkeypatch):
    _keep(monkeypatch)
    httpd, seen = _server(code=500, body=b"SHOULD-NOT-BE-IN-THE-LOG")
    try:
        _connection(client, "billing-500", f"{_origin(httpd)}/api")
        dag_id = _publish(
            client,
            "http-status",
            [_http_node({"http_connection": "billing-500", "path": "/orders", "body": "x"})],
        )
        body = _run(client, dag_id)
    finally:
        _stop(httpd)
    assert body["status"] == "failed"
    attempt = _attempt(body)
    content, messages = _log(client, body["id"], attempt["id"])
    assert "started http" in messages
    assert any(message.startswith("running http:") for message in messages)
    assert "http exited with code 1: unexpected status 500" in messages
    assert "SHOULD-NOT-BE-IN-THE-LOG" not in content
    assert seen[0]["path"] == "/orders"
    assert not any(path.name.endswith(".body") or path.name.endswith(".partial") for path in _files(dag_id, body["id"]))
    xcom = client.get(f"/runs/{body['id']}/xcom").text
    assert "SHOULD-NOT-BE-IN-THE-LOG" not in xcom
    assert "output_path" not in xcom


def test_missing_connection_is_refused(client, monkeypatch):
    _keep(monkeypatch)
    dag_id = _publish(client, "http-missing", [_http_node({"path": "/orders"})])
    body = _run(client, dag_id)
    assert body["status"] == "failed"
    _content, messages = _log(client, body["id"], _attempt(body)["id"])
    assert "http failed: http connection is required" in messages
    assert not any("exited" in message for message in messages)
    assert _files(dag_id, body["id"]) == []


def test_credential_failure_hides_the_password(client, monkeypatch):
    _keep(monkeypatch)
    httpd, seen = _server()
    try:
        _connection(client, "locked", f"{_origin(httpd)}/api")
        with get_session_factory()() as session:
            row = session.scalar(select(HttpConnection).where(HttpConnection.name == "locked"))
            assert row is not None
            row.password_ciphertext = "not-a-fernet-token"
            session.commit()
        dag_id = _publish(client, "http-locked", [_http_node({"http_connection": "locked", "path": "/orders"})])
        body = _run(client, dag_id)
    finally:
        _stop(httpd)
    assert seen == []
    assert body["status"] == "failed"
    content, messages = _log(client, body["id"], _attempt(body)["id"])
    assert "http failed: credential decrypt failed" in messages
    assert not any("exited" in message for message in messages)
    _hidden(content)
    assert "not-a-fernet-token" not in content


def test_timeout_publishes_no_file(client, monkeypatch):
    _keep(monkeypatch)
    httpd, _seen = _server(delay=3)
    try:
        _connection(client, "slow", f"{_origin(httpd)}/api")
        dag_id = _publish(
            client,
            "http-timeout",
            [_http_node({"http_connection": "slow", "path": "/orders", "timeout_seconds": 1, "body": "wait"})],
        )
        body = _run(client, dag_id)
    finally:
        _stop(httpd)
    assert body["status"] == "failed"
    content, messages = _log(client, body["id"], _attempt(body)["id"])
    assert "http exited with code 1: connection timed out" in messages
    _hidden(content)
    assert not any(path.name.endswith(".body") or path.name.endswith(".partial") for path in _files(dag_id, body["id"]))


def test_placeholders_expand_and_the_connection_name_stays_literal(client, monkeypatch):
    _keep(monkeypatch)
    httpd, seen = _server()
    try:
        origin = _origin(httpd)
        name = "api-{{ input.region }}"
        _connection(client, name, f"{origin}/api")
        dag_id = _publish(
            client,
            "http-placeholders",
            [
                {
                    "id": "start",
                    "operator": "start",
                    "display_name": "Start",
                    "config": {},
                    "inputs": [
                        {"name": "region", "type": "string", "required": True},
                        {"name": "who", "type": "string", "required": True},
                        {"name": "header_name", "type": "string", "required": True},
                        {"name": "header_value", "type": "string", "required": True},
                    ],
                },
                _http_node(
                    {
                        "http_connection": name,
                        "method": "POST",
                        "path": "/{{ input.region }}",
                        "body": "hello {{ input.who }}",
                        "headers": [
                            {"name": "{{ input.header_name }}", "value": "{{ input.header_value }}"}
                        ],
                    }
                ),
            ],
            [{"source": "start", "target": "call"}],
        )
        body = _run(
            client,
            dag_id,
            {"region": "eu", "who": "ada", "header_name": "X-Trace", "header_value": "eu-mark"},
        )
    finally:
        _stop(httpd)
    assert body["status"] == "success", body
    assert seen[0]["path"] == "/eu"
    assert seen[0]["body"] == b"hello ada"
    assert seen[0]["headers"]["x-trace"] == "eu-mark"
    content, _messages = _log(client, body["id"], _attempt(body)["id"])
    _hidden(content)


def test_dry_run_does_not_call_the_server(client):
    httpd, seen = _server()
    try:
        _connection(client, "dry", f"{_origin(httpd)}/api")
        dag_id = _publish(client, "http-dry", [_http_node({"http_connection": "dry", "path": "/orders"})])
        response = client.post(f"/dags/{dag_id}/dry-run", json={})
        assert response.status_code == 201, response.text
        run_id = response.json()["id"]
        body = client.get(f"/runs/{run_id}").json()
    finally:
        _stop(httpd)
    assert seen == []
    assert body["status"] == "success"
    content, _messages = _log(client, run_id, _attempt(body)["id"])
    assert "dry-run: http checked; not executed" in content
    _hidden(content)



def test_absolute_url_on_the_base_origin_is_allowed_with_auth(client, monkeypatch):
    _keep(monkeypatch)
    httpd, seen = _server()
    try:
        origin = _origin(httpd)
        _connection(client, "billing-abs", f"{origin}/api")
        dag_id = _publish(
            client,
            "http-abs-auth",
            [_http_node({"http_connection": "billing-abs", "method": "GET", "path": f"{origin}/api/orders"})],
        )
        body = _run(client, dag_id)
    finally:
        _stop(httpd)
    assert body["status"] == "success", body
    assert seen[0]["path"] == "/api/orders"
    assert seen[0]["authorization"] == f"Basic {_token()}"


def test_absolute_url_on_another_origin_is_refused_with_auth(client, monkeypatch):
    _keep(monkeypatch)
    httpd, seen = _server()
    other, other_seen = _server()
    try:
        _connection(client, "billing-cross", f"{_origin(httpd)}/api")
        dag_id = _publish(
            client,
            "http-cross-auth",
            [_http_node({"http_connection": "billing-cross", "method": "GET", "path": f"{_origin(other)}/steal"})],
        )
        body = _run(client, dag_id)
    finally:
        _stop(httpd)
        _stop(other)
    assert body["status"] == "failed", body
    attempt = _attempt(body)
    content, messages = _log(client, body["id"], attempt["id"])
    assert "http failed: path must stay on the base origin" in messages
    assert seen == []
    assert other_seen == []
    _hidden(content)


def test_absolute_url_on_another_origin_is_allowed_without_auth(client, monkeypatch):
    _keep(monkeypatch)
    httpd, seen = _server()
    other, other_seen = _server()
    try:
        created = client.post(
            "/http-connections",
            json={"name": "billing-open", "base_url": f"{_origin(httpd)}/api"},
        )
        assert created.status_code == 201, created.text
        dag_id = _publish(
            client,
            "http-cross-open",
            [_http_node({"http_connection": "billing-open", "method": "GET", "path": f"{_origin(other)}/free"})],
        )
        body = _run(client, dag_id)
    finally:
        _stop(httpd)
        _stop(other)
    assert body["status"] == "success", body
    assert seen == []
    assert other_seen[0]["path"] == "/free"
    assert other_seen[0]["authorization"] is None


def test_a_leading_space_cannot_send_auth_to_another_origin(client, monkeypatch):
    _keep(monkeypatch)
    httpd, seen = _server()
    other, other_seen = _server()
    try:
        _connection(client, "billing-smuggle", f"{_origin(httpd)}/api")
        cross = _origin(other).replace("http://", "")
        dag_id = _publish(
            client,
            "http-smuggle",
            [_http_node({"http_connection": "billing-smuggle", "method": "GET", "path": f" //{cross}/steal"})],
        )
        body = _run(client, dag_id)
    finally:
        _stop(httpd)
        _stop(other)
    assert body["status"] == "failed", body
    attempt = _attempt(body)
    content, messages = _log(client, body["id"], attempt["id"])
    assert "http failed: path is not an http(s) URL" in messages
    assert seen == []
    assert other_seen == []
    _hidden(content)


def test_a_private_target_is_refused_by_default(client, monkeypatch):
    httpd, seen = _server()
    try:
        _connection(client, "internal-api", _origin(httpd))
        dag_id = _publish(
            client,
            "http-ssrf-private",
            [_http_node({"http_connection": "internal-api", "path": "/hook"})],
        )
        monkeypatch.delenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", raising=False)
        get_settings.cache_clear()
        body = _run(client, dag_id)
        attempt = _attempt(body)
        assert attempt["status"] == "failed"
        _content, messages = _log(client, body["id"], attempt["id"])
        assert any("target address is not allowed" in line for line in messages)
        assert seen == []
    finally:
        _stop(httpd)


def test_a_metadata_address_is_refused_by_default(client, monkeypatch):
    _connection(client, "metadata", "http://169.254.169.254")
    dag_id = _publish(
        client,
        "http-ssrf-metadata",
        [_http_node({"http_connection": "metadata", "path": "/latest/meta-data/"})],
    )
    monkeypatch.delenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", raising=False)
    get_settings.cache_clear()
    body = _run(client, dag_id)
    attempt = _attempt(body)
    assert attempt["status"] == "failed"
    _content, messages = _log(client, body["id"], attempt["id"])
    assert any("target address is not allowed" in line for line in messages)


def test_a_redirect_is_returned_and_never_followed(client):
    """No hop is connected to without a check: the Location target is never requested."""
    target, target_seen = _server(code=200)
    redirect_seen: list[dict] = []
    location = f"{_origin(target)}/private"

    class Redirect(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            redirect_seen.append({"path": self.path})
            self.send_response(302)
            self.send_header("Location", location)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, fmt: str, *args: object) -> None:
            return

    redirector = ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
    thread = threading.Thread(target=redirector.serve_forever, daemon=True)
    thread.start()
    try:
        _connection(client, "redirector", _origin(redirector))
        dag_id = _publish(
            client,
            "http-redirect",
            [
                _http_node(
                    {
                        "http_connection": "redirector",
                        "path": "/start",
                        "expected_status": "302",
                    }
                )
            ],
        )
        body = _run(client, dag_id)
        assert _attempt(body)["status"] == "success"
        assert redirect_seen == [{"path": "/start"}]
        assert target_seen == []
    finally:
        redirector.shutdown()
        redirector.server_close()
        _stop(target)


def test_an_allowed_host_is_connected_to_by_its_validated_ip(client, monkeypatch):
    """The request goes to the pinned IP and keeps the original Host header."""
    httpd, seen = _server()
    try:
        port = httpd.server_address[1]
        monkeypatch.delenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", raising=False)
        monkeypatch.setenv("HTTP_OPERATOR_ALLOWED_HOSTS", "localhost")
        get_settings.cache_clear()
        _connection(client, "local-name", f"http://localhost:{port}/api")
        dag_id = _publish(
            client,
            "http-pinned-name",
            [_http_node({"http_connection": "local-name", "path": "ping"})],
        )
        body = _run(client, dag_id)
        assert _attempt(body)["status"] == "success"
        assert seen[0]["path"] == "/api/ping"
        assert seen[0]["headers"]["host"] == f"localhost:{port}"
    finally:
        _stop(httpd)


def test_a_private_hostname_is_refused_by_default(client, monkeypatch):
    """A name that resolves into a private address is refused like the address."""
    httpd, seen = _server()
    try:
        port = httpd.server_address[1]
        _connection(client, "localhost-api", f"http://localhost:{port}/api")
        dag_id = _publish(
            client,
            "http-private-name",
            [_http_node({"http_connection": "localhost-api", "path": "ping"})],
        )
        monkeypatch.delenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", raising=False)
        monkeypatch.delenv("HTTP_OPERATOR_ALLOWED_HOSTS", raising=False)
        get_settings.cache_clear()
        body = _run(client, dag_id)
        assert _attempt(body)["status"] == "failed"
        _content, messages = _log(client, body["id"], _attempt(body)["id"])
        assert any("target address is not allowed" in line for line in messages)
        assert seen == []
    finally:
        _stop(httpd)
