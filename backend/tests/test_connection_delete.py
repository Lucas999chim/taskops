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
    …": ("secret", ["readers"]),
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
