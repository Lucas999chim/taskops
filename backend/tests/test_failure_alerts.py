"""Task-level failure alerts: API, Team Scope, dispatch, audit, and portability."""

from __future__ import annotations

import email
import json
import socket
import threading
from datetime import timedelta
from email import policy
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from app.config import get_settings
from app.database import get_session_factory
from app.models.run import Run
from app.services.failure_alerts import ALERT_TIMEOUT_SECONDS
from app.services.heartbeat import recover_stale_runs
from app.services.job_claim import claim_next_job
from app.services.lifecycle import notify_failed_run, utcnow
from app.worker import poll_once
from tests.rbac_helpers import (
    add_team_member,
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    grant_task_acl,
    login,
)

SMTP_PASSWORD = "smtp-alert-secret-91f2"
HTTP_PASSWORD = "http-alert-secret-47c8"


@pytest.fixture()
def allow_loopback(monkeypatch):
    monkeypatch.setenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", "1")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


class SmtpSink:
    def __init__(self, *, reject: bool = False) -> None:
        self.reject = reject
        self.deliveries: list[tuple[list[str], bytes]] = []
        self._socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._socket.bind(("127.0.0.1", 0))
        self._socket.listen()
        self.port = int(self._socket.getsockname()[1])
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        try:
            socket.create_connection(("127.0.0.1", self.port), timeout=1).close()
        except OSError:
            pass
        self._socket.close()
        self._thread.join(timeout=5)

    def _serve(self) -> None:
        self._socket.settimeout(0.2)
        while not self._stop.is_set():
            try:
                conn, _addr = self._socket.accept()
            except TimeoutError:
                continue
            except OSError:
                return
            if self._stop.is_set():
                conn.close()
                return
            threading.Thread(target=self._talk, args=(conn,), daemon=True).start()

    def _talk(self, conn: socket.socket) -> None:
        try:
            self._handle(conn)
        except OSError:
            return
        finally:
            conn.close()

    def _handle(self, conn: socket.socket) -> None:
        conn.sendall(b"220 sink ready\r\n")
        buffer = b""
        rcpt: list[str] = []
        while True:
            chunk = conn.recv(4096)
            if not chunk:
                return
            buffer += chunk
            while b"\r\n" in buffer:
                line, buffer = buffer.split(b"\r\n", 1)
                command = line.decode("utf-8", errors="replace")
                upper = command.upper()
                if upper.startswith("EHLO") or upper.startswith("HELO"):
                    conn.sendall(b"250-sink\r\n250-AUTH PLAIN\r\n250 HELP\r\n")
                elif upper.startswith("AUTH "):
                    conn.sendall(b"235 ok\r\n")
                elif upper.startswith("MAIL FROM"):
                    rcpt = []
                    conn.sendall(b"250 ok\r\n")
                elif upper.startswith("RCPT TO"):
                    if self.reject:
                        conn.sendall(b"550 refused\r\n")
                    else:
                        rcpt.append(_smtp_address(command))
                        conn.sendall(b"250 ok\r\n")
                elif upper == "DATA":
                    conn.sendall(b"354 go\r\n")
                    message, buffer = _read_data(conn, buffer)
                    self.deliveries.append((list(rcpt), message))
                    conn.sendall(b"250 queued\r\n")
                elif upper == "QUIT":
                    conn.sendall(b"221 bye\r\n")
                    return
                elif upper in ("NOOP",) or upper.startswith("RSET"):
                    conn.sendall(b"250 ok\r\n")
                else:
                    conn.sendall(b"502 not implemented\r\n")


def _smtp_address(command: str) -> str:
    start = command.find("<")
    end = command.find(">", start + 1)
    if start >= 0 and end > start:
        return command[start + 1 : end].strip()
    return command.split(":", 1)[-1].strip()


def _read_data(conn: socket.socket, buffer: bytes) -> tuple[bytes, bytes]:
    lines: list[bytes] = []
    while True:
        while b"\r\n" not in buffer:
            chunk = conn.recv(4096)
            if not chunk:
                return b"\r\n".join(lines), buffer
            buffer += chunk
        line, buffer = buffer.split(b"\r\n", 1)
        if line == b".":
            return b"\r\n".join(lines) + b"\r\n", buffer
        if line.startswith(b".."):
            line = line[1:]
        lines.append(line)


def _read_request_body(handler: BaseHTTPRequestHandler) -> bytes:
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


class CaptureServer:
    def __init__(self, *, status: int = 200) -> None:
        self.status = status
        self.requests: list[dict] = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                body = _read_request_body(self)
                owner.requests.append(
                    {
                        "path": self.path,
                        "headers": {key.lower(): value for key, value in self.headers.items()},
                        "body": body,
                    }
                )
                payload = b'{"ok":true}'
                self.send_response(owner.status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, _format: str, *_args: object) -> None:
                return

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.port = int(self.httpd.server_address[1])
        self.base_url = f"http://127.0.0.1:{self.port}"

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


def _smtp_connection(
    client, name: str, port: int, *, team_id: int | None = None, headers: dict | None = None
) -> dict:
    body: dict = {
        "name": name,
        "host": "127.0.0.1",
        "port": port,
        "security": "none",
        "username": "alerts",
        "password": SMTP_PASSWORD,
        "from_address": "alerts@example.com",
    }
    if team_id is not None:
        body["team_id"] = team_id
    response = client.post("/smtp-connections", json=body, headers=headers)
    assert response.status_code == 201, response.text
    assert SMTP_PASSWORD not in response.text
    return response.json()


def _http_connection(
    client,
    name: str,
    base_url: str,
    *,
    team_id: int | None = None,
    headers: dict | None = None,
    with_auth: bool = False,
) -> dict:
    body: dict = {"name": name, "base_url": base_url}
    if with_auth:
        body.update({"username": "hook-user", "password": HTTP_PASSWORD})
    if team_id is not None:
        body["team_id"] = team_id
    response = client.post("/http-connections", json=body, headers=headers)
    assert response.status_code == 201, response.text
    if with_auth:
        assert HTTP_PASSWORD not in response.text
    return response.json()


def _task(client, name: str, *, folder_id: int | None = None, headers: dict | None = None) -> int:
    body: dict = {"name": name, "concurrency": 2}
    if folder_id is not None:
        body["folder_id"] = folder_id
    response = client.post("/dags", json=body, headers=headers)
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def _failing_definition(node_id: str = "explode") -> dict:
    return {
        "nodes": [
            {
                "id": node_id,
                "display_name": "Explode",
                "operator": "bash",
                "config": {"command": "echo alert-boom >&2; exit 1"},
            }
        ],
        "edges": [],
    }


def _publish(client, dag_id: int, definition: dict | None = None, *, headers: dict | None = None) -> dict:
    response = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": definition or _failing_definition()},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()


