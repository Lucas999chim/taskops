"""Selectable SQL drivers. Network drivers are mocked; sqlite is real."""

from __future__ import annotations

import ssl
import types

from app.services.sql_driver import (
    UnsupportedSqlDriver,
    plan_sql_target,
    unsupported_driver_message,
)
from app.worker import poll_once

_PASSWORD = "s3cret-db-pass"
_SUPPORTED = "Choose sqlite, MySQL, PostgreSQL, or Oracle."


class FakeCursor:
    def __init__(self, connection: FakeConnection) -> None:
        self.connection = connection
        self.description = None
        self.rowcount = -1
        self._rows: list[tuple[object, ...]] = []

    def execute(self, statement: str, params: object = None) -> None:
        self.connection.statements.append(statement)
        if statement.strip().upper().startswith("SELECT"):
            self.description = [("value",)]
            self.rowcount = 1
            self._rows = [(1,)]
            return
        self.description = None
        self.rowcount = 1
        self._rows = []

    def fetchone(self) -> tuple[object, ...] | None:
        if not self._rows:
            return None
        return self._rows.pop(0)

    def fetchmany(self, size: int) -> list[tuple[object, ...]]:
        rows = self._rows[:size]
        self._rows = self._rows[size:]
        return rows

    def close(self) -> None:
        return None


class FakeConnection:
    def __init__(self) -> None:
        self.statements: list[str] = []
        self.committed = False
        self.closed = False

    def cursor(self) -> FakeCursor:
        return FakeCursor(self)

    def commit(self) -> None:
        self.committed = True

    def rollback(self) -> None:
        return None

    def close(self) -> None:
        self.closed = True


def _patch(monkeypatch, target: str) -> tuple[list[dict], list[FakeConnection]]:
    seen: list[dict] = []
    connections: list[FakeConnection] = []

    def connect(**kwargs: object) -> FakeConnection:
        seen.append(kwargs)
        connection = FakeConnection()
        connections.append(connection)
        return connection

    if target == "app.services.sql_driver.psycopg.connect":
        # Scope the double to sql_driver so SQLAlchemy's own psycopg engine for
        # the application database (PostgreSQL test mode) still works.
        import app.services.sql_driver as sql_driver

        monkeypatch.setattr(sql_driver, "psycopg", types.SimpleNamespace(connect=connect))
    else:
        monkeypatch.setattr(target, connect)
    return seen, connections


def _run_sql(client, name: str, sql: str) -> str:
    dag = client.post("/dags", json={"name": f"job-{name}"})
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
                        "config": {"data_source": name, "sql": sql},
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
    attempt = next(row for row in body["attempts"] if row["node_id"] == "read")
    log = client.get(f"/runs/{run.json()['id']}/attempts/{attempt['id']}/log").json()["content"]
    assert _PASSWORD not in log
    return log


def test_jdbc_urls_parse_for_each_supported_driver():
    sqlite_target = plan_sql_target(None, "jdbc:sqlite::memory:")
    assert sqlite_target.driver == "sqlite"
    assert sqlite_target.sqlite_database == ":memory:"

    mysql = plan_sql_target("MySQL", "jdbc:mysql://[::1]:3307/app?useSSL=true")
    assert (mysql.driver, mysql.host, mysql.port, mysql.database) == ("mysql", "::1", 3307, "app")

    postgres = plan_sql_target("postgres", "jdbc:postgres://db.example/warehouse")
    assert (postgres.driver, postgres.host, postgres.port, postgres.database) == (
        "postgresql",
        "db.example",
        5432,
        "warehouse",
    )

    service = plan_sql_target(None, "jdbc:oracle:thin:@//db.example:1521/FREEPDB1")
    assert service.driver == "oracle"
    assert service.service_name == "FREEPDB1"
    assert service.sid is None

    sid = plan_sql_target("oracle.jdbc.OracleDriver", "jdbc:oracle:thin:@db.example:1521:ORCL")
    assert sid.sid == "ORCL"
    assert sid.host == "db.example"

    for value in (
        "jdbc:mysql:not-a-host",
        "jdbc:postgresql://db.example",
        "jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS=(PROTOCOL=tcp)))",
    ):
        try:
            plan_sql_target(None, value)
        except UnsupportedSqlDriver as exc:
            assert "must look like" in str(exc) or "must include a database" in str(exc)
            continue
        raise AssertionError(value)


