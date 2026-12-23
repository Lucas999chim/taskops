"""Developer dry-run: validate the graph without operator side effects."""

from __future__ import annotations

import time

import pytest
from sqlalchemy import select

from app.database import get_session_factory
from app.models.dag_version import DagVersion
from app.models.data_source import DataSource
from app.services.ldap_auth import set_directory

class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


def _forbid(*_args, **_kwargs):
    raise AssertionError("dry-run executed an operator")


def _forbid_execution(monkeypatch) -> None:
    for target in (
        "app.services.operators.bash.run_bash",
        "app.services.operators.python.run_python",
        "app.services.operators.ssh.run_ssh",
        "app.services.operators.sql_execute.run_sql_execute",
        "app.services.operators.timedelta.run_timedelta",
        "app.services.credentials.open_sql_connection",
        "app.services.credentials.open_ssh_launch",
    ):
        monkeypatch.setattr(target, _forbid)


def _dag(client, name: str, *, concurrency: int = 1) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": concurrency})
    assert created.status_code == 201, created.text
    return created.json()["id"]


def _publish(client, dag_id: int, definition: dict) -> dict:
    created = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert created.status_code == 201, created.text
    return created.json()


def _archive(version_id: int) -> None:
    with get_session_factory()() as session:
        row = session.get(DagVersion, version_id)
        assert row is not None
        row.archived = True
        session.commit()


def _bash(command: str, node_id: str = "work") -> dict:
    return {
        "nodes": [{"id": node_id, "display_name": node_id, "operator": "bash", "config": {"command": command}}],
        "edges": [],
    }


def _dry(client, dag_id: int, body: dict) -> dict:
    response = client.post(f"/dags/{dag_id}/dry-run", json=body)
    assert response.status_code == 201, response.text
    assert response.json()["status"] != "queued"
    return response.json()


def _logs(client, run_id: int) -> str:
    body = client.get(f"/runs/{run_id}").json()
    chunks: list[str] = []
    for attempt in body["attempts"]:
        log = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log")
        assert log.status_code == 200, log.text
        chunks.append(log.json()["content"])
    return "\n".join(chunks)


def _execute_detail(client, run_id: int) -> dict:
    matched = [
        row["detail"]
        for row in client.get("/audits").json()["items"]
        if row["action"] == "execute" and row["resource_id"] == str(run_id)
    ]
    assert matched
    return matched[-1]


def test_dry_run_checks_graph_and_connections_without_side_effects(client, tmp_path, monkeypatch, pg_target):
    _forbid_execution(monkeypatch)

    bash_marker = tmp_path / "bash-side"
    python_marker = tmp_path / "python-side"
    database = pg_target
    password = "s3cret-db-pass"
    ssh_password = "s3cret-ssh-pass"
    private_key = "-----BEGIN OPENSSH PRIVATE KEY-----\ndry-run-key\n"
    source = client.post(
        "/data-sources",
        json={
            "name": "warehouse",
            "jdbc_url": database.jdbc_url,
            "driver": "postgresql",
            "password": password,
        },
    )
    assert source.status_code == 201, source.text
    jump = client.post(
        "/hosts",
        json={"name": "jump", "hostname": "192.0.2.1", "username": "ops", "password": ssh_password},
    )
    assert jump.status_code == 201, jump.text
    keyed = client.post(
        "/hosts",
        json={
            "name": "keyed",
            "hostname": "192.0.2.2",
            "username": "ops",
            "private_key": private_key,
        },
    )
    assert keyed.status_code == 201, keyed.text

    dag_id = _dag(client, "checked")
    definition = {
        "nodes": [
            {"id": "start", "display_name": "start", "operator": "start", "config": {}},
            {
                "id": "sh", "display_name": "sh",
                "operator": "bash",
                "pass_output_to_downstream": True,
                "config": {"command": f"echo hi > {bash_marker}"},
            },
            {
                "id": "py", "display_name": "py",
                "operator": "python",
                "config": {
                    "code": (
                        f"open({str(python_marker)!r}, 'w').write('{{{{ xcom.sh.token }}}}')\n"
                    )
                },
            },
            {"id": "wait", "display_name": "wait", "operator": "timedelta", "config": {"seconds": 30}},
            {
                "id": "remote", "display_name": "remote",
                "operator": "ssh",
                "config": {"host": "jump", "command": "echo pw"},
            },
            {
                "id": "keyed", "display_name": "keyed",
                "operator": "ssh",
                "config": {"host": "keyed", "command": "echo key"},
            },
            {
                "id": "sql", "display_name": "sql",
                "operator": "sql_execute",
                "config": {
                    "data_source": "warehouse",
                    "sql": "CREATE TABLE t(id INTEGER)",
                },
            },
        ],
        "edges": [
            {"source": "start", "target": "sh"},
            {"source": "sh", "target": "py"},
            {"source": "py", "target": "wait"},
            {"source": "wait", "target": "remote"},
            {"source": "remote", "target": "keyed"},
            {"source": "keyed", "target": "sql"},
        ],
    }
    started = time.monotonic()
    queued = _dry(client, dag_id, {"definition": definition})
    assert time.monotonic() - started < 5
    assert queued["dry_run"] is True
    assert queued["debug"] is True
    assert queued["try_node_id"] is None

    body = client.get(f"/runs/{queued['id']}").json()
    assert body["status"] == "success"
    assert body["dry_run"] is True
    node_rows = [row for row in body["attempts"] if row["node_id"]]
    assert [row["node_id"] for row in node_rows] == [
        "start",
        "sh",
        "py",
        "wait",
        "remote",
        "keyed",
        "sql",
    ]
    assert [row["status"] for row in node_rows] == ["success"] * len(node_rows)
    text = _logs(client, queued["id"])
    assert "dry-run: start" in text
    assert "dry-run: bash checked; not executed" in text
    assert "dry-run: python checked; not executed" in text
    assert "dry-run: timedelta checked; not executed" in text
    assert "dry-run: ssh checked; not executed" in text
    assert "dry-run: sql_execute checked; not executed" in text
    assert password not in text
    assert ssh_password not in text
    assert "dry-run-key" not in text
    assert not bash_marker.exists()
    assert not python_marker.exists()
    assert database.table_names() == set()

    trigger = [
        row
        for row in client.get("/audits").json()["items"]
        if row["action"] == "trigger" and row["resource_id"] == str(queued["id"])
    ]
    assert trigger[-1]["detail"]["dry_run"] is True
    assert _execute_detail(client, queued["id"])["dry_run"] is True
    assert queued["id"] in {row["id"] for row in client.get(f"/dags/{dag_id}/dry-runs").json()["items"]}
    assert client.get(f"/dags/{dag_id}/runs").json()["items"] == []
    assert client.get(f"/dags/{dag_id}/debug-runs").json()["items"] == []
    assert queued["id"] not in {row["id"] for row in client.get("/runs").json()["items"]}


