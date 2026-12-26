"""Draft connection test endpoints across all four connection kinds.

Verifies unsaved form probing, credential reuse on edit when secret fields are
left blank, credential override when a new secret is entered, zero DB writes,
secret redaction, SSRF guarding, RBAC denial, and team-scope checks.
"""

from __future__ import annotations

import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from sqlalchemy import select

from app.api import connection_routes
from app.config import get_settings
from app.database import get_session_factory
from app.models.data_source import DataSource
from app.models.host import Host
from app.models.http_connection import HttpConnection
from app.models.smtp_connection import SmtpConnection
from app.services.ldap_auth import set_directory
from tests.rbac_helpers import (
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    login,
    publish_task,
)


class _FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


class _AuthHttpHandler(BaseHTTPRequestHandler):
    seen_auth: list[str] = []

    def do_GET(self) -> None:
        self.__class__.seen_auth.append(self.headers.get("Authorization", ""))
        self.send_response(204)
        self.end_headers()

    def log_message(self, fmt: str, *args: object) -> None:
        return


def _start_http_server() -> tuple[ThreadingHTTPServer, threading.Thread, str]:
    _AuthHttpHandler.seen_auth = []
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), _AuthHttpHandler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    port = httpd.server_address[1]
    return httpd, thread, f"http://127.0.0.1:{port}/health"


class _SmtpAuthSink:
    def __init__(self) -> None:
        self.logins: list[str] = []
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
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    def _handle(self, conn: socket.socket) -> None:
        try:
            conn.sendall(b"220 sink ready\r\n")
            buf = b""
            while True:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                buf += chunk
                while b"\r\n" in buf:
                    line, buf = buf.split(b"\r\n", 1)
                    cmd = line.decode("utf-8", errors="replace")
                    upper = cmd.upper()
                    if upper.startswith("EHLO") or upper.startswith("HELO"):
                        conn.sendall(b"250-sink\r\n250-AUTH PLAIN\r\n250 HELP\r\n")
                    elif upper.startswith("AUTH "):
                        self.logins.append(cmd)
                        conn.sendall(b"235 ok\r\n")
                    elif upper.startswith("QUIT"):
                        conn.sendall(b"221 bye\r\n")
                        return
                    else:
                        conn.sendall(b"250 ok\r\n")
        except OSError:
            return
        finally:
            conn.close()


def _closed_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def test_data_source_draft_test_new_reuse_and_override(client, pg_target):
    # Unsaved valid draft succeeds without writing a row.
    ok = client.post(
        "/data-sources/test",
        json={
            "jdbc_url": pg_target.jdbc_url,
            "driver": "postgresql",
            "username": pg_target.username,
            "password": pg_target.password,
        },
    )
    assert ok.status_code == 200, ok.text
    assert ok.json() == {"ok": True}

    with get_session_factory()() as session:
        assert session.scalars(select(DataSource)).all() == []

    # Unsaved bad port fails cleanly and redacts password.
    secret = "draft-db-s3cret"
    bad = client.post(
        "/data-sources/test",
        json={
            "jdbc_url": f"jdbc:postgresql://127.0.0.1:{_closed_port()}/missing",
            "driver": "postgresql",
            "username": "nope",
            "password": secret,
        },
    )
    assert bad.status_code == 200, bad.text
    assert bad.json()["ok"] is False
    assert bad.json()["error"]
    assert secret not in bad.text

    # Unsupported subprotocol returns a clear error.
    unsupported = client.post(
        "/data-sources/test",
        json={"jdbc_url": "jdbc:sqlserver://db.example/app", "password": secret},
    )
    assert unsupported.status_code == 200
    assert unsupported.json()["ok"] is False
    assert "sqlserver" in unsupported.json()["error"]
    assert secret not in unsupported.text

    # Save a connection, then edit-test with blank password (reuses stored password).
    created = client.post(
        "/data-sources",
        json={
            "name": "draft-pg",
            "jdbc_url": pg_target.jdbc_url,
            "driver": "postgresql",
            "username": pg_target.username,
            "password": pg_target.password,
        },
    )
    assert created.status_code == 201, created.text
    source_id = created.json()["id"]

    reused = client.post(
        "/data-sources/test",
        json={
            "connection_id": source_id,
            "jdbc_url": pg_target.jdbc_url,
            "driver": "postgresql",
            "username": pg_target.username,
        },
    )
    assert reused.status_code == 200, reused.text
    assert reused.json() == {"ok": True}

    # Edit-test with a wrong override password fails and never mutates the saved row.
    override_secret = "wrong-override-pass"
    overridden = client.post(
        "/data-sources/test",
        json={
            "connection_id": source_id,
            "jdbc_url": pg_target.jdbc_url,
            "driver": "postgresql",
            "username": pg_target.username,
            "password": override_secret,
        },
    )
    assert overridden.status_code == 200, overridden.text
    assert overridden.json()["ok"] is False
    assert override_secret not in overridden.text

    # Stored password still works after the failed override test.
    still_ok = client.post(f"/data-sources/{source_id}/test")
    assert still_ok.json() == {"ok": True}

    # Missing connection_id returns 404.
    missing = client.post(
        "/data-sources/test",
        json={"connection_id": 999999, "jdbc_url": pg_target.jdbc_url},
    )
    assert missing.status_code == 404


