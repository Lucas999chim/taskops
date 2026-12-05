"""Deleting a data source or host is refused while a task still names it."""

from __future__ import annotations

from app.services.ldap_auth import set_directory


class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


def _source(client, name: str = "warehouse") -> dict:
    created = client.post(
        "/data-sources",
        json={
            "name": name,
            "jdbc_url": "jdbc:postgresql://127.0.0.1:5432/orchestrator",
            "password": "s3cret-db-pass",
        },
    )
    assert created.status_code == 201, created.text
    assert "s3cret-db-pass" not in created.text
    return created.json()


def _host(client, name: str = "edge") -> dict:
    created = client.post(
        "/hosts",
        json={
            "name": name,
            "hostname": "192.0.2.10",
            "username": "ops",
            "password": "s3cret-ssh-pass",
            "private_key": "PRIVATE-KEY-DATA",
        },
    )
    assert created.status_code == 201, created.text
    return created.json()


def _dag(client, name: str) -> int:
    created = client.post("/dags", json={"name": name})
    assert created.status_code == 201, created.text
    return created.json()["id"]


def _publish(client, dag_id: int, definition: dict) -> dict:
    created = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert created.status_code == 201, created.text
    return created.json()


def _sql(ref: str | int) -> dict:
    return {
        "nodes": [
            {
                "id": "load", "display_name": "load",
                "operator": "sql_execute",
                "config": {"data_source": ref, "sql": "SELECT 1"},
            }
        ],
        "edges": [],
    }


def _ssh(ref: str | int) -> dict:
    return {
        "nodes": [
            {"id": "jump", "display_name": "jump", "operator": "ssh", "config": {"host": ref, "command": "true"}}
        ],
        "edges": [],
    }


def _bash() -> dict:
    return {
        "nodes": [{"id": "local", "display_name": "local", "operator": "bash", "config": {"command": "true"}}],
        "edges": [],
    }


def _graph(operator: str, config: dict, node_id: str = "n") -> dict:
    return {"nodes": [{"id": node_id, "display_name": node_id, "operator": operator, "config": config}], "edges": []}


def test_unreferenced_connection_can_be_deleted(client):
    source = _source(client)
    host = _host(client)
    _publish(client, _dag(client, "local-only"), _bash())

    deleted_source = client.delete(f"/data-sources/{source['id']}")
    assert deleted_source.status_code == 204
    assert deleted_source.content == b""
    deleted_host = client.delete(f"/hosts/{host['id']}")
    assert deleted_host.status_code == 204
    assert deleted_host.content == b""
    assert client.get("/data-sources").json() == []
    assert client.get("/hosts").json() == []
    assert client.delete(f"/data-sources/{source['id']}").status_code == 404
    assert client.delete("/hosts/999999").status_code == 404


def test_referenced_connection_lists_task_ids_and_names(client):
    source = _source(client)
    host = _host(client)
    nightly = _dag(client, "nightly")
    weekly = _dag(client, "weekly")
    idle = _dag(client, "idle")
    _publish(client, nightly, _sql("warehouse"))
    _publish(client, weekly, _ssh(host["id"]))
    _publish(client, idle, _bash())

    refused_source = client.delete(f"/data-sources/{source['id']}")
    assert refused_source.status_code == 409
    assert "s3cret-db-pass" not in refused_source.text
    assert refused_source.json()["detail"] == {
        "message": "connection is referenced by tasks",
        "tasks": [{"id": nightly, "name": "nightly"}],
    }
    assert [row["id"] for row in client.get("/data-sources").json()] == [source["id"]]

    refused_host = client.delete(f"/hosts/{host['id']}")
    assert refused_host.status_code == 409
    assert "s3cret-ssh-pass" not in refused_host.text
    assert "PRIVATE-KEY-DATA" not in refused_host.text
    assert refused_host.json()["detail"]["tasks"] == [{"id": weekly, "name": "weekly"}]
    assert [row["id"] for row in client.get("/hosts").json()] == [host["id"]]


