from __future__ import annotations

import os
import socket
import subprocess
import tempfile
import threading
import time
from pathlib import Path

import paramiko
import pytest
from paramiko.sftp import SFTP_FAILURE, SFTP_NO_SUCH_FILE, SFTP_OK, SFTP_PERMISSION_DENIED

from app.config import Settings, get_settings
from app.database import get_session_factory
from app.services.credentials import open_sftp_session, open_ssh_launch
from app.services.logs import log_message
from app.services.operators.process_group import Budget, rlimit_preexec
from app.services.operators.sftp_sensor import _Timeout, parse_watch, poll_until_stable
from app.services.run_files import run_dir_path
from app.worker import poll_once

_PASSWORD = "s3cret-sftp-pass"
_USER = "qa75"


class _Auth(paramiko.ServerInterface):
    def get_allowed_auths(self, username: str) -> str:
        return "password"

    def check_auth_password(self, username: str, password: str) -> int:
        if username == _USER and password == _PASSWORD:
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_channel_request(self, kind: str, chanid: int) -> int:
        if kind == "session":
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED


class _Tally:
    def __init__(self) -> None:
        self.lists = 0
        self.tick: dict[str, int] = {}
        self.lock = threading.Lock()


class _Files(paramiko.SFTPServerInterface):
    def __init__(self, server: object, root: Path, grow: set[str], tally: _Tally) -> None:
        self.root = root
        self.grow = grow
        self.tally = tally

    def _real(self, path: str) -> Path:
        relative = path.lstrip("/")
        candidate = (self.root / relative).resolve()
        root = self.root.resolve()
        if candidate != root and root not in candidate.parents:
            raise OSError(path)
        return candidate

    def list_folder(self, path: str):
        folder = self._real(path)
        if not folder.is_dir():
            return SFTP_PERMISSION_DENIED
        rows = []
        with self.tally.lock:
            self.tally.lists += 1
            for name in sorted(os.listdir(folder)):
                attr = paramiko.SFTPAttributes.from_stat(os.stat(folder / name), filename=name)
                if name in self.grow:
                    self.tally.tick[name] = self.tally.tick.get(name, 0) + 1
                    attr.st_size = self.tally.tick[name]
                rows.append(attr)
        return rows

    def stat(self, path: str):
        return self.lstat(path)

    def lstat(self, path: str):
        candidate = self._real(path)
        if not candidate.exists():
            return SFTP_NO_SUCH_FILE
        return paramiko.SFTPAttributes.from_stat(candidate.stat())

    def open(self, path: str, flags: int, attr: object):
        candidate = self._real(path)
        if candidate.is_dir():
            return SFTP_PERMISSION_DENIED
        writing = bool(flags & (os.O_WRONLY | os.O_RDWR))
        if writing and flags & os.O_APPEND:
            mode = "ab"
        elif writing and flags & (os.O_TRUNC | os.O_CREAT):
            mode = "wb"
        elif writing:
            mode = "r+b"
        else:
            mode = "rb"
        try:
            candidate.parent.mkdir(parents=True, exist_ok=True)
            stream = open(candidate, mode)
        except OSError:
            return SFTP_NO_SUCH_FILE
        handle = paramiko.SFTPHandle(flags)
        if "r" in mode or "+" in mode:
            handle.readfile = stream
        if any(mark in mode for mark in ("w", "a", "+")):
            handle.writefile = stream
        return handle

    def remove(self, path: str) -> int:
        candidate = self._real(path)
        if not candidate.is_file():
            return SFTP_NO_SUCH_FILE
        candidate.unlink()
        return SFTP_OK

    def rename(self, oldpath: str, newpath: str) -> int:
        old = self._real(oldpath)
        new = self._real(newpath)
        if not old.exists():
            return SFTP_NO_SUCH_FILE
        if new.exists():
            return SFTP_FAILURE
        old.rename(new)
        return SFTP_OK


class _Server:
    def __init__(self, root: Path, grow: set[str]) -> None:
        self.root = root
        self.tally = _Tally()
        self.grow = grow
        self._stop = threading.Event()
        self._key = paramiko.RSAKey.generate(2048)
        self._sock = socket.socket()
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen(16)
        self.port = int(self._sock.getsockname()[1])
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self) -> None:
        self._sock.settimeout(0.2)
        while not self._stop.is_set():
            try:
                conn, _addr = self._sock.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    def _handle(self, conn: socket.socket) -> None:
        transport = paramiko.Transport(conn)
        transport.add_server_key(self._key)
        transport.set_subsystem_handler(
            "sftp",
            paramiko.SFTPServer,
            _Files,
            self.root,
            self.grow,
            self.tally,
        )
        try:
            transport.start_server(server=_Auth())
        except Exception:
            transport.close()
            return
        while transport.is_active() and not self._stop.is_set():
            time.sleep(0.05)
        transport.close()

    def close(self) -> None:
        self._stop.set()
        try:
            self._sock.close()
        except OSError:
            return


