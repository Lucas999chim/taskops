from __future__ import annotations

import base64
import threading
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError

from app.database import _ensure_slot_kind_http, get_engine, get_session_factory
from app.models.connection_slot import ConnectionSlot
from app.models.http_connection import HttpConnection
from app.services.connection_gate import GateTarget, _limit, _target_of
from app.services.credentials import (
    CredentialError,
    HttpAuthIncomplete,
    open_http,
    resolve_http_connection,
)
from app.services.http_call import HttpCall

_SECRET = "s3cret-http"
_PUBLIC = {
    "id",
    "name",
    "base_url",
    "username",
    "has_password",
    "max_concurrency",
    "max_concurrency_default",
}


class _Seen(BaseHTTPRequestHandler):
    headers_seen: list[str] = []
    bodies: list[bytes] = []

    def do_GET(self) -> None:
        self._take(b"")

    def do_PUT(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        self._take(self.rfile.read(length))

    def _take(self, body: bytes) -> None:
        auth = self.headers.get("Authorization", "")
        _Seen.headers_seen.append(auth)
        payload = auth.encode("utf-8")
        _Seen.bodies.append(body)
        self.send_response(204)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Content-Type", "text/plain")
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, fmt: str, *args: object) -> None:
        return


def _server() -> tuple[ThreadingHTTPServer, threading.Thread, str]:
    _Seen.headers_seen = []
    _Seen.bodies = []
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), _Seen)
    thread = threading.Thread(target=httpd.serve_forever)
    thread.start()
    port = httpd.server_address[1]
    return httpd, thread, f"http://127.0.0.1:{port}/v1"


def _create(client, name: str, **fields: object) -> dict:
    body = {"name": name, "base_url": "https://billing.example/api", **fields}
    created = client.post("/http-connections", json=body)
    assert created.status_code == 201, created.text
    return created.json()


def test_api_never_returns_the_password_or_the_ciphertext(client):
    created = _create(client, "billing", username="ada", password=_SECRET, max_concurrency=4)
    assert set(created) == _PUBLIC
    assert created["has_password"] is True
    assert created["username"] == "ada"
    assert created["base_url"] == "https://billing.example/api"
    assert _SECRET not in str(created)
    listed = client.get("/http-connections")
    assert listed.status_code == 200, listed.text
    assert _SECRET not in listed.text
    assert "password_ciphertext" not in listed.text
    with get_session_factory()() as session:
        row = session.get(HttpConnection, created["id"])
        assert row is not None
        ciphertext = row.password_ciphertext
    assert ciphertext
    assert ciphertext not in listed.text
    assert ciphertext not in str(created)


def test_a_blank_password_on_edit_keeps_the_stored_secret(client):
    created = _create(client, "billing", username="ada", password=_SECRET)
    with get_session_factory()() as session:
        row = session.get(HttpConnection, created["id"])
        assert row is not None
        ciphertext = row.password_ciphertext
    edited = client.patch(
        f"/http-connections/{created['id']}",
        json={"base_url": "https://billing.example/v2"},
    )
    assert edited.status_code == 200, edited.text
    assert edited.json()["has_password"] is True
    assert edited.json()["base_url"] == "https://billing.example/v2"
    assert _SECRET not in edited.text
    with get_session_factory()() as session:
        row = session.get(HttpConnection, created["id"])
        assert row is not None
        assert row.password_ciphertext == ciphertext


def test_resolve_decrypts_and_discards_the_password(client):
    created = _create(client, "billing", username="ada", password=_SECRET)
    with get_session_factory()() as session:
        assert resolve_http_connection(session, "billing") is None
        call = open_http(session, created["id"])
    try:
        assert isinstance(call, HttpCall)
        assert _SECRET not in repr(call)
        assert _SECRET not in str(call)
        assert call.auth_kind() == "basic"
        assert not hasattr(call, "password")
    finally:
        call.close()
    with get_session_factory()() as session:
        row = session.get(HttpConnection, created["id"])
        assert row is not None
        row.password_ciphertext = "not-fernet"
        session.commit()
    with get_session_factory()() as session:
        with pytest.raises(CredentialError) as raised:
            resolve_http_connection(session, "billing")
    assert _SECRET not in str(raised.value)