def _alert_body(**overrides: object) -> dict:
    body: dict = {
        "alert_on_failure": False,
        "email_enabled": False,
        "email_to": [],
        "email_cc": [],
        "email_bcc": [],
        "webhook_enabled": False,
        "webhook_path": "",
        "smtp_connection_id": None,
        "http_connection_id": None,
    }
    body.update(overrides)
    return body


def _put_alerts(client, dag_id: int, *, headers: dict | None = None, **overrides: object):
    return client.put(
        f"/dags/{dag_id}/failure-alerts",
        json=_alert_body(**overrides),
        headers=headers,
    )


def _audits(client, action: str) -> list[dict]:
    response = client.get("/audits", params={"action": action, "limit": 100})
    assert response.status_code == 200, response.text
    return list(response.json()["items"])


def _parsed(raw: bytes) -> Message:
    return email.message_from_bytes(raw, policy=policy.default)


@pytest.mark.parametrize(
    "bad_recipient",
    [
        "ops@example.com\r\nBcc:evil@example.com",
        "ops@example.com\nsecond@example.com",
        "ops@example.com\x00evil@example.com",
        "ops@example.com\x7f",
        "ops@example.com\tsecond@example.com",
    ],
)
def test_alert_recipients_reject_ascii_control_characters(client, bad_recipient):
    smtp = _smtp_connection(client, "Control SMTP", 2525)
    dag_id = _task(client, "Control Email Task")
    for field in ("email_to", "email_cc", "email_bcc"):
        overrides: dict[str, object] = {
            "alert_on_failure": False,
            "email_enabled": True,
            "email_to": ["ops@example.com"],
            "smtp_connection_id": smtp["id"],
            field: [bad_recipient],
        }
        response = client.put(
            f"/dags/{dag_id}/failure-alerts", json=_alert_body(**overrides)
        )
        assert response.status_code == 422, (field, response.status_code, response.text)
        assert "control characters" in response.json()["detail"]

    saved = client.get(f"/dags/{dag_id}/failure-alerts").json()
    assert saved["email_enabled"] is False
    assert saved["email_to"] == []
    assert saved["email_cc"] == []
    assert saved["email_bcc"] == []


def test_failure_alert_settings_defaults_validation_and_audit(client):
    smtp = _smtp_connection(client, "Alerts SMTP", 2525)
    http = _http_connection(client, "Alerts Webhook", "https://hooks.example/base", with_auth=True)
    dag_id = _task(client, "Alert Settings Task")

    defaults = client.get(f"/dags/{dag_id}/failure-alerts")
    assert defaults.status_code == 200, defaults.text
    assert defaults.json()["alert_on_failure"] is False
    assert defaults.json()["email_enabled"] is False
    assert defaults.json()["webhook_enabled"] is False
    assert defaults.json()["email_to"] == []
    assert defaults.json()["email_cc"] == []
    assert defaults.json()["email_bcc"] == []
    assert defaults.json()["smtp_connection_id"] is None
    assert defaults.json()["http_connection_id"] is None
    assert defaults.json()["sla_seconds"] is None
    assert client.get(f"/dags/{dag_id}").json()["failure_alerts"]["alert_on_failure"] is False
    assert client.get(f"/dags/{dag_id}").json()["failure_alerts"]["sla_seconds"] is None

    invalid_cases = [
        _alert_body(alert_on_failure=True),
        _alert_body(alert_on_failure=True, email_enabled=True),
        _alert_body(
            alert_on_failure=True, email_enabled=True, smtp_connection_id=smtp["id"]
        ),
        _alert_body(
            alert_on_failure=True,
            email_enabled=True,
            smtp_connection_id=smtp["id"],
            email_to=["ops@example.com", "not an address"],
        ),
        _alert_body(
            alert_on_failure=True,
            email_enabled=True,
            smtp_connection_id=smtp["id"],
            email_to=["ops@example.com"],
            email_cc=["bad"],
        ),
        _alert_body(
            alert_on_failure=True,
            email_enabled=True,
            smtp_connection_id=smtp["id"],
            email_to=["ops@example.com"],
            email_bcc=["ops@example.com\r\nBcc: evil@example.com"],
        ),
        _alert_body(alert_on_failure=True, webhook_enabled=True),
        _alert_body(
            alert_on_failure=True,
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="https://evil.example/collect",
        ),
        _alert_body(
            alert_on_failure=True,
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="//evil.example/collect",
        ),
        _alert_body(
            alert_on_failure=True,
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/hook\r\nX-Injected: yes",
        ),
    ]
    for body in invalid_cases:
        response = client.put(f"/dags/{dag_id}/failure-alerts", json=body)
        assert response.status_code == 422, (body, response.status_code, response.text)
    missing_connection = client.put(
        f"/dags/{dag_id}/failure-alerts",
        json=_alert_body(
            alert_on_failure=True,
            webhook_enabled=True,
            http_connection_id=999_999,
            webhook_path="/hook",
        ),
    )
    assert missing_connection.status_code == 404, missing_connection.text

    valid = _put_alerts(
        client,
        dag_id,
        alert_on_failure=True,
        email_enabled=True,
        email_to=["Ops <ops@example.com>", "dev@example.com, ops@example.com"],
        email_cc="cc@example.com",
        email_bcc=["bcc@example.com"],
        smtp_connection_id=smtp["id"],
        webhook_enabled=True,
        webhook_path="hooks/taskops?source=alert",
        http_connection_id=http["id"],
    )
    assert valid.status_code == 200, valid.text
    saved = valid.json()
    assert saved["alert_on_failure"] is True
    assert saved["email_to"] == ["ops@example.com", "dev@example.com"]
    assert saved["email_cc"] == ["cc@example.com"]
    assert saved["email_bcc"] == ["bcc@example.com"]
    assert saved["smtp_connection_id"] == smtp["id"]
    assert saved["alert_smtp_connection_id"] == smtp["id"]
    assert saved["http_connection_id"] == http["id"]
    assert saved["webhook_path"] == "hooks/taskops?source=alert"
    assert saved["email_to"] == saved["alert_config"]["email_to"]
    assert SMTP_PASSWORD not in valid.text and HTTP_PASSWORD not in valid.text

    got = client.get(f"/dags/{dag_id}/failure-alerts").json()
    assert got == saved
    detail = client.get(f"/dags/{dag_id}").json()
    assert detail["failure_alerts"] == saved

    audits = _audits(client, "failure_alerts_updated")
    assert len(audits) == 1
    audit = audits[0]
    assert audit["resource_type"] == "dag"
    assert audit["resource_id"] == str(dag_id)
    assert audit["actor"] == "local-admin"
    assert audit["detail"]["alert_on_failure"] is True
    assert audit["detail"]["email_enabled"] is True
    assert audit["detail"]["webhook_enabled"] is True
    assert audit["detail"]["recipient_counts"] == {"to": 2, "cc": 1, "bcc": 1}
    assert "alert_on_failure" in audit["detail"]["changed_fields"]
    assert audit["detail"]["sla_seconds"] is None
    assert SMTP_PASSWORD not in json.dumps(audit) and HTTP_PASSWORD not in json.dumps(audit)

    # Nested alert_config plus alert_* aliases are accepted too.
    nested = client.put(
        f"/dags/{dag_id}/failure-alerts",
        json={
            "alert_on_failure": True,
            "alert_smtp_connection_id": smtp["id"],
            "alert_http_connection_id": http["id"],
            "alert_config": {
                "email_enabled": True,
                "email_to": ["nested@example.com"],
                "email_cc": [],
                "email_bcc": [],
                "webhook_enabled": False,
                "webhook_path": "",
            },
        },
    )
    assert nested.status_code == 200, nested.text
    assert nested.json()["email_to"] == ["nested@example.com"]
    assert nested.json()["smtp_connection_id"] == smtp["id"]
    assert nested.json()["webhook_enabled"] is False

    disabled = _put_alerts(client, dag_id)
    assert disabled.status_code == 200, disabled.text
    assert disabled.json()["alert_on_failure"] is False
    assert disabled.json()["smtp_connection_id"] is None
    assert disabled.json()["email_to"] == []