class _Cancel:
    def __init__(self) -> None:
        self.cancelled = False

    def wait(self, timeout: float) -> bool:
        time.sleep(timeout)
        return self.cancelled


def _lwp_count() -> int:
    user = os.environ.get("USER") or "ubuntu"
    text = subprocess.check_output(["ps", "-u", user, "-L", "--no-headers"], text=True)
    return text.count("\n")


def _hold_past_cap() -> threading.Event:
    stop = threading.Event()
    started = 0
    while _lwp_count() <= 64:
        threading.Thread(target=stop.wait, daemon=True).start()
        started += 1
        if started > 256:
            raise AssertionError("could not raise the uid thread count past 64")
    return stop


def _use_default_nproc(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPERATOR_RLIMIT_NPROC", "64")
    get_settings.cache_clear()
    assert Settings.model_fields["operator_rlimit_nproc"].default == 64
    assert get_settings().operator_rlimit_nproc == 64


@pytest.fixture()
def crowded(monkeypatch: pytest.MonkeyPatch):
    if os.geteuid() == 0:
        pytest.fail("root is exempt from RLIMIT_NPROC, so this regression cannot run as root")
    _use_default_nproc(monkeypatch)
    stop = _hold_past_cap()
    assert _lwp_count() > 64
    yield
    stop.set()
    get_settings.cache_clear()


def _host(client, name: str, port: int) -> int:
    created = client.post(
        "/hosts",
        json={
            "name": name,
            "hostname": "127.0.0.1",
            "port": port,
            "username": _USER,
            "password": _PASSWORD,
            "extra": {"ssl": False, "connect_timeout": 5},
        },
    )
    assert created.status_code == 201, created.text
    assert _PASSWORD not in created.text
    assert "password_ciphertext" not in created.text
    return int(created.json()["id"])


def _askpass(directory: Path) -> Path:
    directory.mkdir()
    secret = directory / "secret"
    secret.write_text(_PASSWORD, encoding="utf-8")
    os.chmod(secret, 0o600)
    script = directory / "askpass"
    quoted = "'" + str(secret).replace("'", "'\\''") + "'"
    script.write_text("#!/bin/sh\ncat " + quoted + "\n", encoding="utf-8")
    os.chmod(script, 0o700)
    return script


def test_askpass_fork_fails_and_the_in_process_session_overwrites(
    client,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    crowded: None,
):
    monkeypatch.setattr("app.services.sftp_client._open_jump", _no_ssh)
    root = tmp_path / "remote"
    incoming = root / "incoming"
    incoming.mkdir(parents=True)
    original = b"original overwrite target\n"
    (incoming / "overwrite-me.txt").write_bytes(original)
    server = _Server(root, set())
    host_id = _host(client, "qa-sftp", server.port)
    try:
        _assert_old_sftp_cannot_fork(server.port, _askpass(tmp_path / "ask"))
        _assert_launch_cannot_fork(host_id)
        _assert_put_and_get_overwrite(host_id, incoming, original, tmp_path)
    finally:
        server.close()


def test_sensor_stable_zero_growing_and_timeout(client, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, crowded: None):
    monkeypatch.setattr("app.services.operators.sftp_sensor.SENSOR_POLL_SECONDS", 0.05)
    root = tmp_path / "remote"
    incoming = root / "incoming"
    incoming.mkdir(parents=True)
    (incoming / "stable.txt").write_bytes(b"already-there")
    (incoming / "stable-empty.txt").write_bytes(b"")
    (incoming / "grow.txt").write_bytes(b"x")
    server = _Server(root, {"grow.txt"})
    host_id = _host(client, "qa-sensor", server.port)
    try:
        with get_session_factory()() as session:
            sftp = open_sftp_session(session, host_id, cancel=_Cancel(), timeout_seconds=3)
        try:
            before = server.tally.lists
            matched = poll_until_stable(
                sftp,
                parse_watch({"host": "qa-sensor", "remote_path": "/incoming", "match_pattern": "stable*.txt"}),
                timeout_seconds=2,
                cancel=_Cancel(),
            )
            assert matched == ("/incoming/stable-empty.txt", "/incoming/stable.txt")
            assert server.tally.lists - before == 2
            with pytest.raises(_Timeout):
                poll_until_stable(
                    sftp,
                    parse_watch({"host": "qa-sensor", "remote_path": "/incoming", "match_pattern": "grow.txt"}),
                    timeout_seconds=0.35,
                    cancel=_Cancel(),
                )
            with pytest.raises(_Timeout):
                poll_until_stable(
                    sftp,
                    parse_watch({"host": "qa-sensor", "remote_path": "/incoming", "match_pattern": "missing-*.txt"}),
                    timeout_seconds=0.35,
                    cancel=_Cancel(),
                )
        finally:
            sftp.close()
    finally:
        server.close()


def test_operator_transfer_log_omits_the_password(client, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, crowded: None):
    monkeypatch.setattr("app.services.execution.remove_run_directory", lambda dag_id, run_id: None)
    root = tmp_path / "remote"
    incoming = root / "incoming"
    incoming.mkdir(parents=True)
    (incoming / "orders.csv").write_bytes(b"OLD-REMOTE")
    (incoming / "fresh.csv").write_bytes(b"NEW-BYTES-9f3")
    server = _Server(root, set())
    try:
        _host(client, "qa-log", server.port)
        _source(client, tmp_path / "warehouse.db")
        dag_id = _publish(client)
        body = _run(client, dag_id)
        assert body["status"] == "success", body
        put = _attempt(body, "ship")
        got = _attempt(body, "fetch")
        exported = _attempt(body, "export")
        put_log, put_messages = _log(client, body["id"], put["id"])
        get_log, get_messages = _log(client, body["id"], got["id"])
        name = _xcom(client, body["id"], exported["id"])["output_path"]
        local = run_dir_path(dag_id, body["id"]) / name
        assert (incoming / "orders.csv").read_bytes() != b"OLD-REMOTE"
        assert b"payload-line" in (incoming / "orders.csv").read_bytes()
        assert local.read_bytes() == b"NEW-BYTES-9f3"
        assert "sftp exited with code 0:" in " ".join(put_messages + get_messages)
        for content in (put_log, get_log, body):
            assert _PASSWORD not in str(content)
            assert "password_ciphertext" not in str(content)
    finally:
        server.close()


def _source(client, database: Path) -> None:
    created = client.post(
        "/data-sources",
        json={"name": "warehouse", "jdbc_url": f"jdbc:sqlite:{database}", "driver": "sqlite", "password": "pw"},
    )
    assert created.status_code == 201, created.text


def _publish(client) -> int:
    created = client.post("/dags", json={"name": "sftp-live", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "export",
                        "display_name": "export",
                        "operator": "sql_export",
                        "pass_output_to_downstream": True,
                        "config": {
                            "data_source": "warehouse",
                            "format": "csv",
                            "filename_prefix": "out",
                            "sql": "SELECT 'payload-line' AS body",
                        },
                    },
                    {
                        "id": "ship",
                        "display_name": "ship",
                        "operator": "sftp",
                        "config": {
                            "host": "qa-log",
                            "direction": "put",
                            "local_path": "{{ xcom.export.output_path }}",
                            "remote_path": "/incoming/orders.csv",
                        },
                    },
                    {
                        "id": "fetch",
                        "display_name": "fetch",
                        "operator": "sftp",
                        "config": {
                            "host": "qa-log",
                            "direction": "get",
                            "local_path": "{{ xcom.export.output_path }}",
                            "remote_path": "/incoming/fresh.csv",
                        },
                    },
                ],
                "edges": [
                    {"source": "export", "target": "ship"},
                    {"source": "export", "target": "fetch"},
                    {"source": "ship", "target": "fetch"},
                ],
            }
        },
    )
    assert version.status_code == 201, version.text
    return dag_id


