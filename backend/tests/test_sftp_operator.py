from __future__ import annotations

import socket
import struct
import threading
import time
from pathlib import Path

from sqlalchemy import select

import pytest

from app.database import get_session_factory
from app.models.dag_version import DagVersion
from app.models.host import Host
from app.services import credentials
from app.services.logs import log_message
from app.services.run_files import run_dir_path
from app.services.sftp_session import SftpError, SftpSession
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

_PASSWORD = "s3cret-sftp-pass"
_HOSTNAME = "files.internal.example"
_OLD = b"OLD-REMOTE"
_CHUNK = 32 * 1024


class _Stop(Exception):
    pass


class _Conn:
    def __init__(self) -> None:
        self.handles: dict[bytes, dict] = {}
        self.nxt = 1


class FakeSftp:
    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}
        self.dirs = {"/", "/incoming"}
        self.growing: set[str] = set()
        self.listings = 0
        self.replaced_existing: list[bytes] = []
        self.fail_write_after = 0
        self.fail_read_after = 0
        self.delay_open = 0.0
        self.write_counts: dict[str, int] = {}
        self.read_counts: dict[str, int] = {}
        self.errors: list[BaseException] = []
        self._lock = threading.Lock()

    def serve(self, sock: socket.socket) -> None:
        try:
            self._loop(sock)
        except _Stop:
            return
        except Exception as exc:
            self.errors.append(exc)
        finally:
            try:
                sock.close()
            except OSError:
                pass

    def _loop(self, sock: socket.socket) -> None:
        reader = sock.makefile("rb", buffering=0)
        writer = sock.makefile("wb", buffering=0)
        conn = _Conn()
        while True:
            header = _read_n(reader, 4)
            if len(header) < 4:
                return
            length = struct.unpack(">I", header)[0]
            if length < 1 or length > 1024 * 1024:
                return
            payload = _read_n(reader, length)
            if len(payload) < length:
                return
            reply = self._dispatch(payload, conn)
            if reply is None:
                continue
            writer.write(struct.pack(">I", len(reply)) + reply)
            writer.flush()

    def _dispatch(self, payload: bytes, conn: _Conn) -> bytes | None:
        kind = payload[0]
        if kind == 1:
            return bytes([2]) + struct.pack(">I", 3)
        request_id = struct.unpack(">I", payload[1:5])[0]
        rest = payload[5:]
        if kind == 3:
            return self._open(request_id, rest, conn)
        if kind == 4:
            handle, _pos = _unpack(rest, 0)
            conn.handles.pop(handle, None)
            return _status(request_id, 0, "")
        if kind == 5:
            return self._read(request_id, rest, conn)
        if kind == 6:
            return self._write(request_id, rest, conn)
        if kind == 11:
            return self._opendir(request_id, rest, conn)
        if kind == 12:
            return self._readdir(request_id, rest, conn)
        if kind == 13:
            return self._remove(request_id, rest)
        if kind == 18:
            return self._rename(request_id, rest)
        return _status(request_id, 8, "unsupported")

    def _open(self, request_id: int, rest: bytes, conn: _Conn) -> bytes:
        if self.delay_open:
            time.sleep(self.delay_open)
            raise _Stop
        path, pos = _unpack_text(rest, 0)
        flags = struct.unpack(">I", rest[pos : pos + 4])[0]
        with self._lock:
            if path in self.dirs:
                return _status(request_id, 4, "not a directory")
            if flags & 0x2:
                self.files[path] = b""
            elif path not in self.files:
                return _status(request_id, 2, "no such file")
            handle = str(conn.nxt).encode()
            conn.nxt += 1
            conn.handles[handle] = {"path": path, "dir": False, "sent": False}
            return _handle(request_id, handle)

    def _opendir(self, request_id: int, rest: bytes, conn: _Conn) -> bytes:
        path, _pos = _unpack_text(rest, 0)
        with self._lock:
            if path in self.files or path not in self.dirs:
                return _status(request_id, 4, "not a directory")
            handle = str(conn.nxt).encode()
            conn.nxt += 1
            conn.handles[handle] = {"path": path, "dir": True, "sent": False}
            return _handle(request_id, handle)

    def _write(self, request_id: int, rest: bytes, conn: _Conn) -> bytes:
        handle, pos = _unpack(rest, 0)
        offset = struct.unpack(">Q", rest[pos : pos + 8])[0]
        data, _pos = _unpack(rest, pos + 8)
        info = conn.handles[handle]
        path = info["path"]
        with self._lock:
            self.write_counts[path] = self.write_counts.get(path, 0) + 1
            if self.fail_write_after and self.write_counts[path] >= self.fail_write_after:
                return _status(request_id, 4, "write failed")
            current = self.files.get(path, b"")
            if offset > len(current):
                current += b"\x00" * (offset - len(current))
            end = offset + len(data)
            self.files[path] = current[:offset] + data + current[end:]
            return _status(request_id, 0, "")

    def _read(self, request_id: int, rest: bytes, conn: _Conn) -> bytes:
        handle, pos = _unpack(rest, 0)
        offset = struct.unpack(">Q", rest[pos : pos + 8])[0]
        length = struct.unpack(">I", rest[pos + 8 : pos + 12])[0]
        path = conn.handles[handle]["path"]
        with self._lock:
            self.read_counts[path] = self.read_counts.get(path, 0) + 1
            if self.fail_read_after and self.read_counts[path] >= self.fail_read_after:
                return _status(request_id, 4, "read failed")
            blob = self.files[path]
            if offset >= len(blob):
                return _status(request_id, 1, "eof")
            return _data(request_id, blob[offset : offset + length])

    def _readdir(self, request_id: int, rest: bytes, conn: _Conn) -> bytes:
        handle, _pos = _unpack(rest, 0)
        info = conn.handles[handle]
        if info["sent"]:
            return _status(request_id, 1, "eof")
        info["sent"] = True
        directory = info["path"]
        with self._lock:
            self.listings += 1
            entries = [(".", 0), ("..", 0)]
            for path, data in self.files.items():
                parent, name = _split(path)
                if parent == directory:
                    entries.append((name, self._size(path, len(data))))
            for path in self.dirs:
                parent, name = _split(path)
                if parent == directory and name:
                    entries.append((name, 0))
            return _names(request_id, entries)

    def _remove(self, request_id: int, rest: bytes) -> bytes:
        path, _pos = _unpack_text(rest, 0)
        with self._lock:
            if path in self.files:
                del self.files[path]
                return _status(request_id, 0, "")
            return _status(request_id, 2, "no such file")

    def _rename(self, request_id: int, rest: bytes) -> bytes:
        old, pos = _unpack_text(rest, 0)
        new, _pos = _unpack_text(rest, pos)
        with self._lock:
            if old not in self.files:
                return _status(request_id, 2, "no such file")
            if new in self.dirs:
                return _status(request_id, 4, "not a directory")
            if new in self.files:
                self.replaced_existing.append(bytes(self.files[new]))
                return _status(request_id, 4, "file exists")
            self.files[new] = self.files.pop(old)
            return _status(request_id, 0, "")

    def _size(self, path: str, default: int) -> int:
        if path in self.growing:
            return self.listings
        return default


