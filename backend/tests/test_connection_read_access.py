"""Connection read access: full payloads for managers, id/name refs for editors."""

from __future__ import annotations

from app.database import get_session_factory
from app.services.access import can_read_connections
from app.services.rbac import Actor
from tests.rbac_helpers import (
    create_folder,
    create_local_user,
    grant_folder_acl,
    grant_task_acl,
    login,
    publish_task,
)

CONNECTION_LISTS = (
    "/hosts",
    "/data-sources",
    "/http-connections",
    "/smtp-connections",
)


def _seed_connections(client) -> dict[str, int]:
    source = client.post(
        "/data-sources",
        json={
            "name": "warehouse",
            "jdbc_url": "jdbc:postgresql://db.internal:5432/app",
            "username": "db-user",
            "password": "s3cret-db-pass",
        },
    )
    assert source.status_code == 201, source.text
    host = client.post(
        "/hosts",
        json={
            "name": "edge-ssh",
            "hostname": "10.0.0.5",
            "port": 2222,
            "username": "ops",
            "password": "s3cret-ssh-pass",
        },
    )
    assert host.status_code == 201, host.text
    http = client.post(
        "/http-connections",
        json={
            "name": "billing-api",
            "base_url": "https://billing.internal/v1",
            "username": "api-user",
            "password": "s3cret-http-pass",
        },
    )
    assert http.status_code == 201, http.text
    smtp = client.post(
        "/smtp-connections",
        json={
            "name": "ops-mail",
            "host": "smtp.internal",
            "port": 587,
            "security": "starttls",
            "username": "mailer",
            "password": "s3cret-smtp-pass",
            "from_address": "ops@example.com",
        },
    )
    assert smtp.status_code == 201, smtp.text
    return {
        "data-sources": int(source.json()["id"]),
        "hosts": int(host.json()["id"]),
        "http-connections": int(http.json()["id"]),
        "smtp-connections": int(smtp.json()["id"]),
    }


def _assert_minimal_refs(response, expected: dict[str, str]) -> None:
    assert response.status_code == 200, response.text
    rows = response.json()
    assert len(rows) == 1, rows
    assert rows[0] == expected
    assert set(rows[0]) == {"id", "name"}


def _editor_headers(client, username: str, *, folder_id: int | None = None, task_id: int | None = None) -> dict[str, str]:
    create_local_user(client, username)
    if folder_id is not None:
        grant_folder_acl(client, folder_id, username, "Editor")
    if task_id is not None:
        grant_task_acl(client, task_id, username, "Editor")
    return login(client, username)


def test_admin_reads_full_connection_payloads_and_can_read_connections(client):
    _seed_connections(client)
    me = client.get("/auth/me")
    assert me.status_code == 200, me.text
    assert me.json()["can_read_connections"] is True

    source = client.get("/data-sources").json()[0]
    assert source["jdbc_url"] == "jdbc:postgresql://db.internal:5432/app"
    assert source["username"] == "db-user"
    host = client.get("/hosts").json()[0]
    assert host["hostname"] == "10.0.0.5"
    assert host["port"] == 2222
    http = client.get("/http-connections").json()[0]
    assert http["base_url"] == "https://billing.internal/v1"
    smtp = client.get("/smtp-connections").json()[0]
    assert smtp["host"] == "smtp.internal"
    assert smtp["from_address"] == "ops@example.com"


def test_empty_folder_editor_reads_minimal_refs_and_cannot_write(client):
    ids = _seed_connections(client)
    folder_id = create_folder(client, "Empty editable folder")
    headers = _editor_headers(client, "folder-editor", folder_id=folder_id)

    me = client.get("/auth/me", headers=headers)
    assert me.status_code == 200, me.text
    assert me.json()["can_read_connections"] is True

    _assert_minimal_refs(
        client.get("/data-sources", headers=headers), {"id": ids["data-sources"], "name": "warehouse"}
    )
    _assert_minimal_refs(
        client.get("/hosts", headers=headers), {"id": ids["hosts"], "name": "edge-ssh"}
    )
    _assert_minimal_refs(
        client.get("/http-connections", headers=headers),
        {"id": ids["http-connections"], "name": "billing-api"},
    )
    _assert_minimal_refs(
        client.get("/smtp-connections", headers=headers),
        {"id": ids["smtp-connections"], "name": "ops-mail"},
    )

    # Writes, deletes, and connection tests stay closed to non-managers.
    assert client.post(
        "/data-sources",
        headers=headers,
        json={"name": "new-db", "jdbc_url": "jdbc:postgresql://db:5432/app"},
    ).status_code == 403
    assert client.patch(
        f"/data-sources/{ids['data-sources']}", headers=headers, json={"name": "renamed"}
    ).status_code == 403
    assert client.post(f"/data-sources/{ids['data-sources']}/test", headers=headers).status_code == 403
    assert client.delete(f"/data-sources/{ids['data-sources']}", headers=headers).status_code == 403

    assert client.post(
        "/hosts",
        headers=headers,
        json={"name": "new-host", "hostname": "10.0.0.9"},
    ).status_code == 403
    assert client.patch(
        f"/hosts/{ids['hosts']}", headers=headers, json={"name": "renamed"}
    ).status_code == 403
    assert client.post(f"/hosts/{ids['hosts']}/test", headers=headers).status_code == 403
    assert client.delete(f"/hosts/{ids['hosts']}", headers=headers).status_code == 403

    assert client.post(
        "/http-connections",
        headers=headers,
        json={"name": "new-http", "base_url": "https://example.com"},
    ).status_code == 403
    assert client.patch(
        f"/http-connections/{ids['http-connections']}",
        headers=headers,
        json={"name": "renamed"},
    ).status_code == 403
    assert client.post(
        f"/http-connections/{ids['http-connections']}/test", headers=headers
    ).status_code == 403
    assert client.delete(
        f"/http-connections/{ids['http-connections']}", headers=headers
    ).status_code == 403

    assert client.post(
        "/smtp-connections",
        headers=headers,
        json={
            "name": "new-smtp",
            "host": "smtp.example.com",
            "from_address": "ops@example.com",
        },
    ).status_code == 403
    assert client.patch(
        f"/smtp-connections/{ids['smtp-connections']}",
        headers=headers,
        json={"name": "renamed"},
    ).status_code == 403
    assert client.post(
        f"/smtp-connections/{ids['smtp-connections']}/test", headers=headers
    ).status_code == 403
    assert client.delete(
        f"/smtp-connections/{ids['smtp-connections']}", headers=headers
    ).status_code == 403


