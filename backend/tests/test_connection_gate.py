from __future__ import annotations

import threading
import time
from collections.abc import Callable

import pytest
from sqlalchemy import select, text

from app.config import get_settings
from app.database import get_engine, get_session_factory, init_db, reset_engine
from app.models.connection_slot import ConnectionSlot
from app.models.run import Run
from app.services.connection_gate import GateTarget, target_for
from app.worker import poll_once

SPIN_SQL = (
    "WITH RECURSIVE c(x) AS ("
    "SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 500000000"
    ") SELECT max(x) FROM c"
)
WAIT_MESSAGE = 'Connection "warehouse" is busy (1/1), waiting for a free slot…'


def _until(check: Callable[[], object], *, timeout: float = 10, what: str = "condition") -> object:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}")


def _source(client, database, **fields: object) -> dict:
    created = client.post(
        "/data-sources",
        json={"name": "warehouse", "jdbc_url": database.jdbc_url, "driver": "postgresql", "username": database.username, "password": database.password, **fields},
    )
    assert created.status_code == 201, created.text
    return created.json()


def _dag(client, name: str, nodes: list[dict]) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions", json={"definition": {"nodes": nodes, "edges": []}}
    )
    assert version.status_code == 201, version.text
    return dag_id


def _sql(node_id: str, sql: str) -> dict:
    return {
        "id": node_id,
        "display_name": node_id,
        "operator": "sql_execute",
        "config": {"data_source": "warehouse", "sql": sql, "timeout_seconds": 30},
    }


def _bash(node_id: str) -> dict:
    return {
        "id": node_id,
        "display_name": node_id,
        "operator": "bash",
        "config": {"command": f"echo {node_id}"},
    }


def _hold(client) -> tuple[int, threading.Thread]:
    dag_id = _dag(client, "holder", [_sql("spin", SPIN_SQL)])
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    worker = threading.Thread(target=poll_once)
    worker.start()
    try:
        # Node-mode claims mark the attempt running before the executor takes
        # its connection seat, so wait for both sides of that handoff.
        _until(
            lambda: _attempt(client, run_id, "spin").get("status") == "running"
            and _slots() == [(run_id, "held")],
            what="seat",
        )
    except AssertionError:
        _release(client, run_id, worker)
        raise
    return run_id, worker


def _release(client, run_id: int, worker: threading.Thread) -> None:
    assert client.post(f"/runs/{run_id}/cancel").status_code == 200
    worker.join(timeout=10)
    assert worker.is_alive() is False


def _attempt(client, run_id: int, node_id: str) -> dict:
    body = client.get(f"/runs/{run_id}").json()
    return next((row for row in body["attempts"] if row["node_id"] == node_id), {})


def _log(client, run_id: int, attempt_id: int) -> str:
    return client.get(f"/runs/{run_id}/attempts/{attempt_id}/log").json()["content"]


def _debug(client, nodes: list[dict]) -> dict:
    dag_id = _dag(client, f"debug-{len(nodes)}-{time.monotonic_ns()}", nodes)
    started = time.monotonic()
    response = client.post(f"/dags/{dag_id}/debug", json={})
    assert response.status_code == 201, response.text
    assert time.monotonic() - started < 5
    return response.json()


def _slots() -> list[tuple[int, str]]:
    with get_session_factory()() as session:
        return [
            (row.run_id, row.state)
            for row in session.scalars(select(ConnectionSlot).order_by(ConnectionSlot.id))
        ]


def _heartbeat(run_id: int):
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        assert run is not None
        return run.heartbeat_at