def test_failure_alert_rbac_and_team_scope(client):
    team_a = create_team(client, "Alert Team A")
    team_b = create_team(client, "Alert Team B")
    folder = create_folder(client, "Alert Folder")
    dag_id = _task(client, "Scoped Alert Task", folder_id=folder)
    _publish(client, dag_id)

    for username, role in (
        ("alerts-viewer", "Viewer"),
        ("alerts-runner", "Runner"),
        ("alerts-operator", "Operator"),
        ("alerts-editor-a", "Editor"),
        ("alerts-editor-b", "Editor"),
    ):
        create_local_user(client, username)
        grant_task_acl(client, dag_id, username, role)
    add_team_member(client, team_a, "alerts-editor-a")
    add_team_member(client, team_b, "alerts-editor-b")
    viewer = login(client, "alerts-viewer")
    runner = login(client, "alerts-runner")
    operator = login(client, "alerts-operator")
    editor_a = login(client, "alerts-editor-a")
    editor_b = login(client, "alerts-editor-b")

    smtp_a = _smtp_connection(client, "Team A Secret SMTP", 2525, team_id=team_a)
    http_a = _http_connection(
        client, "Team A Secret Hook", "https://team-a.example/hook", team_id=team_a
    )
    global_smtp = _smtp_connection(client, "Global SMTP", 2526)
    global_http = _http_connection(client, "Global Hook", "https://global.example/hook")

    # Failure alert configuration is editor-only. Save a real configuration
    # first so the non-editor assertions prove its connection ids and recipients
    # never leak through either read endpoint.
    saved = _put_alerts(
        client,
        dag_id,
        headers=editor_a,
        alert_on_failure=True,
        email_enabled=True,
        email_to=["ops@example.com"],
        smtp_connection_id=smtp_a["id"],
        webhook_enabled=True,
        http_connection_id=http_a["id"],
        webhook_path="/hook",
    )
    assert saved.status_code == 200, saved.text

    for headers in (viewer, runner, operator):
        denied_get = client.get(f"/dags/{dag_id}/failure-alerts", headers=headers)
        assert denied_get.status_code == 403, denied_get.text
        denied_put = _put_alerts(
            client,
            dag_id,
            headers=headers,
            alert_on_failure=True,
            email_enabled=True,
            email_to=["ops@example.com"],
            smtp_connection_id=global_smtp["id"],
        )
        assert denied_put.status_code == 403, denied_put.text
        denied_test = client.post(
            f"/dags/{dag_id}/failure-alerts/test",
            headers=headers,
            json=_alert_body(
                alert_on_failure=True,
                email_enabled=True,
                email_to=["ops@example.com"],
                smtp_connection_id=global_smtp["id"],
            ),
        )
        assert denied_test.status_code == 403, denied_test.text
        detail_response = client.get(f"/dags/{dag_id}", headers=headers)
        assert detail_response.status_code == 200, detail_response.text
        detail = detail_response.json()
        assert "failure_alerts" not in detail
        for sensitive in (
            "failure_alerts",
            "smtp_connection_id",
            "http_connection_id",
            "email_to",
            "ops@example.com",
            "team-a.example",
            "/hook",
        ):
            assert sensitive not in detail_response.text

    # Editors and global admins keep read access, including the detail field.
    for headers in (editor_a, editor_b, None):
        got = client.get(f"/dags/{dag_id}/failure-alerts", headers=headers)
        assert got.status_code == 200, got.text
        assert got.json() == saved.json()
        detail = client.get(f"/dags/{dag_id}", headers=headers)
        assert detail.status_code == 200, detail.text
        assert detail.json()["failure_alerts"] == got.json()

    # Team B cannot bind Team A's SMTP or HTTP connection, and the refusal
    # never leaks the hidden connection name.
    for body in (
        _alert_body(
            alert_on_failure=True,
            email_enabled=True,
            email_to=["ops@example.com"],
            smtp_connection_id=smtp_a["id"],
        ),
        _alert_body(
            alert_on_failure=True,
            webhook_enabled=True,
            http_connection_id=http_a["id"],
            webhook_path="/hook",
        ),
    ):
        denied = client.put(
            f"/dags/{dag_id}/failure-alerts", json=body, headers=editor_b
        )
        assert denied.status_code in {403, 404}, denied.text
        assert "Team A Secret" not in denied.text
    denied_test = client.post(
        f"/dags/{dag_id}/failure-alerts/test",
        json=_alert_body(
            alert_on_failure=True,
            email_enabled=True,
            email_to=["ops@example.com"],
            smtp_connection_id=smtp_a["id"],
        ),
        headers=editor_b,
    )
    assert denied_test.status_code in {403, 404}, denied_test.text
    assert "Team A Secret" not in denied_test.text
    missing = _put_alerts(
        client,
        dag_id,
        headers=editor_b,
        alert_on_failure=True,
        email_enabled=True,
        email_to=["ops@example.com"],
        smtp_connection_id=999_999,
    )
    assert missing.status_code == 404, missing.text

    # Team A and Global connections are visible to Team B respectively.
    allowed_a = _put_alerts(
        client,
        dag_id,
        headers=editor_a,
        alert_on_failure=True,
        email_enabled=True,
        email_to=["ops@example.com"],
        smtp_connection_id=smtp_a["id"],
        webhook_enabled=True,
        http_connection_id=http_a["id"],
        webhook_path="/hook",
    )
    assert allowed_a.status_code == 200, allowed_a.text
    # Team B has task.edit but cannot test a saved Team A binding.
    saved_test_b = client.post(f"/dags/{dag_id}/failure-alerts/test", headers=editor_b)
    assert saved_test_b.status_code in {403, 404}, saved_test_b.text

    allowed_b = _put_alerts(
        client,
        dag_id,
        headers=editor_b,
        alert_on_failure=True,
        email_enabled=True,
        email_to=["ops@example.com"],
        smtp_connection_id=global_smtp["id"],
        webhook_enabled=True,
        http_connection_id=global_http["id"],
        webhook_path="/hook",
    )
    assert allowed_b.status_code == 200, allowed_b.text

    audits = [
        row
        for row in _audits(client, "failure_alerts_updated")
        if row["resource_id"] == str(dag_id)
    ]
    assert {row["actor"] for row in audits} == {
        "alerts-editor-a",
        "alerts-editor-b",
    }