def _run(client, dag_id: int) -> dict:
    queued = client.post(f"/dags/{dag_id}/trigger", json={})
    assert queued.status_code == 201, queued.text
    run_id = queued.json()["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}")
    assert body.status_code == 200, body.text
    return body.json()


def _attempt(body: dict, node_id: str) -> dict:
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _xcom(client, run_id: int, attempt_id: int) -> dict:
    response = client.get(f"/runs/{run_id}/xcom")
    assert response.status_code == 200, response.text
    match = next(row for row in response.json()["attempts"] if row["attempt_id"] == attempt_id)
    assert match["xcom"]["status"] == "ok", match["xcom"]
    return match["xcom"]["values"]


def _log(client, run_id: int, attempt_id: int) -> tuple[str, list[str]]:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    content = response.json()["content"]
    return content, [log_message(line) for line in content.splitlines()]


def test_jump_keeps_the_password_off_the_command(client, monkeypatch: pytest.MonkeyPatch):
    _use_default_nproc(monkeypatch)
    captured: list[tuple[list[str], dict[str, str], object]] = []

    def fake_popen(argv, **kwargs):
        env = kwargs.get("env") or {}
        captured.append((list(argv), dict(env), kwargs.get("preexec_fn")))
        raise OSError("boom")

    monkeypatch.setattr("app.services.sftp_client.subprocess.Popen", fake_popen)
    created = client.post(
        "/hosts",
        json={
            "name": "qa-jump",
            "hostname": "127.0.0.1",
            "port": 1,
            "username": _USER,
            "password": _PASSWORD,
            "extra": {"ssl": False, "proxy_jump": "jump.example", "connect_timeout": 5},
        },
    )
    assert created.status_code == 201, created.text
    host_id = int(created.json()["id"])
    with get_session_factory()() as session:
        with pytest.raises(OSError, match="failed to start") as raised:
            open_sftp_session(session, host_id, cancel=_Cancel(), timeout_seconds=3)
    assert _PASSWORD not in str(raised.value)
    argv, env, preexec = captured[0]
    text = " ".join(argv)
    assert "jump.example" in text
    assert "-W" in argv
    assert "127.0.0.1:1" in text
    assert _PASSWORD not in text
    assert all(_PASSWORD not in value for value in env.values())
    assert "SSH_ASKPASS" in env
    assert preexec is None