def test_task_acl_editor_reads_refs_and_revocation_applies_immediately(client):
    ids = _seed_connections(client)
    task_id = publish_task(client, "shared-editor-task")
    create_local_user(client, "task-editor")
    grant_task_acl(client, task_id, "task-editor", "Editor")
    headers = login(client, "task-editor")

    assert client.get("/auth/me", headers=headers).json()["can_read_connections"] is True
    _assert_minimal_refs(
        client.get("/data-sources", headers=headers),
        {"id": ids["data-sources"], "name": "warehouse"},
    )

    # Replacing the task ACL revokes task.edit; the same session must see it at once.
    saved = client.put(f"/dags/{task_id}/acls", json={"entries": []})
    assert saved.status_code == 200, saved.text
    assert client.get("/auth/me", headers=headers).json()["can_read_connections"] is False
    for path in CONNECTION_LISTS:
        response = client.get(path, headers=headers)
        assert response.status_code == 403, (path, response.text)


def test_folder_editor_keeps_access_when_task_acl_is_viewer(client):
    ids = _seed_connections(client)
    folder_id = create_folder(client, "Folder with denied task")
    task_id = publish_task(client, "denied-task", folder_id=folder_id)
    create_local_user(client, "denied-editor")
    grant_folder_acl(client, folder_id, "denied-editor", "Editor")
    grant_task_acl(client, task_id, "denied-editor", "Viewer")
    headers = login(client, "denied-editor")

    # The task ACL replaces folder inheritance and makes the task uneditable,
    # but the folder ACL still grants task.edit on the folder itself, so
    # connection references stay readable.
    assert client.get(f"/dags/{task_id}", headers=headers).status_code == 200
    assert "task.edit" not in client.get(f"/dags/{task_id}", headers=headers).json()["permissions"]
    assert client.get("/auth/me", headers=headers).json()["can_read_connections"] is True
    _assert_minimal_refs(
        client.get("/hosts", headers=headers), {"id": ids["hosts"], "name": "edge-ssh"}
    )

    # Replacing the folder role with Viewer also removes folder task.edit.
    grant_folder_acl(client, folder_id, "denied-editor", "Viewer")
    assert client.get("/auth/me", headers=headers).json()["can_read_connections"] is False
    assert client.get("/hosts", headers=headers).status_code == 403


def test_non_editor_roles_and_service_accounts_are_forbidden(client):
    _seed_connections(client)
    folder_id = create_folder(client, "Read-only roles")
    task_id = publish_task(client, "role-task", folder_id=folder_id)
    for username, role_name in (
        ("viewer", "Viewer"),
        ("runner", "Runner"),
        ("operator", "Operator"),
    ):
        create_local_user(client, username)
        grant_folder_acl(client, folder_id, username, role_name)
        headers = login(client, username)
        me = client.get("/auth/me", headers=headers)
        assert me.status_code == 200, me.text
        assert me.json()["can_read_connections"] is False, username
        for path in CONNECTION_LISTS:
            response = client.get(path, headers=headers)
            assert response.status_code == 403, (username, path, response.text)

    # A service account keeps its published-task grant but never reads connections.
    created = client.post(
        "/service-accounts", json={"name": "etl", "dag_ids": [task_id]}
    )
    assert created.status_code == 201, created.text
    body = created.json()
    token = client.post(
        "/auth/token",
        json={"client_id": body["client_id"], "client_secret": body["client_secret"]},
    )
    assert token.status_code == 200, token.text
    headers = {"Authorization": f"Bearer {token.json()['access_token']}"}
    assert client.get(f"/dags/{task_id}/versions", headers=headers).status_code == 200
    me = client.get("/auth/me", headers=headers)
    assert me.status_code == 200, me.text
    assert me.json()["can_read_connections"] is False
    for path in CONNECTION_LISTS:
        response = client.get(path, headers=headers)
        assert response.status_code == 403, (path, response.text)


def test_connection_read_helpers_for_developer_service_and_anonymous_actor(client):
    with get_session_factory()() as session:
        assert can_read_connections(
            session, Actor(username="dev", role="developer", auth_source="local")
        ) is True
        assert can_read_connections(
            session, Actor(username="admin", role="admin", auth_source="local")
        ) is True
        assert can_read_connections(
            session, Actor(username="", role="user", auth_source="local")
        ) is False
        assert can_read_connections(
            session,
            Actor(
                username="service:etl",
                role="service",
                auth_source="service",
                service_account_id=1,
            ),
        ) is False