def test_dry_run_version_choice_matches_debug(client, tmp_path, monkeypatch):
    monkeypatch.setattr("app.services.operators.bash.run_bash", _forbid)
    older = tmp_path / "older"
    newer = tmp_path / "newer"
    canvas = tmp_path / "canvas"
    dag_id = _dag(client, "versions")
    first = _publish(client, dag_id, _bash(f"echo v1 > {older}"))
    second = _publish(client, dag_id, _bash(f"echo v2 > {newer}"))

    default = _dry(client, dag_id, {})
    assert default["dag_version_id"] == second["id"]
    chosen = _dry(client, dag_id, {"dag_version_id": first["id"]})
    assert chosen["dag_version_id"] == first["id"]
    both = _dry(
        client,
        dag_id,
        {"dag_version_id": first["id"], "definition": _bash(f"echo canvas > {canvas}")},
    )
    assert both["dag_version_id"] == first["id"]

    _archive(second["id"])
    fallback = _dry(client, dag_id, {})
    assert fallback["dag_version_id"] == first["id"]
    archived = client.post(f"/dags/{dag_id}/dry-run", json={"dag_version_id": second["id"]})
    assert archived.status_code == 400
    assert archived.json()["detail"] == "version is archived"
    assert not older.exists()
    assert not newer.exists()

    drafted = _dry(client, dag_id, {"definition": _bash(f"echo canvas > {canvas}")})
    assert drafted["dag_version_id"] not in {first["id"], second["id"]}
    published_ids = {row["id"] for row in client.get(f"/dags/{dag_id}/versions").json()}
    assert drafted["dag_version_id"] not in published_ids
    refused = client.post(
        f"/dags/{dag_id}/trigger",
        json={"dag_version_id": drafted["dag_version_id"]},
    )
    assert refused.status_code == 400
    assert refused.json()["detail"] == (
        "This version is not published and cannot be run formally. You can debug or dry-run it."
    )
    assert not canvas.exists()

    missing = client.post(f"/dags/{dag_id}/dry-run", json={"dag_version_id": 999999})
    assert missing.status_code == 404
    assert missing.json()["detail"] == "version not found"

    empty_dag = _dag(client, "blank")
    empty = client.post(
        f"/dags/{empty_dag}/dry-run",
        json={"definition": {"nodes": [], "edges": []}},
    )
    assert empty.status_code == 400
    assert empty.json()["detail"] == "empty graph"
    assert client.get(f"/dags/{empty_dag}/dry-runs").json()["items"] == []
    unpublished = client.post(f"/dags/{empty_dag}/dry-run", json={})
    assert unpublished.status_code == 400
    assert unpublished.json()["detail"] == "This task is unpublished. You can only edit, debug, and dry-run it."