def test_open_http_sends_basic_bearer_or_no_authorization(client):
    httpd, thread, base = _server()
    try:
        basic = _create(client, "basic", base_url=base, username="ada", password=_SECRET)
        bearer = _create(client, "bearer", base_url=base, password=_SECRET)
        plain = _create(client, "plain", base_url=base)
        with get_session_factory()() as session:
            calls = [
                open_http(session, basic["name"]),
                open_http(session, bearer["name"]),
                open_http(session, plain["name"]),
            ]
            try:
                assert [call.auth_kind() for call in calls] == ["basic", "bearer", "none"]
                for call in calls:
                    call.probe()
                    assert _SECRET not in repr(call)
            finally:
                for call in calls:
                    call.close()
        token = base64.b64encode(f"ada:{_SECRET}".encode()).decode("ascii")
        assert _Seen.headers_seen == [f"Basic {token}", f"Bearer {_SECRET}", ""]
        probed = client.post(f"/http-connections/{basic['id']}/test")
        assert probed.status_code == 200, probed.text
        assert probed.json() == {"ok": True}
        assert _SECRET not in probed.text
        assert "Authorization" not in probed.text
        assert token not in probed.text
    finally:
        httpd.shutdown()
        thread.join(timeout=5)
        httpd.server_close()


def test_username_without_a_password_does_not_decrypt_into_a_call(client):
    created = _create(client, "half", username="ada")
    assert created["has_password"] is False
    with get_session_factory()() as session:
        with pytest.raises(HttpAuthIncomplete):
            resolve_http_connection(session, "half")
    refused = client.post(f"/http-connections/{created['id']}/test")
    assert refused.status_code == 200, refused.text
    assert refused.json() == {"ok": False, "error": "username requires a password"}
    assert "ada" not in refused.json()["error"]


def test_base_url_must_be_http_and_a_duplicate_name_is_rejected(client):
    rejected = client.post(
        "/http-connections",
        json={"name": "files", "base_url": "ftp://files.example/a"},
    )
    assert rejected.status_code == 422
    userinfo = client.post(
        "/http-connections",
        json={"name": "files", "base_url": "https://ada:s3cret@files.example/a"},
    )
    assert userinfo.status_code == 422
    created = _create(client, "files")
    again = client.post(
        "/http-connections",
        json={"name": "files", "base_url": "https://files.example"},
    )
    assert again.status_code == 409
    removed = client.delete(f"/http-connections/{created['id']}")
    assert removed.status_code == 204


