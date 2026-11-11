"""Airflow-style extra JSON on JDBC and SSH connections."""

from __future__ import annotations

import io
import os
import sqlite3
from pathlib import Path

from sqlalchemy import create_engine, select, text

from app.database import _ensure_connection_extra, get_session_factory
from app.models.data_source import DataSource
from app.models.host import Host
from app.schemas import DataSourceUpdate, HostUpdate
from app.services.connection_extra import (
    probe_command_timeout,
    sql_connect_timeout,
    ssh_connect_timeout,
    valid_proxy_jump,
)
from app.services.credentials import open_sql_connection, open_ssh_launch
from app.services.ldap_auth import set_directory
from app.services.operators.process_group import Budget
from app.worker import poll_once


class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


class _Proc:
    pid = 7

    def poll(self) -> int:
        return 0

    def wait(self, timeout: float | None = None) -> int:
        return 0

    def kill(self) -> None:
        return None


def test_omitted_extra_is_empty_and_partial_update_keeps_it(client):
    created = client.post(
        "/data-sources",
        json={
            "name": "plain",
            "jdbc_url": "jdbc:sqlite::memory:",
            "password": "s3cret-db-pass",
            "extra": {"note": "keep me", "flags": [1, None]},
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()["extra"] == {"note": "keep me", "flags": [1, None]}
    assert "s3cret-db-pass" not in created.text
    with get_session_factory()() as session:
        row = session.scalars(select(DataSource).where(DataSource.name == "plain")).one()
        assert row.extra == {"note": "keep me", "flags": [1, None]}
        ciphertext = row.password_ciphertext

    untouched = DataSourceUpdate.model_validate({})
    assert "extra" not in untouched.model_fields_set
    cleared = DataSourceUpdate.model_validate({"extra": None})
    assert cleared.model_fields_set == {"extra"}
    assert cleared.extra is None

    renamed = client.patch("/data-sources/" + str(created.json()["id"]), json={"name": "plain-renamed"})
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["extra"] == {"note": "keep me", "flags": [1, None]}
    assert renamed.json()["has_password"] is True
    with get_session_factory()() as session:
        row = session.scalars(select(DataSource)).one()
        assert row.password_ciphertext == ciphertext
        assert row.extra == {"note": "keep me", "flags": [1, None]}


def test_jdbc_extra_round_trips_unknown_keys_and_rejects_bad_json(client):
    extra = {
        "connect_timeout": 12,
        "ssl": {"mode": "require"},
        "proxy": "socks5://127.0.0.1:1080",
        "proxy_jump": {"unused": True},
        "note": "keep me",
        "flags": [1, "a", None, True],
    }
    created = client.post(
        "/data-sources",
        json={"name": "warehouse", "jdbc_url": "jdbc:sqlite::memory:", "extra": extra},
    )
    assert created.status_code == 201, created.text
    assert created.json()["extra"] == extra
    listed = client.get("/data-sources")
    assert listed.json()[0]["extra"] == extra

    replaced = client.patch(
        f"/data-sources/{created.json()['id']}",
        json={"extra": {"note": "keep me", "custom": {"k": "v"}, "timeout": 4}},
    )
    assert replaced.status_code == 200, replaced.text
    assert replaced.json()["extra"] == {"note": "keep me", "custom": {"k": "v"}, "timeout": 4}
    assert replaced.json()["jdbc_url"] == "jdbc:sqlite::memory:"

    rejected = client.patch(
        f"/data-sources/{created.json()['id']}",
        json={"extra": {"connect_timeout": True}},
    )
    assert rejected.status_code == 422
    assert "connect_timeout must be an integer from 1 to 3600" in rejected.text
    assert client.get("/data-sources").json()[0]["extra"]["note"] == "keep me"

    for payload in (["nope"], "not-an-object", 3, {"connect_timeout": 10.5}, {"timeout": 0}):
        response = client.post(
            "/data-sources",
            json={"name": "bad-extra", "jdbc_url": "jdbc:sqlite::memory:", "extra": payload},
        )
        assert response.status_code == 422, payload

    broken = client.post(
        "/data-sources",
        content=b'{"name":"broken","jdbc_url":"jdbc:sqlite::memory:","extra":',
        headers={"content-type": "application/json"},
    )
    assert broken.status_code == 422
    oversized = client.post(
        "/data-sources",
        json={
            "name": "huge",
            "jdbc_url": "jdbc:sqlite::memory:",
            "extra": {"blob": "x" * 20000},
        },
    )
    assert oversized.status_code == 422
    assert "16 KB" in oversized.text
    nested: dict = {}
    cursor = nested
    for _ in range(20):
        cursor["n"] = {}
        cursor = cursor["n"]
    deep = client.post(
        "/data-sources",
        json={"name": "deep", "jdbc_url": "jdbc:sqlite::memory:", "extra": nested},
    )
    assert deep.status_code == 422
    assert "nested too deeply" in deep.text
    assert client.patch("/data-sources/999999", json={"extra": {}}).status_code == 404


def test_sqlite_timeout_uses_extra_and_defaults_when_absent(client, tmp_path, monkeypatch):
    seen: list[object] = []
    real_connect = sqlite3.connect

    def spy(database: str, *args: object, **kwargs: object) -> sqlite3.Connection:
        seen.append(kwargs.get("timeout"))
        return real_connect(database, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr("app.services.credentials.sqlite3.connect", spy)
    database = tmp_path / "warehouse.db"
    plain = client.post(
        "/data-sources",
        json={"name": "plain", "jdbc_url": f"jdbc:sqlite:{database}"},
    )
    assert plain.status_code == 201, plain.text
    assert plain.json()["extra"] == {}
    with get_session_factory()() as session:
        row = session.scalars(select(DataSource).where(DataSource.name == "plain")).one()
        assert row.extra is None
        connection = open_sql_connection(session, "plain")
        connection.close()
    assert seen == [30]
    assert sql_connect_timeout(None) == 30

    seen.clear()
    created = client.post(
        "/data-sources",
        json={
            "name": "tuned",
            "jdbc_url": f"jdbc:sqlite:{database}",
            "extra": {"timeout": 12, "ssl": False, "note": "kept"},
        },
    )
    assert created.status_code == 201, created.text
    dag = client.post("/dags", json={"name": "sql-extra"})
    assert dag.status_code == 201, dag.text
    dag_id = dag.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "read", "display_name": "read",
                        "operator": "sql_execute",
                        "config": {"data_source": "tuned", "sql": "SELECT 1"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    run = client.post(f"/dags/{dag_id}/trigger", json={})
    assert run.status_code == 201, run.text
    assert poll_once() == run.json()["id"]
    body = client.get(f"/runs/{run.json()['id']}").json()
    assert body["status"] == "success", body
    assert seen == [12]


def test_host_extra_round_trip_and_ssh_options(client, monkeypatch):
    extra = {
        "connect_timeout": 11,
        "timeout": 4,
        "ssl": False,
        "proxy_jump": "ops@jump.example:2222",
        "proxy": {"kind": "recorded"},
        "comment": "kept",
    }
    created = client.post(
        "/hosts",
        json={
            "name": "edge",
            "hostname": "203.0.113.10",
            "username": "ops",
            "password": "s3cret-ssh-pass",
            "extra": extra,
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()["extra"] == extra
    assert "s3cret-ssh-pass" not in created.text
    listed = client.get("/hosts")
    assert listed.json()[0]["extra"] == extra

    kept = client.patch(f"/hosts/{created.json()['id']}", json={"port": 2222})
    assert kept.status_code == 200, kept.text
    assert kept.json()["extra"] == extra
    assert kept.json()["port"] == 2222
    assert kept.json()["has_password"] is True

    cleared = client.patch(f"/hosts/{created.json()['id']}", json={"extra": None})
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["extra"] == {}
    with get_session_factory()() as session:
        row = session.scalars(select(Host)).one()
        assert row.extra is None
        assert row.port == 2222

    restored = client.patch(f"/hosts/{created.json()['id']}", json={"extra": extra})
    assert restored.status_code == 200, restored.text

    captured: list[list[str]] = []

    def fake_popen(args: list[str], **_kwargs: object) -> _Proc:
        captured.append(list(args))
        return _Proc()

    monkeypatch.setattr("app.services.credentials.subprocess.Popen", fake_popen)
    with get_session_factory()() as session:
        launch = open_ssh_launch(session, "edge")
        launch.start("true", io.BytesIO(), Budget.start(5))
        note = launch.extra_note
        launch.close()
    argv = captured[-1]
    assert "ConnectTimeout=11" in argv
    assert "StrictHostKeyChecking=no" in argv
    assert "ops@jump.example:2222" in argv
    assert "s3cret-ssh-pass" not in " ".join(argv)
    assert note == "ssh extra: connect_timeout=11 proxy_jump=ops@jump.example:2222 ssl=off"
    assert ssh_connect_timeout({}, probe=False) is None
    assert ssh_connect_timeout({}, probe=True) == 5
    assert probe_command_timeout(5) == 8
    assert probe_command_timeout(11) == 14

    bare = client.post(
        "/hosts",
        json={"name": "direct", "hostname": "203.0.113.11", "password": "s3cret-ssh-pass"},
    )
    assert bare.status_code == 201, bare.text
    assert bare.json()["extra"] == {}
    with get_session_factory()() as session:
        launch = open_ssh_launch(session, "direct", probe=True)
        launch.start("true", io.BytesIO(), Budget.start(5))
        assert launch.extra_note is None
        launch.close()
    direct = captured[-1]
    assert "ConnectTimeout=5" in direct
    assert "StrictHostKeyChecking=accept-new" in direct
    assert "-J" not in direct

    probed = client.post(f"/hosts/{created.json()['id']}/test")
    assert probed.status_code == 200, probed.text
    assert probed.json()["ok"] is True
    assert "s3cret-ssh-pass" not in probed.text
    probe_argv = captured[-1]
    assert "ConnectTimeout=11" in probe_argv
    assert "ops@jump.example:2222" in probe_argv

    invalid = client.post(
        "/hosts",
        json={
            "name": "bad-jump",
            "hostname": "203.0.113.12",
            "extra": {"proxy_jump": "bad host; rm -rf"},
        },
    )
    assert invalid.status_code == 422
    assert "proxy_jump must look like host" in invalid.text
    ssl_bad = client.post(
        "/hosts",
        json={"name": "bad-ssl", "hostname": "203.0.113.13", "extra": {"ssl": "yes"}},
    )
    assert ssl_bad.status_code == 422
    assert "ssl must be true or false" in ssl_bad.text
    assert HostUpdate.model_validate({}).model_fields_set == set()


def test_ssh_task_logs_wired_extra(client, tmp_path, monkeypatch):
    record = tmp_path / "argv.txt"
    bindir = tmp_path / "bin"
    bindir.mkdir()
    fake = bindir / "ssh"
    fake.write_text(
        "#!/usr/bin/env python3\n"
        "import sys\n"
        "from pathlib import Path\n"
        f"Path({str(record)!r}).write_text('\\n'.join(sys.argv))\n"
        "print('from-ssh')\n",
        encoding="utf-8",
    )
    fake.chmod(0o755)
    monkeypatch.setenv("PATH", str(bindir) + os.pathsep + os.environ.get("PATH", ""))
    created = client.post(
        "/hosts",
        json={
            "name": "edge",
            "hostname": "203.0.113.10",
            "username": "ops",
            "password": "s3cret-ssh-pass",
            "extra": {
                "connect_timeout": 9,
                "ssl": False,
                "proxy": "jump.example:22",
                "comment": "kept",
            },
        },
    )
    assert created.status_code == 201, created.text
    dag = client.post("/dags", json={"name": "ssh-extra"})
    dag_id = dag.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "remote", "display_name": "remote",
                        "operator": "ssh",
                        "config": {"host": "edge", "command": "echo hi"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    run = client.post(f"/dags/{dag_id}/trigger", json={})
    assert run.status_code == 201, run.text
    assert poll_once() == run.json()["id"]
    body = client.get(f"/runs/{run.json()['id']}").json()
    assert body["status"] == "success", body
    attempt = next(row for row in body["attempts"] if row["node_id"] == "remote")
    log = client.get(f"/runs/{run.json()['id']}/attempts/{attempt['id']}/log").json()["content"]
    assert "ssh extra: connect_timeout=9 proxy_jump=jump.example:22 ssl=off" in log
    assert "from-ssh" in log
    assert "s3cret-ssh-pass" not in log
    argv = record.read_text(encoding="utf-8")
    assert "ConnectTimeout=9" in argv
    assert "jump.example:22" in argv
    assert "StrictHostKeyChecking=no" in argv
    assert "s3cret-ssh-pass" not in argv


def test_viewer_cannot_write_extra(client):
    created = client.post(
        "/data-sources",
        json={"name": "warehouse", "jdbc_url": "jdbc:sqlite::memory:"},
    )
    source_id = created.json()["id"]
    set_directory(FakeDirectory({"view": ("secret", ["readers"])}))
    assert client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"}).status_code == 201
    assert client.post("/login-whitelist", json={"username": "view"}).status_code == 201
    logged_in = client.post("/auth/login", json={"username": "view", "password": "secret"})
    headers = {"Authorization": f"Bearer {logged_in.json()['token']}"}
    assert client.patch(f"/data-sources/{source_id}", json={"extra": {"note": "x"}}, headers=headers).status_code == 403
    assert client.patch("/hosts/1", json={"extra": {}}, headers=headers).status_code == 403


def test_legacy_tables_gain_a_null_extra_column(tmp_path: Path):
    engine = create_engine(f"sqlite:///{tmp_path / 'old.db'}")
    with engine.begin() as connection:
        connection.execute(text("CREATE TABLE data_sources (id INTEGER PRIMARY KEY, name VARCHAR NOT NULL)"))
        connection.execute(text("CREATE TABLE hosts (id INTEGER PRIMARY KEY, name VARCHAR NOT NULL)"))
        connection.execute(text("INSERT INTO data_sources (name) VALUES ('old-db')"))
        connection.execute(text("INSERT INTO hosts (name) VALUES ('old-host')"))
        _ensure_connection_extra(connection)
        _ensure_connection_extra(connection)
        source = connection.execute(text("SELECT extra FROM data_sources")).one()
        host = connection.execute(text("SELECT extra FROM hosts")).one()
    assert source[0] is None
    assert host[0] is None


def test_proxy_jump_shape():
    assert valid_proxy_jump("jump.example")
    assert valid_proxy_jump("ops@jump.example:2222")
    assert valid_proxy_jump("127.0.0.1:22")
    assert valid_proxy_jump("[::1]:22")
    for value in ("", "bad host", "host;id", "-oProxyCommand=x", "host:0", "host:99999", "user@", "@host"):
        assert valid_proxy_jump(value) is False
