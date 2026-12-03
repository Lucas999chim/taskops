"""Malicious body_html is stored sanitized and read back sanitized."""

from __future__ import annotations

from app.database import get_session_factory
from app.models.dag_version import DagVersion

_DIRTY = (
    "<p>Hello</p>"
    "<script>window.__pwned = true</script>"
    '<img src="x" onerror="window.__pwned = true">'
    '<a href="javascript:alert(1)">j</a>'
)


def _dag(client, name: str) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    return created.json()["id"]


def _definition(html: str) -> dict:
    return {
        "nodes": [
            {
                "id": "mail",
                "display_name": "mail",
                "operator": "send_email",
                "config": {
                    "smtp_connection": "billing",
                    "to": "ada@example.com",
                    "subject": "Hi",
                    "body_html": html,
                },
            }
        ],
        "edges": [],
    }


def test_publishing_stores_body_html_sanitized(client):
    dag_id = _dag(client, "xss-publish")
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": _definition(_DIRTY)})
    assert published.status_code == 201, published.text

    versions = client.get(f"/dags/{dag_id}/versions")
    assert versions.status_code == 200, versions.text
    stored = versions.json()[0]["definition"]["nodes"][0]["config"]["body_html"]
    assert "<script" not in stored
    assert "<img" not in stored
    assert "onerror" not in stored
    assert "javascript:" not in stored
    assert "__pwned" not in stored
    assert "<p>Hello</p>" in stored


def test_saving_an_old_unsafe_row_reads_back_sanitized(client):
    dag_id = _dag(client, "xss-old-row")
    session = get_session_factory()()
    try:
        version = DagVersion(
            dag_id=dag_id,
            version=1,
            definition=_definition(_DIRTY),
            published=True,
        )
        session.add(version)
        session.commit()
    finally:
        session.close()

    versions = client.get(f"/dags/{dag_id}/versions")
    assert versions.status_code == 200, versions.text
    stored = versions.json()[0]["definition"]["nodes"][0]["config"]["body_html"]
    assert "<script" not in stored
    assert "<img" not in stored
    assert "javascript:" not in stored
    assert "<p>Hello</p>" in stored


def test_draft_save_and_read_sanitize_body_html(client):
    dag_id = _dag(client, "xss-draft")
    saved = client.put(f"/dags/{dag_id}/draft", json={"definition": _definition(_DIRTY)})
    assert saved.status_code == 200, saved.text
    saved_html = saved.json()["definition"]["nodes"][0]["config"]["body_html"]
    assert "<script" not in saved_html
    assert "<img" not in saved_html
    assert "javascript:" not in saved_html
    assert "<p>Hello</p>" in saved_html

    read = client.get(f"/dags/{dag_id}/draft")
    assert read.status_code == 200, read.text
    stored = read.json()["definition"]["nodes"][0]["config"]["body_html"]
    assert "<script" not in stored
    assert "<img" not in stored
    assert "<p>Hello</p>" in stored