def _read_n(reader, count: int) -> bytes:
    chunks: list[bytes] = []
    left = count
    while left:
        block = reader.read(left)
        if not block:
            return b"".join(chunks)
        chunks.append(block)
        left -= len(block)
    return b"".join(chunks)


def _unpack(packet: bytes, pos: int) -> tuple[bytes, int]:
    length = struct.unpack(">I", packet[pos : pos + 4])[0]
    pos += 4
    return packet[pos : pos + length], pos + length


def _unpack_text(packet: bytes, pos: int) -> tuple[str, int]:
    raw, pos = _unpack(packet, pos)
    return raw.decode("utf-8"), pos


def _status(request_id: int, code: int, message: str) -> bytes:
    raw = message.encode()
    return bytes([101]) + struct.pack(">I", request_id) + struct.pack(">I", code) + struct.pack(">I", len(raw)) + raw + struct.pack(">I", 0)


def _handle(request_id: int, handle: bytes) -> bytes:
    return bytes([102]) + struct.pack(">I", request_id) + struct.pack(">I", len(handle)) + handle


def _data(request_id: int, blob: bytes) -> bytes:
    return bytes([103]) + struct.pack(">I", request_id) + struct.pack(">I", len(blob)) + blob


def _names(request_id: int, entries: list[tuple[str, int]]) -> bytes:
    parts = [bytes([104]), struct.pack(">I", request_id), struct.pack(">I", len(entries))]
    for name, size in entries:
        raw = name.encode()
        parts.append(struct.pack(">I", len(raw)) + raw)
        parts.append(struct.pack(">I", len(raw)) + raw)
        parts.append(struct.pack(">IQ", 1, size))
    return b"".join(parts)