def test_send_test_alert_email_webhook_feedback_and_timeout(client, allow_loopback, monkeypatch):
    sink = SmtpSink()
    capture = CaptureServer()
    try:
        smtp = _smtp_connection(client, "Test SMTP", sink.port)
        http = _http_connection(
            client, "Test Webhook", f"{capture.base_url}/api", with_auth=True
        )
        dag_id = _task(client, "Test Alert Task")
        saved = _put_alerts(
            client,
            dag_id,
            alert_on_failure=True,
            email_enabled=True,
            email_to=["to@example.com"],
            email_cc=["cc@example.com"],
            email_bcc=["bcc@example.com"],
            smtp_connection_id=smtp["id"],
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/alerts/hook",
        )
        assert saved.status_code == 200, saved.text

        response = client.post(f"/dags/{dag_id}/failure-alerts/test")
        assert response.status_code == 200, response.text
        result = response.json()
        assert result["email"]["ok"] is True and result["email"]["error"] is None
        assert result["webhook"]["ok"] is True and result["webhook"]["error"] is None
        assert result["email"]["enabled"] is True and result["webhook"]["enabled"] is True

        assert len(sink.deliveries) == 1
        recipients, raw = sink.deliveries[0]
        assert recipients == ["to@example.com", "cc@example.com", "bcc@example.com"]
        message = _parsed(raw)
        assert message["From"] == "alerts@example.com"
        assert message["To"] == "to@example.com"
        assert message["Cc"] == "cc@example.com"
        assert message["Bcc"] is None
        assert b"bcc@example.com" not in raw.split(b"\r\n\r\n", 1)[0]
        assert message["Subject"] == '[TaskOps Alert] Test alert for Task "Test Alert Task"'
        text = message.get_content()
        assert "Task: Test Alert Task" in text
        assert f"Task ID: {dag_id}" in text

        assert len(capture.requests) == 1
        posted = capture.requests[0]
        # A leading slash is appended under the connection base path.
        assert posted["path"] == "/api/alerts/hook"
        assert posted["headers"]["content-type"].startswith("application/json")
        payload = json.loads(posted["body"])
        assert payload["event"] == "test_alert"
        assert payload["task_id"] == dag_id
        assert payload["task_name"] == "Test Alert Task"
        assert SMTP_PASSWORD not in posted["body"].decode()
        assert HTTP_PASSWORD not in posted["body"].decode()

        # Without a leading slash the path resolves to the same base-relative URL.
        relative = _put_alerts(
            client,
            dag_id,
            alert_on_failure=True,
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="alerts/hook",
        )
        assert relative.status_code == 200, relative.text
        capture.requests.clear()
        relative_test = client.post(f"/dags/{dag_id}/failure-alerts/test")
        assert relative_test.status_code == 200, relative_test.text
        assert relative_test.json()["webhook"]["ok"] is True
        assert [item["path"] for item in capture.requests] == ["/api/alerts/hook"]

        # Submitted (unsaved) valid settings are tested without being persisted.
        submitted = _put_alerts(
            client,
            dag_id,
            alert_on_failure=True,
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/submitted/hook",
        )
        assert submitted.status_code == 200, submitted.text
        capture.requests.clear()
        override = client.post(
            f"/dags/{dag_id}/failure-alerts/test",
            json=_alert_body(
                alert_on_failure=True,
                webhook_enabled=True,
                http_connection_id=http["id"],
                webhook_path="/override/hook",
            ),
        )
        assert override.status_code == 200, override.text
        assert override.json()["email"]["ok"] is False
        assert override.json()["email"]["error"] == "email alerts are not enabled"
        assert override.json()["webhook"]["ok"] is True
        assert [item["path"] for item in capture.requests] == ["/api/override/hook"]
        # The saved path was not changed by the submitted test.
        assert client.get(f"/dags/{dag_id}/failure-alerts").json()["webhook_path"] == "/submitted/hook"

        # Simulated delivery failures produce per-channel feedback, not a 500.
        sink.reject = True
        capture.status = 503
        failed = client.post(
            f"/dags/{dag_id}/failure-alerts/test",
            json=_alert_body(
                alert_on_failure=True,
                email_enabled=True,
                email_to=["to@example.com"],
                smtp_connection_id=smtp["id"],
                webhook_enabled=True,
                http_connection_id=http["id"],
                webhook_path="/alerts/hook",
            ),
        )
        assert failed.status_code == 200, failed.text
        body = failed.json()
        assert body["email"]["ok"] is False
        assert "refused" in body["email"]["error"]
        assert body["webhook"]["ok"] is False
        assert body["webhook"]["error"] == "unexpected status 503"

        # SMTP dispatch passes the bounded alert timeout to the SMTP session.
        seen_timeouts: list[float] = []

        def fake_open(session, ref, *, timeout=30):
            seen_timeouts.append(timeout)
            raise RuntimeError("smtp timed out")

        monkeypatch.setattr(
            "app.services.failure_alerts.credentials.open_smtp", fake_open
        )
        timed_out = client.post(
            f"/dags/{dag_id}/failure-alerts/test",
            json=_alert_body(
                alert_on_failure=True,
                email_enabled=True,
                email_to=["to@example.com"],
                smtp_connection_id=smtp["id"],
            ),
        )
        assert timed_out.status_code == 200, timed_out.text
        assert timed_out.json()["email"] == {
            "ok": False,
            "error": "smtp timed out",
            "enabled": True,
        }
        assert seen_timeouts == [ALERT_TIMEOUT_SECONDS]
        assert ALERT_TIMEOUT_SECONDS <= 10

        # Nothing enabled: a test must explain why rather than claim success.
        assert _put_alerts(client, dag_id).status_code == 200
        none_enabled = client.post(f"/dags/{dag_id}/failure-alerts/test")
        assert none_enabled.status_code == 422
    finally:
        sink.close()
        capture.close()