def test_full_connection_parks_sql_while_a_sibling_runs_and_cancel_frees_the_seat(client, tmp_path, pg_target):
    source = _source(client, pg_target, max_concurrency=1)
    holder, worker = _hold(client)
    try:
        assert _slots() == [(holder, "held")]

        probe = client.post(f"/data-sources/{source['id']}/test")
        assert probe.status_code == 200, probe.text
        assert probe.json()["ok"] is True

        dry_dag = _dag(client, "dry", [_sql("read", "SELECT 1")])
        dry = client.post(f"/dags/{dry_dag}/dry-run", json={})
        assert dry.status_code == 201, dry.text
        assert dry.json()["status"] == "success"
        assert all(row["connection_wait"] is None for row in dry.json()["attempts"])
        assert _slots() == [(holder, "held")]

        parked = _debug(client, [_sql("read", "SELECT 1"), _bash("side")])
        run_id = parked["id"]
        assert parked["status"] == "running"
        read = next(row for row in parked["attempts"] if row["node_id"] == "read")
        assert read["status"] == "queued"
        assert read["connection_wait"] == {
            "kind": "data_source",
            "connection": "warehouse",
            "in_use": 1,
            "limit": 1,
            "message": WAIT_MESSAGE,
        }

        _until(lambda: _attempt(client, run_id, "side").get("status") == "success", what="sibling")
        read = _attempt(client, run_id, "read")
        assert read["status"] == "queued"
        assert read["connection_wait"]["message"] == WAIT_MESSAGE
        assert client.get(f"/runs/{run_id}").json()["status"] == "running"
        waiting_line = f"waiting for connection slot: {WAIT_MESSAGE}"
        assert _log(client, run_id, read["id"]).count(waiting_line) == 1
    finally:
        _release(client, holder, worker)

    _until(
        lambda: client.get(f"/runs/{run_id}").json()["status"] == "success",
        what="parked run to finish after the seat is freed",
    )
    read = _attempt(client, run_id, "read")
    assert read["status"] == "success"
    assert read["connection_wait"] is None
    log = _log(client, run_id, read["id"])
    assert "acquired connection slot: warehouse (1/1)" in log
    assert log.index("acquired connection slot") < log.index("started sql_execute")
    assert _slots() == []


def test_parked_wait_does_not_write_heartbeat_and_unset_limit_uses_the_default(
    client, tmp_path, monkeypatch, pg_target
):
    monkeypatch.setenv("WORKER_HEARTBEAT_INTERVAL_SECONDS", "3600")
    monkeypatch.setenv("CONNECTION_MAX_CONCURRENCY_DEFAULT", "1")
    get_settings.cache_clear()
    source = _source(client, pg_target)
    assert source["max_concurrency"] is None
    assert source["max_concurrency_default"] == 1
    holder, worker = _hold(client)
    try:
        parked = _debug(client, [_sql("read", "SELECT 1"), _bash("side")])
        run_id = parked["id"]
        _until(lambda: _attempt(client, run_id, "side").get("status") == "success", what="sibling")
        before = _heartbeat(run_id)
        time.sleep(2.5)
        assert _heartbeat(run_id) == before
        read = _attempt(client, run_id, "read")
        assert read["connection_wait"]["message"] == WAIT_MESSAGE
    finally:
        _release(client, holder, worker)
    _until(lambda: client.get(f"/runs/{run_id}").json()["status"] == "success", what="finish")


def test_queued_formal_run_does_not_take_a_seat(client, tmp_path, pg_target):
    _source(client, pg_target, max_concurrency=1)
    queued_dag = _dag(client, "queued", [_sql("read", "SELECT 1")])
    queued = client.post(f"/dags/{queued_dag}/trigger", json={})
    assert queued.status_code == 201, queued.text
    assert queued.json()["status"] == "queued"
    assert _slots() == []

    finished = _debug(client, [_sql("read", "SELECT 1")])
    assert finished["status"] == "success"
    assert all(row["connection_wait"] is None for row in finished["attempts"])
    assert _slots() == []


def test_target_for_counts_sql_and_ssh_with_a_command_only(client, tmp_path, pg_target):
    source = _source(client, pg_target)
    host = client.post("/hosts", json={"name": "box", "hostname": "127.0.0.1"})
    assert host.status_code == 201, host.text
    sql = {"operator": "sql_execute", "config": {"data_source": "warehouse", "sql": "SELECT 1"}}
    assert target_for(sql, dry_run=False) == GateTarget("data_source", source["id"], "warehouse")
    assert target_for(sql, dry_run=True) is None

    ssh = {"operator": "ssh", "config": {"host": "box", "command": "uptime"}}
    assert target_for(ssh, dry_run=False) == GateTarget("host", host.json()["id"], "box")
    assert target_for(ssh, dry_run=True) is None
    for command in ("", "   \n", None):
        blank = {"operator": "ssh", "config": {"host": "box", "command": command}}
        assert target_for(blank, dry_run=False) is None

    missing = {"operator": "sql_execute", "config": {"data_source": "nope", "sql": "SELECT 1"}}
    assert target_for(missing, dry_run=False) is None
    assert target_for({"operator": "bash", "config": {"command": "true"}}, dry_run=False) is None