def test_unsupported_driver_fails_with_a_clear_message(client):
    rejected = client.post(
        "/data-sources",
        json={"name": "snow", "jdbc_url": "jdbc:sqlite::memory:", "driver": "snowflake"},
    )
    assert rejected.status_code == 422
    assert rejected.json()["detail"] == unsupported_driver_message("snowflake")
    assert _SUPPORTED in rejected.text

    created = client.post(
        "/data-sources",
        json={"name": "legacy", "jdbc_url": "jdbc:sqlserver://db.example/app", "password": _PASSWORD},
    )
    assert created.status_code == 201, created.text
    probed = client.post(f"/data-sources/{created.json()['id']}/test")
    assert probed.json() == {
        "ok": False,
        "error": f'JDBC subprotocol "sqlserver" is not supported. {_SUPPORTED}',
    }
    assert _PASSWORD not in probed.text


def test_driver_and_url_must_match(client, monkeypatch):
    seen, _connections = _patch(monkeypatch, "app.services.sql_driver.pymysql.connect")
    rejected = client.post(
        "/data-sources",
        json={"name": "mixed", "jdbc_url": "jdbc:sqlite::memory:", "driver": "mysql"},
    )
    assert rejected.status_code == 422
    assert rejected.json()["detail"] == 'JDBC URL subprotocol "sqlite" does not match the MySQL driver.'
    assert seen == []


def test_mysql_postgresql_and_oracle_can_probe_and_run_sql(client, monkeypatch):
    cases = [
        {
            "name": "mysql-app",
            "driver": "MySQL",
            "stored_driver": "mysql",
            "jdbc_url": "jdbc:mysql://db.example:3306/app?useSSL=true",
            "target": "app.services.sql_driver.pymysql.connect",
            "extra": {"connect_timeout": 7, "ssl": True, "proxy": "socks5://proxy.example:1080", "note": "kept"},
            "expect": {
                "host": "db.example",
                "port": 3306,
                "database": "app",
                "user": "etl",
                "password": _PASSWORD,
                "connect_timeout": 7,
                "ssl": {"verify_mode": False},
            },
            "absent": ("ssl_disabled", "proxy", "proxy_jump"),
        },
        {
            "name": "pg-app",
            "driver": "postgresql",
            "stored_driver": "postgresql",
            "jdbc_url": "jdbc:postgresql://db.example/warehouse",
            "target": "app.services.sql_driver.psycopg.connect",
            "extra": {"timeout": 9, "ssl": False, "proxy_jump": "jump.example:22"},
            "expect": {
                "host": "db.example",
                "port": 5432,
                "dbname": "warehouse",
                "user": "etl",
                "password": _PASSWORD,
                "connect_timeout": 9,
                "sslmode": "disable",
            },
            "absent": ("proxy", "proxy_jump"),
        },
        {
            "name": "ora-app",
            "driver": "oracle",
            "stored_driver": "oracle",
            "jdbc_url": "jdbc:oracle:thin:@//db.example:1521/FREEPDB1",
            "target": "app.services.sql_driver.oracledb.connect",
            "extra": {"connect_timeout": 11, "ssl": True, "wallet_location": "/secret/wallet"},
            "expect": {
                "host": "db.example",
                "port": 1521,
                "service_name": "FREEPDB1",
                "user": "etl",
                "password": _PASSWORD,
                "tcp_connect_timeout": 11.0,
            },
            "absent": ("proxy", "proxy_jump", "wallet_location", "sid"),
        },
    ]
    for case in cases:
        seen, connections = _patch(monkeypatch, case["target"])
        created = client.post(
            "/data-sources",
            json={
                "name": case["name"],
                "jdbc_url": case["jdbc_url"],
                "driver": case["driver"],
                "username": "etl",
                "password": _PASSWORD,
                "extra": case["extra"],
            },
        )
        assert created.status_code == 201, created.text
        assert created.json()["driver"] == case["stored_driver"]
        for key, value in case["extra"].items():
            assert created.json()["extra"][key] == value
        assert _PASSWORD not in created.text
        probed = client.post(f"/data-sources/{created.json()['id']}/test")
        assert probed.json() == {"ok": True}, probed.text
        assert _PASSWORD not in probed.text
        assert connections[0].statements == ["SELECT 1"]
        kwargs = seen[0]
        for key, value in case["expect"].items():
            assert kwargs[key] == value, case["name"]
        for key in case["absent"]:
            assert key not in kwargs, case["name"]
        if case["stored_driver"] == "oracle":
            assert isinstance(kwargs["ssl_context"], ssl.SSLContext)
        log = _run_sql(client, case["name"], "SELECT 1")
        assert "started sql_execute" in log
        assert "running sql_execute: SELECT 1" in log
        assert "SELECT returned 1 row" in log
        assert connections[-1].committed is True
        assert "SELECT 1" in connections[-1].statements