def _no_ssh(*_args, **_kwargs):
    raise AssertionError("ssh started")


def _assert_old_sftp_cannot_fork(port: int, askpass: Path) -> None:
    env = os.environ.copy()
    env["SSH_ASKPASS"] = str(askpass)
    env["SSH_ASKPASS_REQUIRE"] = "force"
    env["DISPLAY"] = "none"
    env.pop("SSH_AUTH_SOCK", None)
    completed = subprocess.run(
        [
            "ssh",
            "-F",
            "/dev/null",
            "-p",
            str(port),
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            "UserKnownHostsFile=/dev/null",
            "-o",
            "GlobalKnownHostsFile=/dev/null",
            "-o",
            "BatchMode=no",
            "-o",
            "PreferredAuthentications=password",
            "-o",
            "PubkeyAuthentication=no",
            "-o",
            "NumberOfPasswordPrompts=1",
            "-o",
            "ConnectTimeout=5",
            "-s",
            f"{_USER}@127.0.0.1",
            "sftp",
        ],
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        preexec_fn=rlimit_preexec(Budget.start(8)),
        timeout=8,
    )
    text = completed.stderr.decode(errors="replace")
    assert "ssh_askpass: fork: Resource temporarily unavailable" in text
    assert _PASSWORD not in text
    assert completed.returncode != 0


def _assert_launch_cannot_fork(host_id: int) -> None:
    buf = tempfile.TemporaryFile()
    with get_session_factory()() as session:
        launch = open_ssh_launch(session, host_id)
    try:
        process = launch.start("true", buf, Budget.start(8))
        process.wait(timeout=8)
    finally:
        launch.close()
    buf.seek(0)
    text = buf.read().decode(errors="replace")
    buf.close()
    assert "ssh_askpass: fork: Resource temporarily unavailable" in text
    assert _PASSWORD not in text


def _assert_put_and_get_overwrite(host_id: int, incoming: Path, original: bytes, tmp_path: Path) -> None:
    payload = b"replaced by the new session\n"
    local = tmp_path / "upload.txt"
    local.write_bytes(payload)
    with get_session_factory()() as session:
        sftp = open_sftp_session(session, host_id, cancel=_Cancel(), timeout_seconds=8)
    try:
        written = sftp.put(local, "/incoming/overwrite-me.txt")
        assert written == len(payload)
        assert (incoming / "overwrite-me.txt").read_bytes() == payload
        assert original not in (incoming / "overwrite-me.txt").read_bytes()
        assert not (incoming / "overwrite-me.txt.partial").exists()
        landed = tmp_path / "landed.txt"
        landed.write_bytes(b"OLD-LOCAL")
        read = sftp.get("/incoming/overwrite-me.txt", landed)
    finally:
        sftp.close()
    assert read == len(payload)
    assert landed.read_bytes() == payload
    assert not landed.with_name("landed.txt.partial").exists()