def test_formal_failure_sends_email_and_webhook_once_with_audit(
    client, allow_loopback, monkeypatch
):
    sink = SmtpSink()
    capture = CaptureServer()
    try:
        monkeypatch.setenv("PUBLIC_BASE_URL", "https://taskops.example/app/")
        get_settings.cache_clear()
        smtp = _smtp_connection(client, "Prod SMTP", sink.port)
        http = _http_connection(
            client, "Prod Webhook", capture.base_url, with_auth=True
        )
        dag_id = _task(client, "Nightly ETL")
        _publish(client, dag_id)
        saved = _put_alerts(
            client,
            dag_id,
            alert_on_failure=True,
            email_enabled=True,
            email_to=["ops@example.com"],
            email_cc=["cc@example.com"],
            email_bcc=["bcc@example.com"],
            smtp_connection_id=smtp["id"],
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/hooks/fail",
        )
        assert saved.status_code == 200, saved.text

        triggered = client.post(f"/dags/{dag_id}/trigger", json={})
        assert triggered.status_code == 201, triggered.text
        run_id = int(triggered.json()["id"])
        assert poll_once() is not None
        run = client.get(f"/runs/{run_id}").json()
        assert run["status"] == "failed", run

        assert len(sink.deliveries) == 1
        recipients, raw = sink.deliveries[0]
        assert recipients == ["ops@example.com", "cc@example.com", "bcc@example.com"]
        message = _parsed(raw)
        assert message["From"] == "alerts@example.com"
        assert message["To"] == "ops@example.com"
        assert message["Cc"] == "cc@example.com"
        assert message["Bcc"] is None
        assert message["Subject"] == f'[TaskOps Alert] Task "Nightly ETL" Run {run_id} failed'
        text = message.get_content()
        assert "Task: Nightly ETL" in text
        assert f"Run ID: {run_id}" in text
        assert "Trigger: manual" in text
        assert "Failed at: " in text
        assert "Failed nodes: explode" in text
        assert "Error: " in text
        assert f"Run URL: https://taskops.example/app/runs/{run_id}" in text
        assert SMTP_PASSWORD not in text

        assert len(capture.requests) == 1
        posted = capture.requests[0]
        assert posted["path"] == "/hooks/fail"
        assert posted["headers"]["authorization"].startswith("Basic ")
        payload = json.loads(posted["body"])
        assert set(payload) == {
            "event",
            "task_id",
            "task_name",
            "run_id",
            "status",
            "trigger_type",
            "failed_at",
            "failed_nodes",
            "error_summary",
            "run_url",
        }
        assert payload["event"] == "run_failed"
        assert payload["task_id"] == dag_id
        assert payload["task_name"] == "Nightly ETL"
        assert payload["run_id"] == run_id
        assert payload["status"] == "failed"
        assert payload["trigger_type"] == "manual"
        assert payload["failed_at"].endswith("Z")
        assert payload["failed_nodes"] == ["explode"]
        assert isinstance(payload["error_summary"], str) and payload["error_summary"]
        assert len(payload["error_summary"]) <= 240
        assert payload["run_url"] == f"https://taskops.example/app/runs/{run_id}"
        assert SMTP_PASSWORD not in posted["body"].decode()
        assert HTTP_PASSWORD not in posted["body"].decode()

        sent = [
            row for row in _audits(client, "alert_sent") if row["resource_id"] == str(run_id)
        ]
        assert len(sent) == 1
        audit = sent[0]
        assert audit["actor"] == "worker"
        assert audit["resource_type"] == "run"
        assert audit["resource_id"] == str(run_id)
        assert audit["detail"]["status"] == "sent"
        assert audit["detail"]["channels"] == ["email", "webhook"]
        assert audit["detail"]["results"]["email"] == {"ok": True, "error": None}
        assert audit["detail"]["results"]["webhook"] == {"ok": True, "error": None}
        assert audit["detail"]["run_id"] == run_id
        assert SMTP_PASSWORD not in json.dumps(audit)
        assert HTTP_PASSWORD not in json.dumps(audit)
        assert _audits(client, "alert_failed") == []

        # A later poll does not send the same run's alert again.
        assert poll_once() is None
        assert len(sink.deliveries) == 1
        assert len(capture.requests) == 1
    finally:
        sink.close()
        capture.close()


def test_alert_filters_failure_isolation_and_disabled_tasks(client, allow_loopback, monkeypatch):
    sink = SmtpSink(reject=True)
    capture = CaptureServer(status=500)
    try:
        monkeypatch.setenv("PUBLIC_BASE_URL", "")
        get_settings.cache_clear()
        smtp = _smtp_connection(client, "Broken SMTP", sink.port)
        http = _http_connection(client, "Broken Hook", capture.base_url)
        dag_id = _task(client, "Isolated Failure")
        _publish(client, dag_id)
        assert _put_alerts(
            client,
            dag_id,
            alert_on_failure=True,
            email_enabled=True,
            email_to=["ops@example.com"],
            smtp_connection_id=smtp["id"],
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/hook",
        ).status_code == 200

        # Delivered failures never crash the worker or change the failed run.
        triggered = client.post(f"/dags/{dag_id}/trigger", json={})
        assert triggered.status_code == 201, triggered.text
        run_id = int(triggered.json()["id"])
        assert poll_once() is not None
        run = client.get(f"/runs/{run_id}").json()
        assert run["status"] == "failed"
        failed_rows = [
            row for row in _audits(client, "alert_failed") if row["resource_id"] == str(run_id)
        ]
        assert len(failed_rows) == 1
        detail = failed_rows[0]["detail"]
        assert detail["status"] == "failed"
        assert set(detail["failed_channels"]) == {"email", "webhook"}
        assert detail["results"]["email"]["ok"] is False
        assert "refused" in detail["results"]["email"]["error"]
        assert detail["results"]["webhook"]["error"] == "unexpected status 500"
        assert detail["error_summary"]
        assert _audits(client, "alert_sent") == []
        assert SMTP_PASSWORD not in json.dumps(failed_rows)

        # Debug, try-run, and dry-run failures never alert.
        sink.reject = False
        capture.status = 200
        sink.deliveries.clear()
        capture.requests.clear()
        debugged = client.post(
            f"/dags/{dag_id}/debug",
            json={"definition": _failing_definition("debug-node")},
        )
        assert debugged.status_code == 201, debugged.text
        assert debugged.json()["status"] == "failed"
        tried = client.post(f"/dags/{dag_id}/try-run", json={"node_id": "explode"})
        assert tried.status_code == 201, tried.text
        tried_id = int(tried.json()["id"])
        for _ in range(3):
            if client.get(f"/runs/{tried_id}").json()["status"] in {"failed", "success"}:
                break
            assert poll_once() is not None
        assert client.get(f"/runs/{tried_id}").json()["status"] == "failed"
        dry = client.post(
            f"/dags/{dag_id}/dry-run",
            json={
                "definition": {
                    "nodes": [
                        {
                            "id": "bad",
                            "display_name": "Bad",
                            "operator": "bash",
                            "config": {"command": ""},
                        }
                    ],
                    "edges": [],
                }
            },
        )
        assert dry.status_code == 201, dry.text
        assert dry.json()["status"] == "failed"
        assert sink.deliveries == []
        assert capture.requests == []

        # Per-task toggle off: a formal failure also sends nothing.
        assert _put_alerts(client, dag_id).status_code == 200
        off = client.post(f"/dags/{dag_id}/trigger", json={})
        assert off.status_code == 201, off.text
        assert poll_once() is not None
        assert client.get(f"/runs/{int(off.json()['id'])}").json()["status"] == "failed"
        assert sink.deliveries == []
        assert capture.requests == []
        assert [row for row in _audits(client, "alert_sent")] == []

        # The hook wrapper swallows even an unexpected dispatcher crash.
        monkeypatch.setattr(
            "app.services.failure_alerts.dispatch_run_failure_alerts",
            lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError("boom")),
        )
        notify_failed_run(run_id)
    finally:
        sink.close()
        capture.close()