def _split(path: str) -> tuple[str, str]:
    if path == "/":
        return "/", ""
    parent, _, name = path.rpartition("/")
    return (parent if parent else "/"), name


def _session(server: FakeSftp, *, timeout: float = 10) -> SftpSession:
    client, remote = socket.socketpair()
    threading.Thread(target=server.serve, args=(remote,), daemon=True).start()
    return SftpSession(
        client.makefile("wb", buffering=0),
        client.makefile("rb", buffering=0),
        host_name="dropbox",
        cleanup=lambda: _close_socket(client),
        timeout_seconds=timeout,
    )


def _close_socket(sock: socket.socket) -> None:
    try:
        sock.close()
    except OSError:
        return


def test_put_and_get_replace_existing_files(tmp_path: Path):
    server = FakeSftp()
    server.files["/incoming/orders.csv"] = _OLD
    local = tmp_path / "orders.csv"
    payload = b"N" * (_CHUNK + 10)
    local.write_bytes(payload)
    session = _session(server)
    try:
        size = session.put(local, "/incoming/orders.csv")
        assert size == len(payload)
        assert server.replaced_existing == [_OLD]
        assert server.files["/incoming/orders.csv"] == payload
        assert "/incoming/orders.csv.partial" not in server.files
        landed = tmp_path / "landed.csv"
        landed.write_bytes(b"OLD-LOCAL")
        got = session.get("/incoming/orders.csv", landed)
    finally:
        session.close()
    assert server.errors == []
    assert got == len(payload)
    assert landed.read_bytes() == payload
    assert not (tmp_path / "landed.csv.partial").exists()


def test_put_failure_leaves_the_remote_and_removes_the_partial(tmp_path: Path):
    server = FakeSftp()
    server.files["/incoming/orders.csv"] = _OLD
    server.fail_write_after = 2
    local = tmp_path / "orders.csv"
    local.write_bytes(b"N" * (_CHUNK + 10))
    session = _session(server)
    try:
        try:
            session.put(local, "/incoming/orders.csv")
            raised = False
        except SftpError as exc:
            raised = True
            assert exc.reason == "write failed"
    finally:
        session.close()
    assert raised
    assert server.files["/incoming/orders.csv"] == _OLD
    assert "/incoming/orders.csv.partial" not in server.files
    assert server.replaced_existing == []


def test_get_failure_leaves_the_local_file(tmp_path: Path):
    server = FakeSftp()
    server.files["/incoming/fresh.csv"] = b"R" * (_CHUNK + 10)
    server.fail_read_after = 2
    local = tmp_path / "fresh.csv"
    local.write_bytes(b"OLD-LOCAL")
    session = _session(server)
    try:
        try:
            session.get("/incoming/fresh.csv", local)
            raised = False
        except SftpError as exc:
            raised = True
            assert exc.reason == "read failed"
    finally:
        session.close()
    assert raised
    assert local.read_bytes() == b"OLD-LOCAL"
    assert not local.with_name("fresh.csv.partial").exists()
    assert server.files["/incoming/fresh.csv"] == b"R" * (_CHUNK + 10)