def test_a_referenced_http_connection_cannot_be_deleted(client):
    created = _create(client, "billing")
    dag = client.post("/dags", json={"name": "uses-http"})
    assert dag.status_code == 201, dag.text
    version = client.post(
        f"/dags/{dag.json()['id']}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "call",
                        "display_name": "call",
                        "operator": "bash",
                        "config": {"command": "true", "http_connection": "billing"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    refused = client.delete(f"/http-connections/{created['id']}")
    assert refused.status_code == 409
    assert refused.json()["detail"]["tasks"][0]["name"] == "uses-http"


def test_http_connection_seat_limit_is_not_a_host_limit(client):
    created = _create(client, "billing", max_concurrency=3)
    other = _create(client, "plain")
    with get_session_factory()() as session:
        assert _limit(
            session,
            GateTarget(kind="http_connection", connection_id=created["id"], name="billing"),
        ) == 3
        assert _limit(
            session,
            GateTarget(kind="http_connection", connection_id=other["id"], name="plain"),
        ) == 10
        found = _target_of(
            session,
            ConnectionSlot(
                attempt_id=1,
                run_id=1,
                worker_id="worker",
                connection_kind="http_connection",
                connection_id=created["id"],
                state="waiting",
                polled_at=datetime(2026, 1, 1),
            ),
        )
        assert found == GateTarget(kind="http_connection", connection_id=created["id"], name="billing")
        with pytest.raises(AssertionError):
            _target_of(
                session,
                ConnectionSlot(
                    attempt_id=1,
                    run_id=1,
                    worker_id="worker",
                    connection_kind="queue",
                    connection_id=created["id"],
                    state="waiting",
                    polled_at=datetime(2026, 1, 1),
                ),
            )


def test_fresh_slot_check_includes_http_connection(client):
    engine = get_engine()
    if engine.dialect.name == "sqlite":
        with engine.connect() as connection:
            sql = connection.execute(
                text(
                    "SELECT sql FROM sqlite_master "
                    "WHERE type = 'table' AND name = 'connection_slots'"
                )
            ).scalar()
    else:
        from sqlalchemy import inspect

        sql = " ".join(
            constraint.get("sqltext") or ""
            for constraint in inspect(engine).get_check_constraints("connection_slots")
        )
    assert isinstance(sql, str)
    assert "http_connection" in sql


def test_old_slot_check_is_rebuilt_to_allow_http_connection(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'old.db'}")
    with engine.begin() as connection:
        connection.execute(text("CREATE TABLE runs (id INTEGER PRIMARY KEY)"))
        connection.execute(text("CREATE TABLE attempts (id INTEGER PRIMARY KEY)"))
        connection.execute(text("INSERT INTO runs (id) VALUES (1)"))
        connection.execute(text("INSERT INTO attempts (id) VALUES (1), (2)"))
        connection.execute(
            text(
                """
                CREATE TABLE connection_slots (
                    id INTEGER NOT NULL PRIMARY KEY,
                    attempt_id INTEGER NOT NULL UNIQUE,
                    run_id INTEGER NOT NULL,
                    worker_id VARCHAR(255) NOT NULL,
                    connection_kind VARCHAR(16) NOT NULL,
                    connection_id INTEGER NOT NULL,
                    state VARCHAR(8) NOT NULL,
                    polled_at DATETIME NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
                    CONSTRAINT ck_connection_slots_kind CHECK (
                        connection_kind IN ('data_source', 'host')
                    )
                )
                """
            )
        )
        connection.execute(
            text(
                """
                INSERT INTO connection_slots (
                    id, attempt_id, run_id, worker_id, connection_kind,
                    connection_id, state, polled_at
                ) VALUES (1, 1, 1, 'worker', 'data_source', 4, 'held', '2020-01-01')
                """
            )
        )
        with pytest.raises(IntegrityError):
            connection.execute(
                text(
                    """
                    INSERT INTO connection_slots (
                        id, attempt_id, run_id, worker_id, connection_kind,
                        connection_id, state, polled_at
                    ) VALUES (2, 2, 1, 'worker', 'http_connection', 9, 'waiting', '2020-01-01')
                    """
                )
            )
        _ensure_slot_kind_http(connection)
        connection.execute(
            text(
                """
                INSERT INTO connection_slots (
                    id, attempt_id, run_id, worker_id, connection_kind,
                    connection_id, state, polled_at
                ) VALUES (2, 2, 1, 'worker', 'http_connection', 9, 'waiting', '2020-01-01')
                """
            )
        )
        sql = connection.execute(
            text("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connection_slots'")
        ).scalar()
        indexes = set(
            connection.execute(
                text("SELECT name FROM sqlite_master WHERE type = 'index'")
            ).scalars()
        )
        count = connection.execute(text("SELECT COUNT(*) FROM connection_slots")).scalar()
    assert isinstance(sql, str)
    assert "http_connection" in sql
    assert "uq_connection_slots_one_held_per_run" in indexes
    assert "ix_connection_slots_target" in indexes
    assert count == 2
    with engine.begin() as connection:
        _ensure_slot_kind_http(connection)
        assert connection.execute(text("SELECT COUNT(*) FROM connection_slots")).scalar() == 2