def test_http_draft_test_reuses_overrides_and_enforces_ssrf(client, monkeypatch):
    httpd, thread, url = _start_http_server()
    try:
        # SSRF guard blocks loopback by default when allow_private_networks is off.
        monkeypatch.setenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", "0")
        get_settings.cache_clear()
        blocked = client.post("/http-connections/test", json={"base_url": url})
        assert blocked.status_code == 200, blocked.text
        assert blocked.json() == {"ok": False, "error": "target address is not allowed"}

        # Allow loopback to verify auth reuse and override.
        monkeypatch.setenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", "1")
        get_settings.cache_clear()

        created_secret = "stored-http-token"
        created = client.post(
            "/http-connections",
            json={"name": "draft-http", "base_url": url, "password": created_secret},
        )
        assert created.status_code == 201, created.text
        conn_id = created.json()["id"]

        # Unsaved draft with Bearer password succeeds without creating a second row.
        draft_ok = client.post(
            "/http-connections/test",
            json={"base_url": url, "password": "draft-bearer-token"},
        )
        assert draft_ok.status_code == 200, draft_ok.text
        assert draft_ok.json() == {"ok": True}
        assert _AuthHttpHandler.seen_auth[-1] == "Bearer draft-bearer-token"

        # Edit draft with blank password reuses stored Bearer token.
        reused = client.post(
            "/http-connections/test",
            json={"connection_id": conn_id, "base_url": url},
        )
        assert reused.json() == {"ok": True}
        assert _AuthHttpHandler.seen_auth[-1] == f"Bearer {created_secret}"

        # Edit draft with new password overrides stored token.
        overridden = client.post(
            "/http-connections/test",
            json={"connection_id": conn_id, "base_url": url, "password": "new-override-token"},
        )
        assert overridden.json() == {"ok": True}
        assert _AuthHttpHandler.seen_auth[-1] == "Bearer new-override-token"

        with get_session_factory()() as session:
            assert len(session.scalars(select(HttpConnection)).all()) == 1

        # Missing connection_id returns 404.
        missing = client.post(
            "/http-connections/test",
            json={"connection_id": 999999, "base_url": url},
        )
        assert missing.status_code == 404
    finally:
        get_settings.cache_clear()
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