def test_a_directory_is_not_a_file_transfer(tmp_path: Path):
    server = FakeSftp()
    server.files["/incoming/orders.csv"] = _OLD
    local = tmp_path / "orders.csv"
    local.write_bytes(b"new")
    session = _session(server)
    try:
        try:
            session.put(local, "/incoming")
            put_raised = False
        except SftpError as exc:
            put_raised = True
            assert exc.reason == "not a directory"
        try:
            session.get("/incoming", tmp_path / "out.csv")
            get_raised = False
        except SftpError as exc:
            get_raised = True
            assert exc.reason == "not a directory"
    finally:
        session.close()
    assert put_raised and get_raised
    assert server.files["/incoming/orders.csv"] == _OLD
    assert not any(path.endswith(".partial") for path in server.files)
    assert not (tmp_path / "out.csv").exists()
    assert not (tmp_path / "out.csv.partial").exists()


def test_list_dir_returns_sizes_and_skips_dot_entries():
    server = FakeSftp()
    server.files["/incoming/orders.csv"] = b"abcd"
    server.files["/incoming/empty.csv"] = b""
    server.dirs.add("/incoming/nested")
    session = _session(server)
    try:
        entries = {entry.name: entry.size for entry in session.list_dir("/incoming")}
        try:
            session.list_dir("/incoming/orders.csv")
            raised = False
        except SftpError as exc:
            raised = True
            assert exc.reason == "not a directory"
    finally:
        session.close()
    assert raised
    assert entries == {"orders.csv": 4, "empty.csv": 0, "nested": 0}
    assert server.errors == []


def _patch(monkeypatch, server: FakeSftp) -> None:
    def fake_open(session, ref, *, cancel=None, timeout_seconds=None):
        row = credentials.find_host(session, ref)
        if row is None or not row.hostname:
            raise credentials.HostNotFound(str(ref))
        client, remote = socket.socketpair()
        threading.Thread(target=server.serve, args=(remote,), daemon=True).start()
        return SftpSession(
            client.makefile("wb", buffering=0),
            client.makefile("rb", buffering=0),
            host_name=row.name,
            process=_Proc(client),
            cancel=cancel,
            timeout_seconds=timeout_seconds,
        )

    monkeypatch.setattr("app.services.credentials.open_sftp_session", fake_open)


def _forbid(monkeypatch) -> None:
    def fail(*_args, **_kwargs):
        raise AssertionError("ssh started")

    monkeypatch.setattr("app.services.sftp_client.open_host_sftp", fail)


class _Proc:
    def __init__(self, sock: socket.socket) -> None:
        self._sock = sock
        self.stdin = sock.makefile("wb", buffering=0)
        self.stdout = sock.makefile("rb", buffering=0)
        self.pid = 222222
        self.returncode: int | None = None

    def kill(self) -> None:
        self.returncode = -9
        _close_socket(self._sock)

    def wait(self, timeout: float | None = None) -> int:
        if self.returncode is None:
            self.returncode = 0
        return self.returncode


def _host(client, name: str, **extra: object) -> None:
    created = client.post(
        "/hosts",
        json={
            "name": name,
            "hostname": _HOSTNAME,
            "port": 22,
            "username": "etl",
            "password": _PASSWORD,
            "extra": {"proxy_jump": "jump.example", "ssl": False},
            **extra,
        },
    )
    assert created.status_code == 201, created.text
    assert _PASSWORD not in created.text
    assert "password_ciphertext" not in created.text


def _source(client, database, name: str) -> None:
    created = client.post(
        "/data-sources",
        json={
            "name": name,
            "jdbc_url": database.jdbc_url,
            "driver": "postgresql",
            "username": database.username,
            "password": database.password,
        },
    )
    assert created.status_code == 201, created.text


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


def _keep(monkeypatch) -> None:
    monkeypatch.setattr("app.services.execution.remove_run_directory", lambda dag_id, run_id: None)