@pytest.mark.parametrize("mode", ["xcom", "template"])
@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("max_retries", 2),
        ("retry_delay_seconds", 5),
        ("retry_exponential_backoff", True),
    ],
)
def test_dry_run_rejects_inline_short_circuit_retry_settings(
    client, mode, key, value
):
    dag_id = _dag(client, f"dry-sc-retry-{mode}-{key}")
    config = (
        {
            "mode": "xcom",
            "upstream_node_id": "produce",
            "key": "go",
            "comparator": "truthy",
        }
        if mode == "xcom"
        else {"mode": "template", "template": "true", "comparator": "truthy"}
    )
    config[key] = value
    definition = {
        "nodes": [
            {
                "id": "gate",
                "display_name": "gate",
                "operator": "short_circuit",
                "config": config,
            }
        ],
        "edges": [],
    }
    response = client.post(f"/dags/{dag_id}/dry-run", json={"definition": definition})
    assert response.status_code == 400, response.text
    assert response.json()["detail"] == f"gate: control nodes do not support {key}"
    assert client.get(f"/dags/{dag_id}/dry-runs").json()["items"] == []


def test_dry_run_is_separate_from_formal_debug_and_try_run(client):
    dag_id = _dag(client, "split")
    _publish(client, dag_id, _bash("true"))
    formal = client.post(f"/dags/{dag_id}/trigger", json={})
    assert formal.status_code == 201, formal.text
    debugged = client.post(f"/dags/{dag_id}/debug", json={})
    assert debugged.status_code == 201, debugged.text
    tried = client.post(f"/dags/{dag_id}/try-run", json={"node_id": "work"})
    assert tried.status_code == 201, tried.text
    dried = client.post(f"/dags/{dag_id}/dry-run", json={})
    assert dried.status_code == 201, dried.text

    formal_ids = {row["id"] for row in client.get(f"/dags/{dag_id}/runs").json()["items"]}
    debug_ids = {row["id"] for row in client.get(f"/dags/{dag_id}/debug-runs").json()["items"]}
    dry_ids = {row["id"] for row in client.get(f"/dags/{dag_id}/dry-runs").json()["items"]}
    assert formal_ids == {formal.json()["id"]}
    assert debug_ids == {debugged.json()["id"], tried.json()["id"]}
    assert dry_ids == {dried.json()["id"]}
    assert dried.json()["id"] not in {row["id"] for row in client.get("/runs").json()["items"]}
    assert tried.json()["try_node_id"] == "work"
    assert dried.json()["try_node_id"] is None
    assert dried.json()["dry_run"] is True
    assert debugged.json()["dry_run"] is False


def test_dry_run_does_not_count_toward_concurrency(client):
    dag_id = _dag(client, "serial", concurrency=1)
    _publish(client, dag_id, _bash("true"))
    first = client.post(f"/dags/{dag_id}/trigger", json={})
    assert first.status_code == 201, first.text
    dried = client.post(f"/dags/{dag_id}/dry-run", json={})
    assert dried.status_code == 201, dried.text
    second = client.post(f"/dags/{dag_id}/trigger", json={})
    assert second.status_code == 409
    assert second.json()["detail"]["holder"]["run_id"] == first.json()["id"]


def test_operator_cannot_dry_run(client):
    set_directory(FakeDirectory({"ops": ("secret", ["runners"]), "view": ("secret", ["readers"])}))
    assert client.post("/role-mappings", json={"ldap_group": "runners", "role": "operator"}).status_code == 201
    assert client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"}).status_code == 201
    for username in ("ops", "view"):
        assert client.post("/login-whitelist", json={"username": username}).status_code == 201
    dag_id = _dag(client, "roles")
    _publish(client, dag_id, _bash("true"))
    operator = client.post("/auth/login", json={"username": "ops", "password": "secret"})
    viewer = client.post("/auth/login", json={"username": "view", "password": "secret"})
    assert operator.status_code == 200, operator.text
    assert viewer.status_code == 200, viewer.text
    for token in (operator.json()["token"], viewer.json()["token"]):
        denied = client.post(
            f"/dags/{dag_id}/dry-run",
            headers={"Authorization": f"Bearer {token}"},
            json={},
        )
        assert denied.status_code == 403