def test_alert_delivery_timeout_is_bounded_and_audited(client, monkeypatch):
    import time

    import app.services.failure_alerts as alert_service

    smtp = _smtp_connection(client, "Slow SMTP", 2525)
    dag_id = _task(client, "Slow Alert Task")
    _publish(client, dag_id)
    assert _put_alerts(
        client,
        dag_id,
        alert_on_failure=True,
        email_enabled=True,
        email_to=["ops@example.com"],
        smtp_connection_id=smtp["id"],
    ).status_code == 200

    def slow_email(*_args, **_kwargs):
        time.sleep(0.8)
        return {"ok": True, "error": None}

    monkeypatch.setattr(alert_service, "send_alert_email", slow_email)
    monkeypatch.setattr(alert_service, "ALERT_TIMEOUT_SECONDS", 0.15)

    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = int(triggered.json()["id"])
    assert poll_once() is not None
    assert client.get(f"/runs/{run_id}").json()["status"] == "failed"
    failed_rows = [
        row for row in _audits(client, "alert_failed") if row["resource_id"] == str(run_id)
    ]
    assert len(failed_rows) == 1
    detail = failed_rows[0]["detail"]
    assert detail["results"]["email"]["ok"] is False
    assert detail["results"]["email"]["error"] == "alert delivery timed out"
    assert detail["error_summary"] == "alert delivery timed out"

    started = time.monotonic()
    test_response = client.post(f"/dags/{dag_id}/failure-alerts/test")
    elapsed = time.monotonic() - started
    assert test_response.status_code == 200, test_response.text
    assert test_response.json()["email"]["ok"] is False
    assert test_response.json()["email"]["error"] == "alert delivery timed out"
    assert elapsed < 0.6


@pytest.mark.usefixtures("sequential_executor_for_legacy_tests")
def test_stale_failed_formal_run_alerts_once(client, allow_loopback, monkeypatch):
    sink = SmtpSink()
    try:
        smtp = _smtp_connection(client, "Stale SMTP", sink.port)
        dag_id = _task(client, "Stale Alert Task")
        _publish(
            client,
            dag_id,
            {
                "nodes": [
                    {
                        "id": "wait",
                        "display_name": "Wait",
                        "operator": "bash",
                        "config": {"command": "true"},
                    }
                ],
                "edges": [],
            },
        )
        assert _put_alerts(
            client,
            dag_id,
            alert_on_failure=True,
            email_enabled=True,
            email_to=["ops@example.com"],
            smtp_connection_id=smtp["id"],
        ).status_code == 200
        triggered = client.post(f"/dags/{dag_id}/trigger", json={})
        assert triggered.status_code == 201, triggered.text
        run_id = int(triggered.json()["id"])
        assert claim_next_job(worker_id="stale-worker") == run_id
        with get_session_factory()() as session:
            run = session.get(Run, run_id)
            assert run is not None
            run.heartbeat_at = utcnow() - timedelta(seconds=3600)
            session.commit()

        assert recover_stale_runs(actor="worker") == [run_id]
        assert client.get(f"/runs/{run_id}").json()["status"] == "failed"
        assert len(sink.deliveries) == 1
        message = _parsed(sink.deliveries[0][1])
        assert message["Subject"] == f'[TaskOps Alert] Task "Stale Alert Task" Run {run_id} failed'
        assert "Trigger: manual" in message.get_content()
        assert any(
            row["action"] == "stale_failed" and row["resource_id"] == str(run_id)
            for row in client.get("/audits").json()["items"]
        )
        sent = [
            row for row in _audits(client, "alert_sent") if row["resource_id"] == str(run_id)
        ]
        assert len(sent) == 1
        assert recover_stale_runs(actor="worker") == []
        assert len(sink.deliveries) == 1
    finally:
        sink.close()


def test_connection_delete_guard_reports_alert_reference_count(client):
    smtp = _smtp_connection(client, "Shared Alert SMTP", 2525)
    http = _http_connection(client, "Shared Alert Hook", "https://hooks.example/hook")
    first = _task(client, "Alert Ref One")
    second = _task(client, "Alert Ref Two")
    for dag_id in (first, second):
        assert _put_alerts(
            client,
            first if dag_id == first else second,
            alert_on_failure=True,
            email_enabled=True,
            email_to=["ops@example.com"],
            smtp_connection_id=smtp["id"],
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/hook",
        ).status_code == 200

    refused_smtp = client.delete(f"/smtp-connections/{smtp['id']}")
    assert refused_smtp.status_code == 409, refused_smtp.text
    detail = refused_smtp.json()["detail"]
    assert detail["reference_count"] == 2
    assert "2" in detail["message"]
    assert [row["id"] for row in detail["tasks"]] == [first, second]
    assert client.get("/smtp-connections").json()[0]["id"] == smtp["id"]

    refused_http = client.delete(f"/http-connections/{http['id']}")
    assert refused_http.status_code == 409, refused_http.text
    http_detail = refused_http.json()["detail"]
    assert http_detail["reference_count"] == 2
    assert "2" in http_detail["message"]

    assert _put_alerts(client, first).status_code == 200
    still_blocked = client.delete(f"/smtp-connections/{smtp['id']}")
    assert still_blocked.status_code == 409, still_blocked.text
    assert still_blocked.json()["detail"]["reference_count"] == 1
    assert "1" in still_blocked.json()["detail"]["message"]
    assert "active failure alerts" in still_blocked.json()["detail"]["message"]
    assert [row["id"] for row in still_blocked.json()["detail"]["tasks"]] == [second]

    # A task that keeps connection IDs while alerts are disabled is unbound:
    # deleting the connection clears those retained references instead of 409.
    dormant = _put_alerts(
        client,
        second,
        alert_on_failure=False,
        smtp_connection_id=smtp["id"],
        http_connection_id=http["id"],
    )
    assert dormant.status_code == 200, dormant.text
    assert dormant.json()["smtp_connection_id"] == smtp["id"]
    assert dormant.json()["http_connection_id"] == http["id"]
    assert client.delete(f"/smtp-connections/{smtp['id']}").status_code == 204
    assert client.delete(f"/http-connections/{http['id']}").status_code == 204
    cleared = client.get(f"/dags/{second}/failure-alerts").json()
    assert cleared["smtp_connection_id"] is None
    assert cleared["http_connection_id"] is None
    assert cleared["alert_on_failure"] is False


