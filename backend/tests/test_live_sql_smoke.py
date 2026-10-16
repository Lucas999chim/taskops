"""Live MySQL and PostgreSQL smoke for the connectivity test and sql_execute.

These tests open real PyMySQL and psycopg connections. They do not mock
``connect``. Oracle is out of scope. CI does not start MySQL or PostgreSQL.

``LIVE_SQL`` unset: skip a server that is not accepting TCP connections.
``LIVE_SQL=1``: fail when a server is down.
``LIVE_SQL=0``: skip even when a server is listening.

Start the servers from the repo root:

    docker compose --profile live-sql up -d --wait mysql postgres
"""

from __future__ import annotations

import os
import re
import socket
from dataclasses import dataclass
from urllib.parse import quote

import psycopg
import pymysql
import pytest

from app.services import sql_driver
from app.services.logs import log_message
from app.worker import poll_once

_OFF = {"0", "false", "no", "off"}
_ON = {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class LiveTarget:
    driver: str
    label: str
    host: str
    port: int
    database: str
    user: str
    password: str

    @property
    def jdbc_url(self) -> str:
        host = f"[{self.host}]" if ":" in self.host and not self.host.startswith("[") else self.host
        database = quote(self.database, safe="")
        if self.driver == "mysql":
            return f"jdbc:mysql://{host}:{self.port}/{database}"
        if self.driver == "postgresql":
            return f"jdbc:postgresql://{host}:{self.port}/{database}"
        raise AssertionError(self.driver)


def live_sql_action(flag: str | None, reachable: bool) -> str:
    """Return run, skip, fail, or invalid for one live server."""
    normalized = "" if flag is None else flag.strip().lower()
    if normalized == "":
        return "run" if reachable else "skip"
    if normalized in _OFF:
        return "skip"
    if normalized in _ON:
        return "fail" if not reachable else "run"
    return "invalid"


def server_reachable(host: str, port: int, timeout: float = 1.5) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def test_live_sql_action_skips_only_when_the_server_is_absent_or_disabled():
    assert live_sql_action(None, reachable=False) == "skip"
    assert live_sql_action("", reachable=False) == "skip"
    assert live_sql_action("0", reachable=True) == "skip"
    assert live_sql_action("false", reachable=False) == "skip"
    assert live_sql_action(None, reachable=True) == "run"
    assert live_sql_action("1", reachable=True) == "run"
    assert live_sql_action("yes", reachable=False) == "fail"
    assert live_sql_action("maybe", reachable=True) == "invalid"


def test_closed_tcp_port_counts_as_a_missing_live_server():
    assert server_reachable("127.0.0.1", 1, timeout=0.3) is False


def _setting(name: str, default: str) -> str:
    if name not in os.environ:
        return default
    return os.environ[name]


def _port(name: str, default: int) -> int:
    raw = _setting(name, str(default)).strip()
    if not raw.isdigit():
        pytest.fail(f"{name} must be an integer port")
    value = int(raw)
    if value < 1 or value > 65535:
        pytest.fail(f"{name} must be a port from 1 to 65535")
    return value


def _mysql_target() -> LiveTarget:
    return LiveTarget(
        driver="mysql",
        label="MySQL",
        host=_setting("LIVE_SQL_MYSQL_HOST", "127.0.0.1").strip() or "127.0.0.1",
        port=_port("LIVE_SQL_MYSQL_PORT", 3306),
        database=_setting("LIVE_SQL_MYSQL_DATABASE", "orchestrator"),
        user=_setting("LIVE_SQL_MYSQL_USER", "orchestrator"),
        password=_setting("LIVE_SQL_MYSQL_PASSWORD", "live-sql-secret"),
    )


def _postgres_target() -> LiveTarget:
    return LiveTarget(
        driver="postgresql",
        label="PostgreSQL",
        host=_setting("LIVE_SQL_POSTGRES_HOST", "127.0.0.1").strip() or "127.0.0.1",
        port=_port("LIVE_SQL_POSTGRES_PORT", 5432),
        database=_setting("LIVE_SQL_POSTGRES_DATABASE", "orchestrator"),
        user=_setting("LIVE_SQL_POSTGRES_USER", "orchestrator"),
        password=_setting("LIVE_SQL_POSTGRES_PASSWORD", "live-sql-secret"),
    )


def _require(target: LiveTarget) -> LiveTarget:
    if target.host == "":
        pytest.fail(f"{target.label} host is empty")
    if target.database == "":
        pytest.fail(f"{target.label} database name is empty")
    action = live_sql_action(os.environ.get("LIVE_SQL"), server_reachable(target.host, target.port))
    where = f"{target.host}:{target.port}"
    if action == "skip":
        flag = os.environ.get("LIVE_SQL", "").strip().lower()
        if flag in _OFF:
            pytest.skip("LIVE_SQL=0 skips the live MySQL and PostgreSQL smoke")
        pytest.skip(
            f"{target.label} is not accepting connections at {where}. "
            "Start it with `docker compose --profile live-sql up -d --wait mysql postgres` "
            "from the repo root. CI does not start MySQL or PostgreSQL. "
            "Set LIVE_SQL=1 to fail instead of skip."
        )
    if action == "fail":
        pytest.fail(
            f"LIVE_SQL=1 but {target.label} is not accepting connections at {where}. "
            "Start it with `docker compose --profile live-sql up -d --wait mysql postgres`."
        )
    if action == "invalid":
        pytest.fail("LIVE_SQL must be 1 to require the live servers or 0 to skip them")
    if action != "run":
        raise AssertionError(action)
    return target


def _assert_real_drivers() -> None:
    assert sql_driver.pymysql.connect is pymysql.connect
    assert sql_driver.psycopg.connect is psycopg.connect


def _run_select_one(client, source_name: str, password: str) -> str:
    dag = client.post("/dags", json={"name": f"live-{source_name}"})
    assert dag.status_code == 201, dag.text
    dag_id = dag.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "read",
                        "operator": "sql_execute",
                        "config": {"data_source": source_name, "sql": "SELECT 1"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    run = client.post(f"/dags/{dag_id}/trigger", json={})
    assert run.status_code == 201, run.text
    run_id = run.json()["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    attempt = next(row for row in body["attempts"] if row["node_id"] == "read")
    log = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log").json()["content"]
    if password:
        assert password not in log
    messages = [log_message(line) for line in log.splitlines()]
    assert "SELECT 1" in messages
    assert any(_sql_cell(message, "1") for message in messages), log
    assert "ok" in messages
    assert "1 row" in messages
    return log


def _sql_cell(message: str, value: str) -> bool:
    return re.fullmatch(rf"\|\s*{re.escape(value)}\s*\|", message) is not None


def _exercise(client, target: LiveTarget) -> None:
    _assert_real_drivers()
    created = client.post(
        "/data-sources",
        json={
            "name": f"live-{target.driver}",
            "jdbc_url": target.jdbc_url,
            "driver": target.label,
            "username": target.user,
            "password": target.password,
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()["driver"] == target.driver
    if target.password:
        assert target.password not in created.text
    source_id = created.json()["id"]
    probed = client.post(f"/data-sources/{source_id}/test")
    assert probed.status_code == 200, probed.text
    assert probed.json() == {"ok": True}, probed.text
    if target.password:
        assert target.password not in probed.text
    _run_select_one(client, f"live-{target.driver}", target.password)


@pytest.mark.live_sql
def test_live_mysql_probe_and_sql_execute(client):
    _exercise(client, _require(_mysql_target()))


@pytest.mark.live_sql
def test_live_postgresql_probe_and_sql_execute(client):
    _exercise(client, _require(_postgres_target()))