def test_older_live_version_blocks_until_that_version_is_archived(client):
    source = _source(client)
    dag_id = _dag(client, "nightly")
    first = _publish(client, dag_id, _sql("warehouse"))
    _publish(client, dag_id, _bash())

    refused = client.delete(f"/data-sources/{source['id']}")
    assert refused.status_code == 409
    assert refused.json()["detail"]["tasks"] == [{"id": dag_id, "name": "nightly"}]

    archived = client.post(f"/dags/{dag_id}/versions/{first['id']}/archive")
    assert archived.status_code == 200, archived.text
    deleted = client.delete(f"/data-sources/{source['id']}")
    assert deleted.status_code == 204
    assert client.get("/data-sources").json() == []


def test_unpublished_snapshot_blocks_delete(client):
    """A debug snapshot is unpublished and not archived, so it still blocks delete."""
    host = _host(client)
    dag_id = _dag(client, "debug-me")
    # Phase 3 removes the default operator deadline. A debug run must still be
    # short-lived, so reference the host from a local bash node instead of
    # opening an ssh connection to the documentation address (192.0.2.10).
    debugged = client.post(
        f"/dags/{dag_id}/debug",
        json={"definition": _graph("bash", {"command": "true", "host": host["id"]})},
    )
    assert debugged.status_code == 201, debugged.text

    refused = client.delete(f"/hosts/{host['id']}")
    assert refused.status_code == 409
    assert refused.json()["detail"]["tasks"] == [{"id": dag_id, "name": "debug-me"}]

    source = _source(client)
    scripted = _dag(client, "script-debug")
    script_debug = client.post(
        f"/dags/{scripted}/debug",
        json={
            "definition": _graph(
                "python",
                {"code": "print(1)", "data_source": "warehouse"},
            )
        },
    )
    assert script_debug.status_code == 201, script_debug.text
    refused_source = client.delete(f"/data-sources/{source['id']}")
    assert refused_source.status_code == 409
    assert refused_source.json()["detail"]["tasks"] == [{"id": scripted, "name": "script-debug"}]


def test_connection_fields_on_any_operator_block_delete(client):
    source = _source(client)
    host = _host(client)
    other = _source(client, "other")
    scripted = _dag(client, "scripted")
    remote_bash = _dag(client, "remote-bash")
    nested = _dag(client, "nested")
    cross = _dag(client, "cross")
    by_ssh = _dag(client, "by-ssh")
    idle = _dag(client, "idle")
    _publish(client, scripted, _graph("python", {"code": "print(1)", "data_source": "warehouse"}))
    _publish(client, remote_bash, _graph("bash", {"command": "true", "host": host["id"]}))
    _publish(
        client,
        nested,
        {
            "nodes": [
                {
                    "id": "start", "display_name": "start",
                    "operator": "start",
                    "config": {"data_source": "warehouse"},
                },
                {
                    "id": "wait", "display_name": "wait",
                    "operator": "timedelta",
                    "config": {"seconds": source["id"], "options": {"host": "edge"}},
                },
            ],
            "edges": [],
        },
    )
    _publish(
        client,
        cross,
        _graph(
            "sql_execute",
            {"data_source": "other", "sql": "SELECT 1", "host": "edge"},
        ),
    )
    _publish(
        client,
        by_ssh,
        _graph("ssh", {"command": "true", "data_source": str(source["id"])}),
    )
    _publish(
        client,
        idle,
        {
            "nodes": [
                {
                    "id": "local", "display_name": "local",
                    "operator": "bash",
                    "config": {
                        "command": "warehouse",
                        "cwd": "edge",
                        "env": {"DB": "warehouse", "JUMP": str(host["id"])},
                    },
                },
                {"id": "script", "display_name": "script", "operator": "python", "config": {"code": str(source["id"])}},
                {"id": "start", "display_name": "start", "operator": "start", "config": {"label": "warehouse"}},
                {
                    "id": "jump", "display_name": "jump",
                    "operator": "ssh",
                    "config": {"command": "edge", "endpoint": {"name": "edge"}},
                },
            ],
            "edges": [],
        },
    )

    refused_source = client.delete(f"/data-sources/{source['id']}")
    assert refused_source.status_code == 409
    assert refused_source.json()["detail"] == {
        "message": "connection is referenced by tasks",
        "tasks": [
            {"id": scripted, "name": "scripted"},
            {"id": nested, "name": "nested"},
            {"id": by_ssh, "name": "by-ssh"},
        ],
    }
    refused_host = client.delete(f"/hosts/{host['id']}")
    assert refused_host.status_code == 409
    assert refused_host.json()["detail"]["tasks"] == [
        {"id": remote_bash, "name": "remote-bash"},
        {"id": nested, "name": "nested"},
        {"id": cross, "name": "cross"},
    ]
    refused_other = client.delete(f"/data-sources/{other['id']}")
    assert refused_other.status_code == 409
    assert refused_other.json()["detail"]["tasks"] == [{"id": cross, "name": "cross"}]
    assert [row["id"] for row in client.get("/data-sources").json()] == [source["id"], other["id"]]
    assert [row["id"] for row in client.get("/hosts").json()] == [host["id"]]