def test_export_import_clone_failure_alert_portability(client):
    smtp = _smtp_connection(client, "Portable Alert SMTP", 2525)
    http = _http_connection(client, "Portable Alert Hook", "https://hooks.example/base", with_auth=True)
    source_id = _task(client, "Portable Alerts Source")
    _publish(client, source_id)
    saved = _put_alerts(
        client,
        source_id,
        alert_on_failure=True,
        email_enabled=True,
        email_to=["ops@example.com"],
        email_cc=["cc@example.com"],
        email_bcc=["bcc@example.com"],
        smtp_connection_id=smtp["id"],
        webhook_enabled=True,
        http_connection_id=http["id"],
        webhook_path="/alerts/hook?x=1",
    )
    assert saved.status_code == 200, saved.text

    exported_response = client.get(f"/dags/{source_id}/export")
    assert exported_response.status_code == 200, exported_response.text
    exported = exported_response.json()
    assert exported["failure_alerts"] == {
        "alert_on_failure": True,
        "email_enabled": True,
        "email_to": ["ops@example.com"],
        "email_cc": ["cc@example.com"],
        "email_bcc": ["bcc@example.com"],
        "webhook_enabled": True,
        "webhook_path": "/alerts/hook?x=1",
        "sla_seconds": None,
        "smtp_connection": {"kind": "smtp_connection", "name": "Portable Alert SMTP"},
        "http_connection": {"kind": "http_connection", "name": "Portable Alert Hook"},
    }
    assert SMTP_PASSWORD not in exported_response.text
    assert HTTP_PASSWORD not in exported_response.text

    cloned = client.post(
        f"/dags/{source_id}/clone",
        json={"name": "Portable Alerts Clone", "folder_id": None, "source": "active"},
    )
    assert cloned.status_code == 201, cloned.text
    clone_body = cloned.json()
    assert clone_body["warnings"] == {"missing_connections": []}
    clone_id = int(clone_body["id"])
    clone_alerts = client.get(f"/dags/{clone_id}/failure-alerts").json()
    assert clone_alerts["alert_on_failure"] is True
    assert clone_alerts["smtp_connection_id"] == smtp["id"]
    assert clone_alerts["http_connection_id"] == http["id"]
    assert clone_alerts["email_to"] == ["ops@example.com"]
    assert clone_alerts["webhook_path"] == "/alerts/hook?x=1"

    # Tear down source + clone + connections, then recreate the same names.
    assert client.delete(f"/dags/{source_id}").status_code == 204
    assert client.delete(f"/dags/{clone_id}").status_code == 204
    assert client.delete(f"/smtp-connections/{smtp['id']}").status_code == 204
    assert client.delete(f"/http-connections/{http['id']}").status_code == 204
    new_smtp = _smtp_connection(client, "Portable Alert SMTP", 2526)
    new_http = _http_connection(
        client, "Portable Alert Hook", "https://hooks.example/new-base"
    )
    assert new_smtp["id"] != smtp["id"] and new_http["id"] != http["id"]

    preview = client.post(
        "/dags/import",
        json={"document": exported, "name": "Imported Alerts", "dry_run": True},
    )
    assert preview.status_code == 200, preview.text
    preview_body = preview.json()
    assert preview_body["warnings"] == {
        "missing_connections": [],
        "missing_tasks": [],
        "missing_variables": [],
        "missing_plugins": [],
    }
    assert preview_body["matched_connections"] == 2
    assert preview_body["failure_alerts"]["smtp_connection_id"] == new_smtp["id"]
    assert preview_body["failure_alerts"]["email_to"] == ["ops@example.com"]

    committed = client.post(
        "/dags/import",
        json={"document": exported, "name": "Imported Alerts", "dry_run": False},
    )
    assert committed.status_code == 201, committed.text
    imported_id = int(committed.json()["id"])
    assert committed.json()["matched_connections"] == 2
    imported_alerts = client.get(f"/dags/{imported_id}/failure-alerts").json()
    assert imported_alerts["alert_on_failure"] is True
    assert imported_alerts["smtp_connection_id"] == new_smtp["id"]
    assert imported_alerts["http_connection_id"] == new_http["id"]
    assert imported_alerts["email_to"] == ["ops@example.com"]
    assert imported_alerts["email_cc"] == ["cc@example.com"]
    assert imported_alerts["email_bcc"] == ["bcc@example.com"]
    assert imported_alerts["webhook_path"] == "/alerts/hook?x=1"
    imported_audit = [
        row
        for row in _audits(client, "task_imported")
        if row["resource_id"] == str(imported_id)
    ]
    assert len(imported_audit) == 1
    assert imported_audit[0]["detail"]["failure_alerts"]["alert_on_failure"] is True

    # Older exports without failure_alerts stay backward compatible.
    old_document = json.loads(json.dumps(exported))
    old_document.pop("failure_alerts")
    old_import = client.post(
        "/dags/import",
        json={"document": old_document, "name": "Legacy Export Import", "dry_run": False},
    )
    assert old_import.status_code == 201, old_import.text
    old_alerts = client.get(
        f"/dags/{int(old_import.json()['id'])}/failure-alerts"
    ).json()
    assert old_alerts["alert_on_failure"] is False
    assert old_alerts["email_enabled"] is False
    assert old_alerts["webhook_enabled"] is False
    assert old_alerts["smtp_connection_id"] is None
    assert old_alerts["http_connection_id"] is None
    assert old_import.json()["failure_alerts"]["alert_on_failure"] is False