def test_smtp_draft_test_new_reuse_and_override(client):
    import base64

    sink = _SmtpAuthSink()
    try:
        # Unsaved draft succeeds without creating a DB row.
        ok = client.post(
            "/smtp-connections/test",
            json={
                "host": "127.0.0.1",
                "port": sink.port,
                "security": "none",
                "username": "mailer",
                "password": "draft-smtp-pass",
                "from_address": "ops@example.test",
            },
        )
        assert ok.status_code == 200, ok.text
        assert ok.json() == {"ok": True}
        assert base64.b64encode(b"\x00mailer\x00draft-smtp-pass").decode() in sink.logins[-1]

        with get_session_factory()() as session:
            assert session.scalars(select(SmtpConnection)).all() == []

        # Closed port fails cleanly without leaking password.
        secret = "closed-smtp-secret"
        bad = client.post(
            "/smtp-connections/test",
            json={
                "host": "127.0.0.1",
                "port": _closed_port(),
                "security": "none",
                "username": "mailer",
                "password": secret,
                "from_address": "ops@example.test",
            },
        )
        assert bad.status_code == 200
        assert bad.json()["ok"] is False
        assert secret not in bad.text

        # Save, then reuse stored password when password is omitted.
        stored_secret = "stored-smtp-pass"
        created = client.post(
            "/smtp-connections",
            json={
                "name": "draft-smtp",
                "host": "127.0.0.1",
                "port": sink.port,
                "security": "none",
                "username": "mailer",
                "password": stored_secret,
                "from_address": "ops@example.test",
            },
        )
        assert created.status_code == 201, created.text
        conn_id = created.json()["id"]

        reused = client.post(
            "/smtp-connections/test",
            json={
                "connection_id": conn_id,
                "host": "127.0.0.1",
                "port": sink.port,
                "security": "none",
                "username": "mailer",
                "from_address": "ops@example.test",
            },
        )
        assert reused.json() == {"ok": True}
        assert base64.b64encode(f"\x00mailer\x00{stored_secret}".encode()).decode() in sink.logins[-1]

        # Override password takes precedence.
        overridden = client.post(
            "/smtp-connections/test",
            json={
                "connection_id": conn_id,
                "host": "127.0.0.1",
                "port": sink.port,
                "security": "none",
                "username": "mailer",
                "password": "override-smtp-pass",
                "from_address": "ops@example.test",
            },
        )
        assert overridden.json() == {"ok": True}
        assert base64.b64encode(b"\x00mailer\x00override-smtp-pass").decode() in sink.logins[-1]

        missing = client.post(
            "/smtp-connections/test",
            json={
                "connection_id": 999999,
                "host": "127.0.0.1",
                "port": sink.port,
                "security": "none",
                "from_address": "ops@example.test",
            },
        )
        assert missing.status_code == 404
    finally:
        sink.close()


def test_host_draft_test_reuses_and_overrides_without_falling_back_to_stored_key(
    client, monkeypatch
):
    seen: list[dict[str, object]] = []

    def fake_probe_host_draft(**kwargs):
        seen.append(dict(kwargs))
        if not kwargs.get("private_key") and not kwargs.get("password"):
            return {"ok": False, "error": "host has no password or private key"}
        return {"ok": True}

    monkeypatch.setattr(connection_routes, "probe_host_draft", fake_probe_host_draft)

    # New draft with no credentials fails without writing a DB row.
    empty = client.post("/hosts/test", json={"hostname": "127.0.0.1", "port": 22})
    assert empty.status_code == 200
    assert empty.json() == {"ok": False, "error": "host has no password or private key"}
    with get_session_factory()() as session:
        assert session.scalars(select(Host)).all() == []

    # Save host with both stored private key and password.
    fake_key = "-----BEGIN OPENSSH PRIVATE KEY-----\nTEST-KEY\n-----END OPENSSH PRIVATE KEY-----\n"
    created = client.post(
        "/hosts",
        json={
            "name": "draft-host",
            "hostname": "127.0.0.1",
            "port": 22,
            "username": "ops",
            "private_key": fake_key,
            "password": "stored-ssh-pass",
        },
    )
    assert created.status_code == 201, created.text
    host_id = created.json()["id"]

    # Blank edit draft reuses stored private key.
    reused = client.post(
        "/hosts/test",
        json={"connection_id": host_id, "hostname": "127.0.0.1", "port": 2222, "username": "ops"},
    )
    assert reused.json() == {"ok": True}
    assert seen[-1]["private_key"] == fake_key
    assert seen[-1]["password"] is None
    assert seen[-1]["port"] == 2222

    # Typing a new password overrides without falling back to the stored private key.
    overridden = client.post(
        "/hosts/test",
        json={
            "connection_id": host_id,
            "hostname": "127.0.0.1",
            "port": 22,
            "username": "ops",
            "password": "new-draft-password",
        },
    )
    assert overridden.json() == {"ok": True}
    assert seen[-1]["private_key"] is None
    assert seen[-1]["password"] == "new-draft-password"

    # Missing connection_id returns 404.
    missing = client.post(
        "/hosts/test",
        json={"connection_id": 999999, "hostname": "127.0.0.1", "port": 22},
    )
    assert missing.status_code == 404