def test_archiving_a_wider_reference_unblocks_delete(client):
    source = _source(client)
    dag_id = _dag(client, "scripted")
    first = _publish(
        client,
        dag_id,
        _graph("python", {"code": "print(1)", "data_source": source["id"]}),
    )
    _publish(client, dag_id, _bash())

    refused = client.delete(f"/data-sources/{source['id']}")
    assert refused.status_code == 409
    assert refused.json()["detail"]["tasks"] == [{"id": dag_id, "name": "scripted"}]

    archived = client.post(f"/dags/{dag_id}/versions/{first['id']}/archive")
    assert archived.status_code == 200, archived.text
    deleted = client.delete(f"/data-sources/{source['id']}")
    assert deleted.status_code == 204
    assert client.get("/data-sources").json() == []


def test_digit_reference_resolves_to_the_id_before_the_name(client):
    source = _source(client, "warehouse")
    named_like_id = _source(client, str(source["id"]))
    dag_id = _dag(client, "by-id")
    _publish(client, dag_id, _sql(str(source["id"])))

    removed = client.delete(f"/data-sources/{named_like_id['id']}")
    assert removed.status_code == 204, removed.text
    refused = client.delete(f"/data-sources/{source['id']}")
    assert refused.status_code == 409
    assert refused.json()["detail"]["tasks"] == [{"id": dag_id, "name": "by-id"}]


def test_two_tasks_are_listed_by_id(client):
    source = _source(client)
    second = _dag(client, "zeta")
    first = _dag(client, "alpha")
    _publish(client, second, _sql(source["id"]))
    _publish(client, first, _sql("warehouse"))

    refused = client.delete(f"/data-sources/{source['id']}")
    assert refused.status_code == 409
    assert refused.json()["detail"]["tasks"] == [
        {"id": second, "name": "zeta"},
        {"id": first, "name": "alpha"},
    ]


def test_viewer_and_operator_cannot_delete_connections(client):
    source = _source(client)
    host = _host(client)
    set_directory(
        FakeDirectory(
            {
                "view": ("secret", ["readers"]),
                "ops": ("secret", ["runners"]),
                "dev": ("secret", ["builders"]),
            }
        )
    )
    assert client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"}).status_code == 201
    assert client.post("/role-mappings", json={"ldap_group": "runners", "role": "operator"}).status_code == 201
    assert client.post("/role-mappings", json={"ldap_group": "builders", "role": "developer"}).status_code == 201
    for username in ("view", "ops", "dev"):
        assert client.post("/login-whitelist", json={"username": username}).status_code == 201

    for username in ("view", "ops"):
        logged_in = client.post("/auth/login", json={"username": username, "password": "secret"})
        assert logged_in.status_code == 200, logged_in.text
        headers = {"Authorization": f"Bearer {logged_in.json()['token']}"}
        assert client.delete(f"/data-sources/{source['id']}", headers=headers).status_code == 403
        assert client.delete(f"/hosts/{host['id']}", headers=headers).status_code == 403

    developer = client.post("/auth/login", json={"username": "dev", "password": "secret"})
    headers = {"Authorization": f"Bearer {developer.json()['token']}"}
    assert client.delete(f"/data-sources/{source['id']}", headers=headers).status_code == 204
    assert client.delete(f"/hosts/{host['id']}", headers=headers).status_code == 204