def test_export_import_clone_alert_team_scope(client):
    team_a = create_team(client, "Alerts Portability A")
    team_b = create_team(client, "Alerts Portability B")
    folder_a = create_folder(client, "Alerts Folder A")
    folder_b = create_folder(client, "Alerts Folder B")
    source_folder = create_folder(client, "Alerts Source Folder")
    create_local_user(client, "alerts-port-a")
    create_local_user(client, "alerts-port-b")
    grant_folder_acl(client, folder_a, "alerts-port-a", "Editor")
    grant_folder_acl(client, folder_b, "alerts-port-b", "Editor")
    grant_folder_acl(client, source_folder, "alerts-port-b", "Viewer")
    source_dag_reader = client.post(
        "/roles",
        json={
            "name": "Alerts Source Dag Reader",
            "permissions": ["task.view", "task.view_dag", "task.download_artifacts"],
        },
    )
    assert source_dag_reader.status_code == 201, source_dag_reader.text
    grant_folder_acl(
        client, source_folder, "alerts-port-b", "Alerts Source Dag Reader"
    )
    add_team_member(client, team_a, "alerts-port-a")
    add_team_member(client, team_b, "alerts-port-b")
    headers_a = login(client, "alerts-port-a")
    headers_b = login(client, "alerts-port-b")

    team_a_smtp = _smtp_connection(
        client, "Team A Portable SMTP", 2525, team_id=team_a
    )
    team_a_http = _http_connection(
        client,
        "Team A Portable Hook",
        "https://team-a.example/hook",
        team_id=team_a,
    )
    global_smtp = _smtp_connection(client, "Global Portable SMTP", 2526)

    source_id = _task(client, "Scoped Alert Export", folder_id=source_folder)
    _publish(client, source_id)
    assert _put_alerts(
        client,
        source_id,
        alert_on_failure=True,
        email_enabled=True,
        email_to=["ops@example.com"],
        smtp_connection_id=team_a_smtp["id"],
        webhook_enabled=True,
        http_connection_id=team_a_http["id"],
        webhook_path="/team-a",
    ).status_code == 200
    exported = client.get(f"/dags/{source_id}/export").json()

    # Team B cannot bind Team A's connections on import; both channels are
    # disabled and reported, while the Draft import still succeeds.
    imported_b = client.post(
        "/dags/import",
        headers=headers_b,
        json={
            "document": exported,
            "name": "Team B Imported Alerts",
            "folder_id": folder_b,
            "dry_run": False,
        },
    )
    assert imported_b.status_code == 201, imported_b.text
    body_b = imported_b.json()
    assert body_b["warnings"]["missing_connections"] == [
        {
            "node_id": "failure_alerts",
            "field": "smtp_connection",
            "kind": "smtp_connection",
            "name": "Team A Portable SMTP",
        },
        {
            "node_id": "failure_alerts",
            "field": "http_connection",
            "kind": "http_connection",
            "name": "Team A Portable Hook",
        },
    ]
    assert "Team A Portable" not in json.dumps(body_b["failure_alerts"])
    alerts_b = client.get(
        f"/dags/{int(body_b['id'])}/failure-alerts", headers=headers_b
    ).json()
    assert alerts_b["alert_on_failure"] is False
    assert alerts_b["email_enabled"] is False
    assert alerts_b["webhook_enabled"] is False
    assert alerts_b["smtp_connection_id"] is None
    assert alerts_b["http_connection_id"] is None

    # Team A binds its own connections by name on import.
    imported_a = client.post(
        "/dags/import",
        headers=headers_a,
        json={
            "document": exported,
            "name": "Team A Imported Alerts",
            "folder_id": folder_a,
            "dry_run": False,
        },
    )
    assert imported_a.status_code == 201, imported_a.text
    alerts_a = client.get(
        f"/dags/{int(imported_a.json()['id'])}/failure-alerts", headers=headers_a
    ).json()
    assert alerts_a["alert_on_failure"] is True
    assert alerts_a["smtp_connection_id"] == team_a_smtp["id"]
    assert alerts_a["http_connection_id"] == team_a_http["id"]
    assert imported_a.json()["matched_connections"] == 2

    # One global + one missing channel: the bound channel stays enabled.
    partial_document = json.loads(json.dumps(exported))
    partial_document["failure_alerts"]["smtp_connection"] = {
        "kind": "smtp_connection",
        "name": "Global Portable SMTP",
    }
    partial = client.post(
        "/dags/import",
        headers=headers_b,
        json={
            "document": partial_document,
            "name": "Team B Partial Alerts",
            "folder_id": folder_b,
            "dry_run": True,
        },
    )
    assert partial.status_code == 200, partial.text
    partial_alerts = partial.json()["failure_alerts"]
    assert partial_alerts["alert_on_failure"] is True
    assert partial_alerts["email_enabled"] is True
    assert partial_alerts["smtp_connection_id"] == global_smtp["id"]
    assert partial_alerts["webhook_enabled"] is False
    assert partial_alerts["http_connection_id"] is None
    partial_warnings = partial.json()["warnings"]["missing_connections"]
    assert [item["field"] for item in partial_warnings] == ["http_connection"]

    # Team B without task.edit on the source cannot copy or read alert settings.
    cloned_b = client.post(
        f"/dags/{source_id}/clone",
        headers=headers_b,
        json={
            "name": "Team B Scoped Clone",
            "folder_id": folder_b,
            "source": "active",
        },
    )
    assert cloned_b.status_code == 201, cloned_b.text
    clone_body = cloned_b.json()
    assert clone_body["warnings"]["missing_connections"] == []
    assert clone_body["failure_alerts"] == {
        "alert_on_failure": False,
        "smtp_connection_id": None,
        "email_enabled": False,
        "email_to": [],
        "email_cc": [],
        "email_bcc": [],
        "http_connection_id": None,
        "webhook_enabled": False,
        "webhook_path": "",
        "sla_seconds": None,
        "alert_smtp_connection_id": None,
        "alert_http_connection_id": None,
        "alert_config": {
            "email_enabled": False,
            "email_to": [],
            "email_cc": [],
            "email_bcc": [],
            "webhook_enabled": False,
            "webhook_path": "",
        },
    }
    assert "Team A Portable" not in cloned_b.text
    assert "ops@example.com" not in cloned_b.text
    assert "/team-a" not in cloned_b.text

    # Team B with task.edit on the source still clears out-of-scope Team A connections.
    grant_folder_acl(client, source_folder, "alerts-port-b", "Editor")
    editor_clone_b = client.post(
        f"/dags/{source_id}/clone",
        headers=headers_b,
        json={
            "name": "Team B Editor Scoped Clone",
            "folder_id": folder_b,
            "source": "active",
        },
    )
    assert editor_clone_b.status_code == 201, editor_clone_b.text
    editor_clone_body = editor_clone_b.json()
    assert [item["field"] for item in editor_clone_body["warnings"]["missing_connections"]] == [
        "smtp_connection",
        "http_connection",
    ]
    assert editor_clone_body["failure_alerts"]["alert_on_failure"] is False
    assert editor_clone_body["failure_alerts"]["email_enabled"] is False
    assert editor_clone_body["failure_alerts"]["webhook_enabled"] is False
    assert "Team A Portable" not in editor_clone_b.text

    admin_clone = client.post(
        f"/dags/{source_id}/clone",
        json={"name": "Admin Scoped Clone", "folder_id": None, "source": "active"},
    )
    assert admin_clone.status_code == 201, admin_clone.text
    admin_alerts = client.get(
        f"/dags/{int(admin_clone.json()['id'])}/failure-alerts"
    ).json()
    assert admin_alerts["alert_on_failure"] is True
    assert admin_alerts["smtp_connection_id"] == team_a_smtp["id"]
    assert admin_alerts["http_connection_id"] == team_a_http["id"]