def _run(client, dag_id: int, inputs: dict | None = None) -> dict:
    queued = client.post(f"/dags/{dag_id}/trigger", json={} if inputs is None else {"inputs": inputs})
    assert queued.status_code == 201, queued.text
    run_id = queued.json()["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}")
    assert body.status_code == 200, body.text
    return body.json()


def _attempt(body: dict, node_id: str) -> dict:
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


def _node(operator: str, config: dict, *, node_id: str, publish: bool = False) -> dict:
    node = {"id": node_id, "display_name": node_id, "operator": operator, "config": config}
    if publish:
        # The XCom endpoint reads attempt_xcom, so a test that reads the
        # transfer's published values needs the flag on.
        node["pass_output_to_downstream"] = True
    return node


def _export_node() -> dict:
    return {
        "id": "export",
        "display_name": "export",
        "operator": "sql_export",
        "pass_output_to_downstream": True,
        "config": {"data_source": "warehouse", "format": "csv", "sql": "SELECT 'payload-line' AS body"},
    }


def _break_password(name: str) -> None:
    with get_session_factory()() as session:
        row = session.scalars(select(Host).where(Host.name == name)).one()
        row.password_ciphertext = "not-a-fernet-token"
        session.commit()


def _stored_config(dag_id: int, operator: str) -> dict:
    with get_session_factory()() as session:
        version = session.scalars(select(DagVersion).where(DagVersion.dag_id == dag_id)).one()
        node = next(item for item in version.definition["nodes"] if item["operator"] == operator)
        return node["config"]


