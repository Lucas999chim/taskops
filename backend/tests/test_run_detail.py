"""Run detail snapshot, cancel, and retry through Clear."""

from __future__ import annotations

from app.models.run import CLEAR_CONFIRM_TEXT
from app.services.job_claim import claim_next_job

SNAPSHOT = {
    "nodes": [
        {
            "id": "extract", "display_name": "extract",
            "operator": "bash",
            "config": {"command": "echo v1"},
            "position": {"x": 80, "y": 80},
        },
        {
            "id": "load", "display_name": "load",
            "operator": "bash",
            "config": {"command": "echo down"},
            "position": {"x": 300, "y": 80},
        },
    ],
    "edges": [{"source": "extract", "target": "load"}],
}

LATER = {
    "nodes": [
        {
            "id": "extract", "display_name": "extract",
            "operator": "bash",
            "config": {"command": "echo v2"},
            "position": {"x": 80, "y": 80},
        }
    ],
    "edges": [],
}


def _dag(client, name: str) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    return created.json()["id"]


def test_detail_returns_the_queued_snapshot_not_a_later_version(client):
    dag_id = _dag(client, "snapshot")
    first = client.post(f"/dags/{dag_id}/versions", json={"definition": SNAPSHOT})
    assert first.status_code == 201, first.text
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    assert triggered.json()["definition"] == SNAPSHOT

    second = client.post(f"/dags/{dag_id}/versions", json={"definition": LATER})
    assert second.status_code == 201, second.text
    detail = client.get(f"/runs/{run_id}")
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert body["dag_version_id"] == first.json()["id"]
    assert body["definition"] == SNAPSHOT
    assert body["definition"] != LATER


def test_cancel_queued_formal_debug_and_dry_run(client):
    dag_id = _dag(client, "cancel-kinds")
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": SNAPSHOT})
    assert published.status_code == 201, published.text

    formal = client.post(f"/dags/{dag_id}/trigger", json={})
    assert formal.status_code == 201, formal.text
    formal_cancel = client.post(f"/runs/{formal.json()['id']}/cancel")
    assert formal_cancel.status_code == 200, formal_cancel.text
    assert formal_cancel.json()["status"] == "cancelled"
    assert formal_cancel.json()["debug"] is False
    assert formal_cancel.json()["definition"] == SNAPSHOT
    assert formal_cancel.json()["attempts"][0]["status"] == "cancelled"

    debugged = client.post(f"/dags/{dag_id}/debug", json={"definition": LATER})
    assert debugged.status_code == 201, debugged.text
    debug_cancel = client.post(f"/runs/{debugged.json()['id']}/cancel")
    assert debug_cancel.status_code == 200, debug_cancel.text
    assert debug_cancel.json()["status"] == "cancelled"
    assert debug_cancel.json()["debug"] is True
    assert debug_cancel.json()["definition"] == LATER

    dried = client.post(f"/dags/{dag_id}/dry-run", json={"dag_version_id": published.json()["id"]})
    assert dried.status_code == 201, dried.text
    assert dried.json()["status"] == "queued"
    dry_cancel = client.post(f"/runs/{dried.json()['id']}/cancel")
    assert dry_cancel.status_code == 200, dry_cancel.text
    assert dry_cancel.json()["status"] == "cancelled"
    assert dry_cancel.json()["dry_run"] is True
    assert dry_cancel.json()["definition"] == SNAPSHOT


def test_failed_run_retries_by_clearing_the_same_snapshot(client):
    dag_id = _dag(client, "retry")
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": SNAPSHOT})
    assert version.status_code == 201, version.text
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    assert claim_next_job() == run_id
    failed = client.post(f"/runs/{run_id}/complete", json={"status": "failed"})
    assert failed.status_code == 200, failed.text
    assert failed.json()["definition"] == SNAPSHOT

    retried = client.post(
        f"/runs/{run_id}/clear",
        json={"confirm_text": CLEAR_CONFIRM_TEXT, "cascade": True},
    )
    assert retried.status_code == 200, retried.text
    body = retried.json()
    assert body["id"] == run_id
    assert body["status"] == "queued"
    assert body["dag_version_id"] == version.json()["id"]
    assert body["definition"] == SNAPSHOT
    history = [row for row in body["attempts"] if row["read_only"]]
    fresh = [row for row in body["attempts"] if not row["read_only"]]
    assert history
    assert history[0]["status"] == "failed"
    assert fresh
    assert {row["status"] for row in fresh} == {"queued"}