@pytest.mark.parametrize(
    ("path", "body"),
    [
        ("/data-sources", {"name": "ds", "jdbc_url": "jdbc:postgresql://127.0.0.1:5432/orchestrator"}),
        ("/hosts", {"name": "h", "hostname": "127.0.0.1"}),
    ],
)
def test_max_concurrency_is_an_integer_of_at_least_one_and_null_means_default(client, path, body):
    for bad in (0, -1, 1.5, "many"):
        rejected = client.post(path, json={**body, "max_concurrency": bad})
        assert rejected.status_code == 422, (bad, rejected.text)

    created = client.post(path, json=body)
    assert created.status_code == 201, created.text
    row = created.json()
    assert row["max_concurrency"] is None
    assert row["max_concurrency_default"] == 10

    patched = client.patch(f"{path}/{row['id']}", json={"max_concurrency": 3})
    assert patched.status_code == 200, patched.text
    assert patched.json()["max_concurrency"] == 3
    untouched = client.patch(f"{path}/{row['id']}", json={"name": f"{body['name']}-2"})
    assert untouched.json()["max_concurrency"] == 3
    assert client.patch(f"{path}/{row['id']}", json={"max_concurrency": 0}).status_code == 422
    cleared = client.patch(f"{path}/{row['id']}", json={"max_concurrency": None})
    assert cleared.json()["max_concurrency"] is None


def test_unversioned_connections_fail_fast(pg_schema_engine, monkeypatch):
    engine = pg_schema_engine
    with engine.begin() as connection:
        connection.execute(
            text(
                """
                CREATE TABLE data_sources (
                    id SERIAL PRIMARY KEY,
                    name VARCHAR(255) NOT NULL UNIQUE,
                    jdbc_url VARCHAR(1024),
                    driver VARCHAR(255),
                    username VARCHAR(255),
                    password_ref VARCHAR(255),
                    created_at TIMESTAMP DEFAULT now() NOT NULL,
                    updated_at TIMESTAMP DEFAULT now() NOT NULL
                )
                """
            )
        )
        connection.execute(
            text(
                "INSERT INTO data_sources (name, jdbc_url) VALUES "
                "('old', 'jdbc:postgresql://127.0.0.1:5432/orchestrator')"
            )
        )

    monkeypatch.setenv("DATABASE_URL", engine.url.render_as_string(hide_password=False))
    get_settings.cache_clear()
    reset_engine()
    try:
        with pytest.raises(RuntimeError, match="Unversioned non-empty database"):
            init_db()
    finally:
        reset_engine()
        get_settings.cache_clear()


def test_fresh_connections_enforce_nullable_max_concurrency(pg_schema_engine, monkeypatch):
    engine = pg_schema_engine
    monkeypatch.setenv("DATABASE_URL", engine.url.render_as_string(hide_password=False))
    get_settings.cache_clear()
    reset_engine()
    try:
        init_db()
        init_db()
        with get_engine().begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO data_sources (name, jdbc_url) VALUES "
                    "('fresh-db', 'jdbc:postgresql://127.0.0.1:5432/orchestrator')"
                )
            )
            connection.execute(
                text("INSERT INTO hosts (name, hostname) VALUES ('fresh-host', '127.0.0.1')")
            )
            for table in ("data_sources", "hosts"):
                assert connection.execute(
                    text(f"SELECT max_concurrency FROM {table}")
                ).scalars().all() == [None]
            with pytest.raises(Exception, match="check constraint"):
                connection.execute(text("UPDATE hosts SET max_concurrency = 0"))
    finally:
        reset_engine()
        get_settings.cache_clear()
