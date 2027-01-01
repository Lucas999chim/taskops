"""Helpers for the strict allow-list RBAC tests.

The admin ``client`` fixture owns these calls: it creates local password users
and writes ACLs for them, so an individual test does not repeat the setup.
"""

from __future__ import annotations


def role_id(client, name: str) -> int:
    response = client.get("/roles")
    assert response.status_code == 200, response.text
    for row in response.json():
        if row["name"] == name:
            return int(row["id"])
    raise AssertionError(f"role {name} not found")


def create_local_user(
    client,
    username: str,
    password: str = "secret",
    *,
    is_global_admin: bool = False,
) -> int:
    response = client.post(
        "/local-users",
        json={
            "username": username,
            "password": password,
            "is_global_admin": is_global_admin,
        },
    )
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def login(client, username: str, password: str = "secret") -> dict[str, str]:
    response = client.post(
        "/auth/login", json={"username": username, "password": password}
    )
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['token']}"}


def _clean(entries: list[dict]) -> list[dict]:
    return [
        {
            "subject_type": entry["subject_type"],
            "subject_id": entry["subject_id"],
            "role_id": entry["role_id"],
        }
        for entry in entries
    ]


def _put_subject(
    client, path: str, subject_type: str, subject_id: str, role_id_value: int
) -> None:
    current = client.get(path)
    assert current.status_code == 200, current.text
    entries = [
        entry
        for entry in _clean(current.json()["entries"])
        if (entry["subject_type"], entry["subject_id"]) != (subject_type, subject_id)
    ]
    entries.append(
        {
            "subject_type": subject_type,
            "subject_id": subject_id,
            "role_id": role_id_value,
        }
    )
    saved = client.put(path, json={"entries": entries})
    assert saved.status_code == 200, saved.text


def grant_task_acl(
    client,
    dag_id: int,
    subject_id: str,
    role_name: str = "Editor",
    *,
    subject_type: str = "user",
) -> None:
    # One allow role per subject in each layer: granting again replaces it.
    _put_subject(
        client, f"/dags/{dag_id}/acls", subject_type, str(subject_id), role_id(client, role_name)
    )


def grant_folder_acl(
    client,
    folder_id: int,
    subject_id: str,
    role_name: str = "Viewer",
    *,
    subject_type: str = "user",
) -> None:
    _put_subject(
        client,
        f"/folders/{folder_id}/acls",
        subject_type,
        str(subject_id),
        role_id(client, role_name),
    )


def create_folder(client, name: str) -> int:
    response = client.post("/folders", json={"name": name})
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def create_team(client, name: str) -> int:
    response = client.post("/teams", json={"name": name})
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def add_team_member(
    client,
    team_id: int,
    username: str,
    *,
    is_team_admin: bool = False,
) -> dict:
    response = client.post(
        f"/teams/{team_id}/members",
        json={"username": username, "is_team_admin": is_team_admin},
    )
    assert response.status_code == 201, response.text
    return response.json()


def publish_task(client, name: str, *, folder_id: int | None = None) -> int:
    body = {"name": name, "concurrency": 2}
    if folder_id is not None:
        body["folder_id"] = folder_id
    created = client.post("/dags", json=body)
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "n",
                        "display_name": "n",
                        "operator": "bash",
                        "config": {"command": "true"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    return dag_id