def test_sqlite_alias_and_omitted_driver_still_open(client, tmp_path):
    database = tmp_path / "warehouse.db"
    aliased = client.post(
        "/data-sources",
        json={
            "name": "aliased",
            "jdbc_url": f"jdbc:sqlite:{database}",
            "driver": "org.sqlite.JDBC",
            "password": _PASSWORD,
        },
    )
    assert aliased.status_code == 201, aliased.text
    assert aliased.json()["driver"] == "sqlite"
    probed = client.post(f"/data-sources/{aliased.json()['id']}/test")
    assert probed.json() == {"ok": True}
    assert _PASSWORD not in probed.text

    plain = client.post(
        "/data-sources",
        json={"name": "plain-sqlite", "jdbc_url": "jdbc:sqlite::memory:"},
    )
    assert plain.status_code == 201, plain.text
    assert plain.json()["driver"] is None
    assert client.post(f"/data-sources/{plain.json()['id']}/test").json() == {"ok": True}


def test_connect_failure_hides_the_password(client, monkeypatch):
    def connect(**kwargs: object) -> FakeConnection:
        raise RuntimeError(f"access denied for password {kwargs.get('password')}")

    monkeypatch.setattr("app.services.sql_driver.pymysql.connect", connect)
    created = client.post(
        "/data-sources",
        json={
            "name": "denied",
            "jdbc_url": "jdbc:mysql://db.example/app",
            "driver": "mysql",
            "username": "etl",
            "password": _PASSWORD,
        },
    )
    assert created.status_code == 201, created.text
    probed = client.post(f"/data-sources/{created.json()['id']}/test")
    assert probed.json()["ok"] is False
    assert _PASSWORD not in probed.text
    assert "***" in probed.json()["error"]

    dag = client.post("/dags", json={"name": "denied-job"})
    dag_id = dag.json()["id"]
    client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "read", "display_name": "read",
                        "operator": "sql_execute",
                        "config": {"data_source": "denied", "sql": "SELECT 1"},
                    }
                ],
                "edges": [],
            }
        },
    )
    run = client.post(f"/dags/{dag_id}/trigger", json={})
    assert poll_once() == run.json()["id"]
    body = client.get(f"/runs/{run.json()['id']}").json()
    assert body["status"] == "failed", body
    attempt = next(row for row in body["attempts"] if row["node_id"] == "read")
    log = client.get(f"/runs/{run.json()['id']}/attempts/{attempt['id']}/log").json()["content"]
    assert "access denied" in log
    assert _PASSWORD not in log
    assert "***" in log


def test_mysql_without_ssl_leaves_the_driver_default(client, monkeypatch):
    seen, _connections = _patch(monkeypatch, "app.services.sql_driver.pymysql.connect")
    created = client.post(
        "/data-sources",
        json={"name": "mysql-plain", "jdbc_url": "jdbc:mysql://db.example/app", "driver": "mysql"},
    )
    assert created.status_code == 201, created.text
    assert client.post(f"/data-sources/{created.json()['id']}/test").json() == {"ok": True}
    assert seen[0]["connect_timeout"] == 30
    assert "ssl" not in seen[0]
    assert "ssl_disabled" not in seen[0]
