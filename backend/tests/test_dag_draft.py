"""A saved canvas draft is not a published version."""

from __future__ import annotations

import pytest

from app.config import get_settings
from app.services.ldap_auth import set_directory
from app.worker import poll_once
from tests.rbac_helpers import create_local_user, grant_task_acl, login

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


def _root() -> str:
    return str(get_settings().operator_workdir_path())


def _dag(client, name: str) -> int:
    created = client.post("/dags", json={"name": name})
    assert created.status_code == 201, created.text
    return created.json()["id"]


PUBLISHED = {
    "nodes": [
        {
            "id": "write",
            "display_name": "write",
            "operator": "bash",
            "config": {"command": "echo published"},
        }
    ],
    "edges": [],
}

DRAFT = {
    "nodes": [
        {
            "id": "write",
            "display_name": "write",
            "operator": "bash",
            "config": {"command": "echo draft"},
        }
    ],
    "edges": [],
}


def test_save_draft_reloads_apart_from_the_published_version(client, tmp_path):
    marker = tmp_path / "ran"
    dag_id = _dag(client, "draft-save")
    published = dict(PUBLISHED)
    published["nodes"] = [
        {
            "id": "write",
            "display_name": "write",
            "operator": "bash",
            "config": {"command": f"echo published > {marker}"},
        }
    ]
    created = client.post(f"/dags/{dag_id}/versions", json={"definition": published})
    assert created.status_code == 201, created.text
    assert client.get(f"/dags/{dag_id}/draft").json() == {
        "definition": published,
        "workdir_root": _root(),
    }

    saved = client.put(f"/dags/{dag_id}/draft", json={"definition": DRAFT})
    assert saved.status_code == 200, saved.text
    assert saved.json() == {"definition": DRAFT}
    assert client.get(f"/dags/{dag_id}/draft").json() == {"definition": DRAFT, "workdir_root": _root()}

    versions = client.get(f"/dags/{dag_id}/versions").json()
    assert [row["version"] for row in versions] == [1]
    assert versions[0]["definition"] == published
    assert versions[0]["published"] is True

    replaced = client.put(
        f"/dags/{dag_id}/draft",
        json={"definition": {"nodes": [{"id": "note", "display_name": "note", "operator": "bash"}], "edges": []}},
    )
    assert replaced.status_code == 200, replaced.text
    assert replaced.json()["definition"]["nodes"][0]["id"] == "note"
    assert [row["version"] for row in client.get(f"/dags/{dag_id}/versions").json()] == [1]

    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    assert triggered.json()["status"] == "queued"
    assert triggered.json()["dag_version_id"] == created.json()["id"]
    assert poll_once() == triggered.json()["id"]
    body = client.get(f"/runs/{triggered.json()['id']}").json()
    assert body["status"] == "success"
    assert body["definition"] == published
    assert marker.read_text(encoding="utf-8").strip() == "published"
    assert client.get(f"/dags/{dag_id}/draft").json()["definition"]["nodes"][0]["id"] == "note"


def test_publishing_replaces_an_older_draft(client):
    dag_id = _dag(client, "publish-sync")
    first = client.post(f"/dags/{dag_id}/versions", json={"definition": PUBLISHED})
    assert first.status_code == 201, first.text
    saved = client.put(f"/dags/{dag_id}/draft", json={"definition": DRAFT})
    assert saved.status_code == 200, saved.text
    assert client.get(f"/dags/{dag_id}/draft").json()["definition"] == DRAFT

    newest = {
        "nodes": [
            {
                "id": "write",
                "display_name": "write",
                "operator": "bash",
                "config": {"command": "echo newest"},
            }
        ],
        "edges": [],
    }
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": newest})
    assert published.status_code == 201, published.text
    assert published.json()["version"] == 2

    reloaded = client.get(f"/dags/{dag_id}/draft").json()
    assert reloaded == {"definition": newest, "workdir_root": _root()}
    versions = client.get(f"/dags/{dag_id}/versions").json()
    assert [row["version"] for row in versions] == [2, 1]
    assert versions[0]["definition"] == newest
    assert versions[1]["definition"] == PUBLISHED