def test_sftp_put_overwrites_and_hides_the_secret(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    server = FakeSftp()
    server.files["/incoming/orders.csv"] = _OLD
    _patch(monkeypatch, server)
    _source(client, pg_target, "warehouse")
    host_name = "box-{{ input.region }}"
    _host(client, host_name)
    dag_id = _publish(
        client,
        "sftp-put",
        [
            {
                "id": "start",
                "operator": "start",
                "display_name": "Start",
                "config": {},
                "inputs": [
                    {"name": "region", "type": "string", "required": True},
                    {"name": "name", "type": "string", "required": True},
                ],
            },
            _export_node(),
            _node(
                "sftp",
                {
                    "host": host_name,
                    "direction": "put",
                    "local_path": "{{ xcom.export.output_path }}",
                    "remote_path": "/incoming/{{ input.name }}.csv",
                },
                node_id="ship",
                publish=True,
            ),
        ],
        [{"source": "start", "target": "export"}, {"source": "export", "target": "ship"}],
    )
    body = _run(client, dag_id, {"region": "west", "name": "orders"})
    assert body["status"] == "success", body
    attempt = _attempt(body, "ship")
    values = _xcom(client, body["id"], attempt["id"])
    content, messages = _log(client, body["id"], attempt["id"])
    local = run_dir_path(dag_id, body["id"]) / values["local_path"]
    assert values["remote_path"] == "/incoming/orders.csv"
    assert values["direction"] == "put"
    assert values["byte_size"] == local.stat().st_size
    assert "/" not in values["local_path"]
    assert server.files["/incoming/orders.csv"] == local.read_bytes()
    assert server.replaced_existing == [_OLD]
    assert "/incoming/orders.csv.partial" not in server.files
    assert set(values) == {"local_path", "remote_path", "byte_size", "direction"}
    stored = _stored_config(dag_id, "sftp")
    assert set(stored) == {"host", "direction", "local_path", "remote_path"}
    assert _HOSTNAME not in stored.values()
    assert "private_key" not in stored
    assert _PASSWORD not in content
    assert _HOSTNAME not in content
    assert "box-west" not in content
    assert any(message.startswith("acquired connection slot: box-{{ input.region }}") for message in messages)
    assert any(message.startswith("running sftp: put ") and "/incoming/orders.csv" in message for message in messages)
    assert "sftp exited with code 0:" in " ".join(messages)
    assert "{{" not in next(message for message in messages if message.startswith("running sftp:"))


def test_sftp_get_overwrites_a_local_file(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    server = FakeSftp()
    server.files["/incoming/fresh.csv"] = b"NEW-BYTES-9f3"
    _patch(monkeypatch, server)
    _source(client, pg_target, "warehouse")
    _host(client, "dropbox")
    dag_id = _publish(
        client,
        "sftp-get",
        [
            _export_node(),
            _node(
                "sftp",
                {
                    "host": "dropbox",
                    "direction": "get",
                    "local_path": "{{ xcom.export.output_path }}",
                    "remote_path": "/incoming/fresh.csv",
                },
                node_id="fetch",
                publish=True,
            ),
        ],
        [{"source": "export", "target": "fetch"}],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success", body
    attempt = _attempt(body, "fetch")
    values = _xcom(client, body["id"], attempt["id"])
    content, messages = _log(client, body["id"], attempt["id"])
    landed = run_dir_path(dag_id, body["id"]) / values["local_path"]
    assert landed.read_bytes() == b"NEW-BYTES-9f3"
    assert b"payload-line" not in landed.read_bytes()
    assert not landed.with_name(landed.name + ".partial").exists()
    assert values["direction"] == "get"
    assert values["remote_path"] == "/incoming/fresh.csv"
    assert values["byte_size"] == len(b"NEW-BYTES-9f3")
    assert _PASSWORD not in content
    assert _HOSTNAME not in content
    assert any("exited with code 0:" in message for message in messages)


def test_sftp_missing_host_does_not_start_ssh(client, monkeypatch):
    _forbid(monkeypatch)
    _host(client, "dropbox")
    dag_id = _publish(client, "sftp-missing", [_node("sftp", {"direction": "put", "local_path": "a.csv", "remote_path": "/a"}, node_id="ship")])
    body = _run(client, dag_id)
    attempt = _attempt(body, "ship")
    content, messages = _log(client, body["id"], attempt["id"])
    assert attempt["status"] == "failed"
    assert "sftp failed: host is required" in messages
    assert not any("exited" in message for message in messages)
    assert _PASSWORD not in content


def test_sftp_missing_file_and_escape_do_not_start_ssh(client, monkeypatch):
    _forbid(monkeypatch)
    _host(client, "dropbox")
    missing_id = _publish(
        client,
        "sftp-missing-file",
        [
            _node(
                "sftp",
                {"host": "dropbox", "direction": "put", "local_path": "missing.csv", "remote_path": "/incoming/a.csv"},
                node_id="missing",
            )
        ],
    )
    escape_id = _publish(
        client,
        "sftp-escape",
        [
            _node(
                "sftp",
                {"host": "dropbox", "direction": "put", "local_path": "../outside.csv", "remote_path": "/incoming/a.csv"},
                node_id="escape",
            )
        ],
    )
    missing_body = _run(client, missing_id)
    escape_body = _run(client, escape_id)
    missing = _attempt(missing_body, "missing")
    escape = _attempt(escape_body, "escape")
    _missing_content, missing_messages = _log(client, missing_body["id"], missing["id"])
    _escape_content, escape_messages = _log(client, escape_body["id"], escape["id"])
    assert "sftp failed: file is missing" in missing_messages
    assert "sftp failed: path escapes the run directory" in escape_messages
    assert not any("exited" in message for message in missing_messages + escape_messages)


def test_sftp_credential_failure_hides_the_password(client, monkeypatch):
    _forbid(monkeypatch)
    _host(client, "dropbox")
    _break_password("dropbox")
    dag_id = _publish(
        client,
        "sftp-decrypt",
        [_node("sftp", {"host": "dropbox", "direction": "get", "local_path": "a.csv", "remote_path": "/a"}, node_id="ship")],
    )
    body = _run(client, dag_id)
    attempt = _attempt(body, "ship")
    content, messages = _log(client, body["id"], attempt["id"])
    assert attempt["status"] == "failed"
    assert "sftp failed: credential decrypt failed" in messages
    assert not any("exited" in message for message in messages)
    assert _PASSWORD not in content
    assert "not-a-fernet-token" not in content


def test_sftp_timeout_leaves_the_remote_file(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    server = FakeSftp()
    server.files["/incoming/orders.csv"] = _OLD
    server.delay_open = 5
    _patch(monkeypatch, server)
    _source(client, pg_target, "warehouse")
    _host(client, "dropbox")
    dag_id = _publish(
        client,
        "sftp-timeout",
        [
            _export_node(),
            _node(
                "sftp",
                {
                    "host": "dropbox",
                    "direction": "put",
                    "local_path": "{{ xcom.export.output_path }}",
                    "remote_path": "/incoming/orders.csv",
                    "timeout_seconds": 1,
                },
                node_id="ship",
            ),
        ],
        [{"source": "export", "target": "ship"}],
    )
    body = _run(client, dag_id)
    attempt = _attempt(body, "ship")
    content, messages = _log(client, body["id"], attempt["id"])
    assert attempt["status"] == "failed"
    assert "sftp exited with code 1: timeout" in messages
    assert "started sftp" in messages
    assert server.files["/incoming/orders.csv"] == _OLD
    assert not any(path.endswith(".partial") for path in server.files)
    assert _PASSWORD not in content


def test_sensor_accepts_a_file_that_was_already_stable(client, monkeypatch):
    _keep(monkeypatch)
    server = FakeSftp()
    server.files["/incoming/orders-old.csv"] = b"old"
    server.files["/incoming/orders-empty.csv"] = b""
    server.files["/incoming/notes.txt"] = b"note"
    server.growing.add("/incoming/notes.txt")
    _patch(monkeypatch, server)
    host_name = "box-{{ input.region }}"
    _host(client, host_name)
    dag_id = _publish(
        client,
        "sftp-sensor-hit",
        [
            {
                "id": "start",
                "operator": "start",
                "display_name": "Start",
                "config": {},
                "inputs": [
                    {"name": "region", "type": "string", "required": True},
                    {"name": "folder", "type": "string", "required": True},
                    {"name": "pattern", "type": "string", "required": True},
                ],
            },
            _node(
                "sftp_sensor",
                {
                    "host": host_name,
                    "remote_path": "/{{ input.folder }}",
                    "match_pattern": "{{ input.pattern }}",
                    "timeout_seconds": 20,
                },
                node_id="wait",
                publish=True,
            ),
        ],
        [{"source": "start", "target": "wait"}],
    )
    started = time.monotonic()
    body = _run(client, dag_id, {"region": "west", "folder": "incoming", "pattern": "orders-*.csv"})
    elapsed = time.monotonic() - started
    assert body["status"] == "success", body
    attempt = _attempt(body, "wait")
    values = _xcom(client, body["id"], attempt["id"])
    content, messages = _log(client, body["id"], attempt["id"])
    assert values["host"] == host_name
    assert values["matched_path"] == '["/incoming/orders-empty.csv","/incoming/orders-old.csv"]'
    assert server.listings == 2
    assert elapsed >= 4
    assert not run_dir_path(dag_id, body["id"]).exists()
    assert "box-west" not in content
    assert _HOSTNAME not in content
    assert _PASSWORD not in content
    assert any(message.startswith("acquired connection slot: box-{{ input.region }}") for message in messages)
    running = next(message for message in messages if message.startswith("running sftp_sensor:"))
    assert running == "running sftp_sensor: /incoming orders-*.csv"
    assert "sftp_sensor exited with code 0:" in " ".join(messages)


def test_sensor_changing_size_does_not_succeed(client, monkeypatch):
    server = FakeSftp()
    server.files["/incoming/grow.csv"] = b"x"
    server.growing.add("/incoming/grow.csv")
    _patch(monkeypatch, server)
    _host(client, "dropbox")
    dag_id = _publish(
        client,
        "sftp-sensor-grow",
        [
            _node(
                "sftp_sensor",
                {
                    "host": "dropbox",
                    "remote_path": "/incoming",
                    "match_pattern": "*.csv",
                    "timeout_seconds": 8,
                },
                node_id="wait",
            )
        ],
    )
    body = _run(client, dag_id)
    attempt = _attempt(body, "wait")
    content, messages = _log(client, body["id"], attempt["id"])
    assert attempt["status"] == "failed"
    assert server.listings >= 2
    assert "sftp_sensor exited with code 1: timeout" in messages
    assert _PASSWORD not in content


def test_sensor_sibling_change_is_a_miss(client, monkeypatch):
    server = FakeSftp()
    server.files["/incoming/stable.csv"] = b"same"
    server.files["/incoming/grow.csv"] = b"x"
    server.growing.add("/incoming/grow.csv")
    _patch(monkeypatch, server)
    _host(client, "dropbox")
    dag_id = _publish(
        client,
        "sftp-sensor-sibling",
        [
            _node(
                "sftp_sensor",
                {
                    "host": "dropbox",
                    "remote_path": "/incoming",
                    "match_pattern": "*.csv",
                    "timeout_seconds": 11,
                },
                node_id="wait",
            )
        ],
    )
    body = _run(client, dag_id)
    attempt = _attempt(body, "wait")
    _content, messages = _log(client, body["id"], attempt["id"])
    assert attempt["status"] == "failed"
    assert server.listings >= 3
    assert "sftp_sensor exited with code 1: timeout" in messages


def test_sensor_timeout_on_an_empty_directory(client, monkeypatch):
    server = FakeSftp()
    _patch(monkeypatch, server)
    _host(client, "dropbox")
    dag_id = _publish(
        client,
        "sftp-sensor-empty",
        [
            _node(
                "sftp_sensor",
                {
                    "host": "dropbox",
                    "remote_path": "/incoming",
                    "match_pattern": "*.csv",
                    "timeout_seconds": 1,
                },
                node_id="wait",
            )
        ],
    )
    body = _run(client, dag_id)
    attempt = _attempt(body, "wait")
    content, messages = _log(client, body["id"], attempt["id"])
    assert attempt["status"] == "failed"
    assert "sftp_sensor exited with code 1: timeout" in messages
    assert "started sftp_sensor" in messages
    assert _PASSWORD not in content


def test_sensor_missing_pattern_and_a_slash_do_not_start_ssh(client, monkeypatch):
    _forbid(monkeypatch)
    _host(client, "dropbox")
    missing_id = _publish(
        client,
        "sftp-sensor-missing",
        [_node("sftp_sensor", {"host": "dropbox", "remote_path": "/incoming"}, node_id="missing")],
    )
    slash_id = _publish(
        client,
        "sftp-sensor-slash",
        [
            _node(
                "sftp_sensor",
                {"host": "dropbox", "remote_path": "/incoming", "match_pattern": "a/b"},
                node_id="slash",
            )
        ],
    )
    missing_body = _run(client, missing_id)
    slash_body = _run(client, slash_id)
    missing = _attempt(missing_body, "missing")
    slash = _attempt(slash_body, "slash")
    _missing_log, missing_messages = _log(client, missing_body["id"], missing["id"])
    _slash_log, slash_messages = _log(client, slash_body["id"], slash["id"])
    assert "sftp_sensor failed: match pattern is required" in missing_messages
    assert "sftp_sensor failed: match pattern is invalid" in slash_messages
    assert not any("exited" in message for message in missing_messages + slash_messages)


def test_sensor_credential_failure_hides_the_password(client, monkeypatch):
    _forbid(monkeypatch)
    _host(client, "dropbox")
    _break_password("dropbox")
    dag_id = _publish(
        client,
        "sftp-sensor-decrypt",
        [_node("sftp_sensor", {"host": "dropbox", "remote_path": "/incoming", "match_pattern": "*.csv"}, node_id="wait")],
    )
    body = _run(client, dag_id)
    attempt = _attempt(body, "wait")
    content, messages = _log(client, body["id"], attempt["id"])
    assert "sftp_sensor failed: credential decrypt failed" in messages
    assert not any("exited" in message for message in messages)
    assert _PASSWORD not in content
    assert "not-a-fernet-token" not in content