def test_draft_test_rbac_and_cross_team_scope_rejection(client, monkeypatch):
    team_a = create_team(client, "Scope Team A")
    team_b = create_team(client, "Scope Team B")
    ds = client.post(
        "/data-sources",
        json={
            "name": "team-a-ds",
            "jdbc_url": "jdbc:postgresql://127.0.0.1:5432/app",
            "team_id": team_a,
        },
    ).json()
    host = client.post(
        "/hosts",
        json={"name": "team-a-host", "hostname": "127.0.0.1", "port": 22, "team_id": team_a},
    ).json()
    http_conn = client.post(
        "/http-connections",
        json={"name": "team-a-http", "base_url": "https://team-a.example", "team_id": team_a},
    ).json()
    smtp_conn = client.post(
        "/smtp-connections",
        json={
            "name": "team-a-smtp",
            "host": "smtp.team-a.example",
            "port": 587,
            "security": "starttls",
            "from_address": "ops@team-a.example",
            "team_id": team_a,
        },
    ).json()

    # Cross-team writer is refused 403 before decrypting any stored credential.
    monkeypatch.setattr(
        connection_routes,
        "visible_connection_team_ids",
        lambda _session, _actor: {team_b},
    )
    for path, body in (
        ("/data-sources/test", {"connection_id": ds["id"], "jdbc_url": "jdbc:postgresql://127.0.0.1:5432/app"}),
        ("/hosts/test", {"connection_id": host["id"], "hostname": "127.0.0.1", "port": 22}),
        ("/http-connections/test", {"connection_id": http_conn["id"], "base_url": "https://team-a.example"}),
        (
            "/smtp-connections/test",
            {
                "connection_id": smtp_conn["id"],
                "host": "smtp.team-a.example",
                "port": 587,
                "security": "starttls",
                "from_address": "ops@team-a.example",
            },
        ),
    ):
        resp = client.post(path, json=body)
        assert resp.status_code == 403, (path, resp.status_code, resp.text)

    # Restore real scope lookup and verify viewer, operator, and service accounts are denied 403.
    monkeypatch.undo()
    set_directory(
        _FakeDirectory(
            {
                "view-draft": ("secret", ["readers"]),
                "op-draft": ("secret", ["ops"]),
            }
        )
    )
    assert client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"}).status_code == 201
    assert client.post("/role-mappings", json={"ldap_group": "ops", "role": "operator"}).status_code == 201
    assert client.post("/login-whitelist", json={"username": "view-draft"}).status_code == 201
    assert client.post("/login-whitelist", json={"username": "op-draft"}).status_code == 201

    viewer_headers = {
        "Authorization": f"Bearer {client.post('/auth/login', json={'username': 'view-draft', 'password': 'secret'}).json()['token']}"
    }
    op_headers = {
        "Authorization": f"Bearer {client.post('/auth/login', json={'username': 'op-draft', 'password': 'secret'}).json()['token']}"
    }
    folder_id = create_folder(client, "Draft probe folder")
    task_id = publish_task(client, "draft-probe-task", folder_id=folder_id)
    create_local_user(client, "editor-draft")
    grant_folder_acl(client, folder_id, "editor-draft", "Editor")
    editor_headers = login(client, "editor-draft")
    sa = client.post("/service-accounts", json={"name": "sa-draft", "dag_ids": [task_id]}).json()
    sa_token = client.post(
        "/auth/token",
        json={"client_id": sa["client_id"], "client_secret": sa["client_secret"]},
    ).json()["access_token"]
    sa_headers = {"Authorization": f"Bearer {sa_token}"}

    for headers in (viewer_headers, op_headers, editor_headers, sa_headers):
        for path, body in (
            ("/data-sources/test", {"jdbc_url": "jdbc:postgresql://127.0.0.1:5432/app"}),
            ("/hosts/test", {"hostname": "127.0.0.1", "port": 22}),
            ("/http-connections/test", {"base_url": "https://example.test"}),
            (
                "/smtp-connections/test",
                {
                    "host": "smtp.example.test",
                    "port": 587,
                    "security": "starttls",
                    "from_address": "ops@example.test",
                },
            ),
        ):
            resp = client.post(path, json=body, headers=headers)
            assert resp.status_code == 403, (path, resp.status_code, resp.text)