def test_publishing_syncs_the_sanitized_version_into_the_draft(client):
    dirty = (
        "<p>Hello</p><script>window.__pwned = true</script>"
        '<img src="x" onerror="window.__pwned = true">'
    )
    definition = {
        "nodes": [
            {
                "id": "mail",
                "display_name": "mail",
                "operator": "send_email",
                "config": {
                    "smtp_connection": "billing",
                    "to": "ada@example.com",
                    "subject": "Hi",
                    "body_html": dirty,
                },
            }
        ],
        "edges": [],
    }
    dag_id = _dag(client, "publish-sanitized")
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert published.status_code == 201, published.text
    version = client.get(f"/dags/{dag_id}/versions").json()[0]["definition"]
    draft = client.get(f"/dags/{dag_id}/draft").json()["definition"]
    assert draft == version
    html = draft["nodes"][0]["config"]["body_html"]
    assert "<script" not in html
    assert "onerror" not in html
    assert "<p>Hello</p>" in html


def test_operator_cannot_save_a_draft(client):
    set_directory(FakeDirectory({"ops": ("secret", ["runners"])}))
    assert client.post("/login-whitelist", json={"username": "ops"}).status_code == 201
    dag_id = _dag(client, "draft-role")
    logged_in = client.post("/auth/login", json={"username": "ops", "password": "secret"})
    assert logged_in.status_code == 200, logged_in.text
    denied = client.put(
        f"/dags/{dag_id}/draft",
        headers={"Authorization": f"Bearer {logged_in.json()['token']}"},
        json={"definition": DRAFT},
    )
    assert denied.status_code == 403
    assert client.get(f"/dags/{dag_id}/draft").json() == {"definition": None, "workdir_root": _root()}


def test_missing_dag_has_no_draft(client):
    assert client.get("/dags/999/draft").status_code == 404
    missing = client.put("/dags/999/draft", json={"definition": DRAFT})
    assert missing.status_code == 404


def test_viewer_draft_omits_workdir_root_but_editor_keeps_it(client):
    dag_id = _dag(client, "draft-viewer-root")
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": PUBLISHED})
    assert published.status_code == 201, published.text

    create_local_user(client, "draft-viewer")
    grant_task_acl(client, dag_id, "draft-viewer", "Viewer")
    viewer = login(client, "draft-viewer")
    viewed = client.get(f"/dags/{dag_id}/draft", headers=viewer)
    assert viewed.status_code == 200, viewed.text
    assert viewed.json() == {}
    assert "definition" not in viewed.text
    assert "workdir_root" not in viewed.text
    assert _root() not in viewed.text

    dag_reader = client.post(
        "/roles",
        json={
            "name": "Draft Dag Reader",
            "permissions": ["task.view", "task.view_dag"],
        },
    )
    assert dag_reader.status_code == 201, dag_reader.text
    create_local_user(client, "draft-dag-reader")
    grant_task_acl(client, dag_id, "draft-dag-reader", "Draft Dag Reader")
    reader = login(client, "draft-dag-reader")
    read_only = client.get(f"/dags/{dag_id}/draft", headers=reader)
    assert read_only.status_code == 200, read_only.text
    assert read_only.json() == {"definition": PUBLISHED}
    assert "workdir_root" not in read_only.text

    create_local_user(client, "draft-editor")
    grant_task_acl(client, dag_id, "draft-editor", "Editor")
    editor = login(client, "draft-editor")
    edited = client.get(f"/dags/{dag_id}/draft", headers=editor)
    assert edited.status_code == 200, edited.text
    assert edited.json() == {"definition": PUBLISHED, "workdir_root": _root()}


def test_draft_names_the_real_workdir_root(client, tmp_path, monkeypatch):
    real = tmp_path / "real"
    real.mkdir()
    (tmp_path / "linked").symlink_to(real, target_is_directory=True)
    monkeypatch.setenv("OPERATOR_WORKDIR_ROOT", str(tmp_path / "linked" / "work"))
    get_settings.cache_clear()
    dag_id = _dag(client, "draft-root")
    assert client.get(f"/dags/{dag_id}/draft").json()["workdir_root"] == str(real / "work")