def test_dry_run_failure_reasons_are_readable(client, tmp_path, monkeypatch, pg_target):
    _forbid_execution(monkeypatch)

    database = pg_target
    created = client.post(
        "/data-sources",
        json={"name": "broken", "jdbc_url": database.jdbc_url, "driver": "postgresql", "password": "pw"},
    )
    assert created.status_code == 201, created.text
    with get_session_factory()() as session:
        row = session.scalar(select(DataSource).where(DataSource.name == "broken"))
        assert row is not None
        row.password_ciphertext = "not-a-fernet-token"
        session.commit()
    other = client.post(
        "/data-sources",
        json={"name": "remote-db", "jdbc_url": "jdbc:sqlserver://db.example/app"},
    )
    assert other.status_code == 201, other.text
    bare = client.post("/hosts", json={"name": "bare", "hostname": "192.0.2.3"})
    assert bare.status_code == 201, bare.text

    dag_id = _dag(client, "reasons")
    cases = [
        (_bash("   "), "bash: command is required"),
        (
            {
                "nodes": [
                    {
                        "id": "work", "display_name": "work",
                        "operator": "python",
                        "config": {"code": "print(1)\n", "path": "script.py"},
                    }
                ],
                "edges": [],
            },
            "python: inline source only",
        ),
        (
            {
                "nodes": [{"id": "work", "display_name": "work", "operator": "timedelta", "config": {"seconds": -1}}],
                "edges": [],
            },
            "timedelta: seconds must be a number >= 0",
        ),
        (
            {
                "nodes": [
                    {"id": "work", "display_name": "work", "operator": "ssh", "config": {"host": "missing", "command": "true"}}
                ],
                "edges": [],
            },
            "ssh: host not found",
        ),
        (
            {
                "nodes": [
                    {"id": "work", "display_name": "work", "operator": "ssh", "config": {"host": "bare", "command": "true"}}
                ],
                "edges": [],
            },
            "ssh: host credential is required",
        ),
        (
            {
                "nodes": [
                    {
                        "id": "work", "display_name": "work",
                        "operator": "sql_execute",
                        "config": {"data_source": "missing", "sql": "SELECT 1"},
                    }
                ],
                "edges": [],
            },
            "sql_execute: data source not found",
        ),
        (
            {
                "nodes": [
                    {
                        "id": "work", "display_name": "work",
                        "operator": "sql_execute",
                        "config": {"data_source": "remote-db", "sql": "SELECT 1"},
                    }
                ],
                "edges": [],
            },
            'sql_execute: JDBC subprotocol "sqlserver" is not supported. Choose MySQL, PostgreSQL, or Oracle.',
        ),
        (
            {
                "nodes": [
                    {
                        "id": "work", "display_name": "work",
                        "operator": "sql_execute",
                        "config": {"data_source": "broken", "sql": "SELECT 1"},
                    }
                ],
                "edges": [],
            },
            "sql_execute: credential decrypt failed",
        ),
        (
            {
                "nodes": [
                    {"id": "work", "display_name": "work", "operator": "bash", "config": {"command": "echo {{ xcom.other.token }}"}}
                ],
                "edges": [],
            },
            "xcom upstream is not a direct parent: other",
        ),
        (
            {
                "nodes": [{"id": "work", "display_name": "work", "operator": "nope", "config": {}}],
                "edges": [],
            },
            "operator 'nope' is not executed in this slice",
        ),
        (
            {
                "nodes": [
                    {"id": "a", "display_name": "a", "operator": "bash", "config": {"command": "true"}},
                    {"id": "b", "display_name": "b", "operator": "bash", "config": {"command": "true"}},
                ],
                "edges": [
                    {"source": "a", "target": "b"},
                    {"source": "b", "target": "a"},
                ],
            },
            "graph has a cycle and no start node",
        ),
    ]
    for definition, reason in cases:
        queued = _dry(client, dag_id, {"definition": definition})
        body = client.get(f"/runs/{queued['id']}").json()
        assert body["status"] == "failed", reason
        assert body["dry_run"] is True
        assert f"dry-run: {reason}" in _logs(client, queued["id"])
        detail = _execute_detail(client, queued["id"])
        assert detail["reason"] == reason
        assert detail["dry_run"] is True
    assert database.table_names() == set()


def test_a_saved_cwd_does_not_fail_a_dry_run(client):
    dag_id = _dag(client, "saved-cwd")
    for operator, key, body in (("bash", "command", "true"), ("python", "code", "print(1)\n")):
        node = {
            "id": "work",
            "display_name": "work",
            "operator": operator,
            "config": {key: body, "cwd": "/no/such/dry-run-dir"},
        }
        queued = _dry(client, dag_id, {"definition": {"nodes": [node], "edges": []}})
        assert client.get(f"/runs/{queued['id']}").json()["status"] == "success", operator
