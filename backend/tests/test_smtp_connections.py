from __future__ import annotations

import socket
import threading
from datetime import datetime

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError

from app.database import _ensure_slot_kind_smtp, get_engine, get_session_factory
from app.models.connection_slot import ConnectionSlot
from app.models.smtp_connection import SmtpConnection
from app.services.connection_gate import GateTarget, _limit, _target_of
from app.services.credentials import (
    CredentialError,
    SmtpAuthIncomplete,
    open_smtp,
    resolve_smtp_connection,
)

_SECRET = "s3cret-smtp"
_PUBLIC = {
    "id",
    "name",
    "host",
    "port",
    "security",
    "username",
    "has_password",
    "from_address",
    "max_concurrency",
    "max_concurrency_default",
}


class SmtpSink:
    def __init__(self) -> None:
        self.messages: list[bytes] = []
        self.sessions = 0
        self.authenticated = 0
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
            self.sessions += 1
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
                    self.authenticated += 1
                    conn.sendall(b"235 ok\r\n")
                elif upper.startswith("MAIL FROM"):
                    conn.sendall(b"250 ok\r\n")
                elif upper.startswith("RCPT TO"):
                    conn.sendall(b"250 ok\r\n")
                elif upper == "DATA":
                    conn.sendall(b"354 go\r\n")
                    message, buffer = _read_data(conn, buffer)
                    self.messages.append(message)
                    conn.sendall(b"250 queued\r\n")
                elif upper == "QUIT":
                    conn.sendall(b"221 bye\r\n")
                    return
                elif upper == "NOOP" or upper.startswith("RSET"):
                    conn.sendall(b"250 ok\r\n")
                else:
                    conn.sendall(b"502 not implemented\r\n")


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


def _create(client, name: str, **fields: object) -> dict:
    body = {"name": name, "host": "smtp.example.com", "from_address": "notices@example.com", **fields}
    created = client.post("/smtp-connections", json=body)
    assert created.status_code == 201, created.text
    return created.json()


def test_api_never_returns_the_password_or_the_ciphertext(client):
    created = _create(
        client,
        "billing",
        username="ada",
        password=_SECRET,
        max_concurrency=4,
        port=2525,
        security="none",
    )
    assert set(created) == _PUBLIC
    assert created["has_password"] is True
    assert created["username"] == "ada"
    assert created["host"] == "smtp.example.com"
    assert created["port"] == 2525
    assert created["security"] == "none"
    assert created["from_address"] == "notices@example.com"
    assert created["max_concurrency"] == 4
    assert _SECRET not in str(created)
    assert "password_ciphertext" not in created
    listed = client.get("/smtp-connections")
    assert listed.status_code == 200, listed.text
    assert _SECRET not in listed.text
    assert "password_ciphertext" not in listed.text
    with get_session_factory()() as session:
        row = session.get(SmtpConnection, created["id"])
        assert row is not None
        ciphertext = row.password_ciphertext
    assert ciphertext
    assert ciphertext not in listed.text
    assert ciphertext not in str(created)


def test_defaults_and_a_blank_password_on_edit_keeps_the_stored_secret(client):
    created = _create(client, "billing", username="ada", password=_SECRET)
    assert created["port"] == 587
    assert created["security"] == "starttls"
    with get_session_factory()() as session:
        row = session.get(SmtpConnection, created["id"])
        assert row is not None
        ciphertext = row.password_ciphertext
    edited = client.patch(
        f"/smtp-connections/{created['id']}",
        json={"host": "mail.example.com", "from_address": "desk@example.com", "port": 465, "security": "ssl"},
    )
    assert edited.status_code == 200, edited.text
    body = edited.json()
    assert body["has_password"] is True
    assert body["host"] == "mail.example.com"
    assert body["from_address"] == "desk@example.com"
    assert body["port"] == 465
    assert body["security"] == "ssl"
    assert _SECRET not in edited.text
    assert "password_ciphertext" not in body
    with get_session_factory()() as session:
        row = session.get(SmtpConnection, created["id"])
        assert row is not None
        assert row.password_ciphertext == ciphertext


def test_resolve_does_not_open_smtp_and_a_bad_ciphertext_stays_hidden(client):
    sink = SmtpSink()
    try:
        created = _create(
            client,
            "billing",
            host="127.0.0.1",
            port=sink.port,
            security="none",
            username="ada",
            password=_SECRET,
        )
        with get_session_factory()() as session:
            assert resolve_smtp_connection(session, "billing") == "notices@example.com"
            assert resolve_smtp_connection(session, created["id"]) == "notices@example.com"
        assert sink.sessions == 0
        assert sink.messages == []
    finally:
        sink.close()
    with get_session_factory()() as session:
        row = session.get(SmtpConnection, created["id"])
        assert row is not None
        row.password_ciphertext = "not-fernet"
        session.commit()
    with get_session_factory()() as session:
        with pytest.raises(CredentialError) as raised:
            resolve_smtp_connection(session, "billing")
    assert _SECRET not in str(raised.value)


def test_probe_opens_a_session_and_does_not_send(client):
    sink = SmtpSink()
    try:
        plain = _create(client, "plain", host="127.0.0.1", port=sink.port, security="none")
        signed = _create(
            client,
            "signed",
            host="127.0.0.1",
            port=sink.port,
            security="none",
            username="ada",
            password=_SECRET,
        )
        probed = client.post(f"/smtp-connections/{plain['id']}/test")
        assert probed.status_code == 200, probed.text
        assert probed.json() == {"ok": True}
        assert _SECRET not in probed.text
        authed = client.post(f"/smtp-connections/{signed['id']}/test")
        assert authed.status_code == 200, authed.text
        assert authed.json() == {"ok": True}
        assert _SECRET not in authed.text
        assert sink.messages == []
        assert sink.authenticated == 1
        assert sink.sessions == 2
    finally:
        sink.close()


def test_username_without_a_password_does_not_open_smtp(client):
    sink = SmtpSink()
    try:
        created = _create(client, "half", host="127.0.0.1", port=sink.port, security="none", username="ada")
        assert created["has_password"] is False
        with get_session_factory()() as session:
            with pytest.raises(SmtpAuthIncomplete):
                resolve_smtp_connection(session, "half")
        refused = client.post(f"/smtp-connections/{created['id']}/test")
        assert refused.status_code == 200, refused.text
        assert refused.json() == {"ok": False, "error": "username requires a password"}
        assert _SECRET not in refused.text
        assert "ada" not in refused.json()["error"]
        assert sink.sessions == 0
        assert sink.messages == []
    finally:
        sink.close()


def test_tls_modes_fail_closed_against_a_plain_sink(client):
    sink = SmtpSink()
    try:
        starttls = _create(client, "starttls", host="127.0.0.1", port=sink.port, security="starttls")
        ssl = _create(client, "ssl", host="127.0.0.1", port=sink.port, security="ssl")
        for row in (starttls, ssl):
            probed = client.post(f"/smtp-connections/{row['id']}/test")
            assert probed.status_code == 200, probed.text
            body = probed.json()
            assert body["ok"] is False
            assert body["error"]
            assert _SECRET not in probed.text
        assert sink.messages == []
    finally:
        sink.close()


def test_host_mailbox_and_duplicate_name_are_rejected(client):
    rejected = client.post(
        "/smtp-connections",
        json={"name": "files", "host": "smtp.example.com", "from_address": "not an address"},
    )
    assert rejected.status_code == 422
    spaced = client.post(
        "/smtp-connections",
        json={"name": "files", "host": "has space", "from_address": "desk@example.com"},
    )
    assert spaced.status_code == 422
    created = _create(client, "files")
    again = client.post(
        "/smtp-connections",
        json={"name": "files", "host": "smtp.example.com", "from_address": "desk@example.com"},
    )
    assert again.status_code == 409
    removed = client.delete(f"/smtp-connections/{created['id']}")
    assert removed.status_code == 204
    gone = client.delete(f"/smtp-connections/{created['id']}")
    assert gone.status_code == 404


def test_a_referenced_smtp_connection_cannot_be_deleted(client):
    created = _create(client, "billing")
    dag = client.post("/dags", json={"name": "uses-smtp"})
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
                        "config": {"command": "true", "smtp_connection": "billing"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    refused = client.delete(f"/smtp-connections/{created['id']}")
    assert refused.status_code == 409
    assert refused.json()["detail"]["tasks"][0]["name"] == "uses-smtp"


def test_smtp_connection_seat_limit_is_not_a_host_limit(client):
    created = _create(client, "billing", max_concurrency=3)
    other = _create(client, "plain")
    with get_session_factory()() as session:
        assert _limit(
            session,
            GateTarget(kind="smtp_connection", connection_id=created["id"], name="billing"),
        ) == 3
        assert _limit(
            session,
            GateTarget(kind="smtp_connection", connection_id=other["id"], name="plain"),
        ) == 10
        found = _target_of(
            session,
            ConnectionSlot(
                attempt_id=1,
                run_id=1,
                worker_id="worker",
                connection_kind="smtp_connection",
                connection_id=created["id"],
                state="waiting",
                polled_at=datetime(2026, 1, 1),
            ),
        )
        assert found == GateTarget(kind="smtp_connection", connection_id=created["id"], name="billing")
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


def test_fresh_slot_check_includes_smtp_connection(client):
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
    assert "smtp_connection" in sql


def test_old_slot_check_is_rebuilt_to_allow_smtp_connection(tmp_path):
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
                        connection_kind IN ('data_source', 'host', 'http_connection')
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
                ) VALUES (1, 1, 1, 'worker', 'http_connection', 4, 'held', '2020-01-01')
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
                    ) VALUES (2, 2, 1, 'worker', 'smtp_connection', 9, 'waiting', '2020-01-01')
                    """
                )
            )
        _ensure_slot_kind_smtp(connection)
        connection.execute(
            text(
                """
                INSERT INTO connection_slots (
                    id, attempt_id, run_id, worker_id, connection_kind,
                    connection_id, state, polled_at
                ) VALUES (2, 2, 1, 'worker', 'smtp_connection', 9, 'waiting', '2020-01-01')
                """
            )
        )
        sql = connection.execute(
            text("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connection_slots'")
        ).scalar()
        indexes = set(
            connection.execute(text("SELECT name FROM sqlite_master WHERE type = 'index'")).scalars()
        )
        count = connection.execute(text("SELECT COUNT(*) FROM connection_slots")).scalar()
    assert isinstance(sql, str)
    assert "smtp_connection" in sql
    assert "http_connection" in sql
    assert "uq_connection_slots_one_held_per_run" in indexes
    assert "ix_connection_slots_target" in indexes
    assert count == 2
    with engine.begin() as connection:
        _ensure_slot_kind_smtp(connection)
        assert connection.execute(text("SELECT COUNT(*) FROM connection_slots")).scalar() == 2
