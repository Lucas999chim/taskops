"""Limit/offset pages for run lists and audits."""

from __future__ import annotations

import pytest

from app.services.job_claim import claim_next_job

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

LIST_PATHS = (
    "/runs",
    "/audits",
    "/dags/{dag_id}/runs",
    "/dags/{dag_id}/debug-runs",
    "/dags/{dag_id}/dry-runs",
)

HIDDEN_RUN_FIELDS = ("worker_id", "heartbeat_at", "requeue_count")


def _dag(client, name: str, *, concurrency: int = 1) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": concurrency})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [{"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "true"}}],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    return dag_id


def _paths(dag_id: int) -> tuple[str, ...]:
    return tuple(path.format(dag_id=dag_id) for path in LIST_PATHS)


def test_pages_share_limit_offset_and_reject_out_of_range(client):
    dag_id = _dag(client, "page-bounds")
    for path in _paths(dag_id):
        allowed = client.get(path, params={"limit": 200, "offset": 0})
        assert allowed.status_code == 200, allowed.text
        body = allowed.json()
        assert body["limit"] == 200
        assert body["offset"] == 0
        if path == "/audits":
            # Creating and publishing the DAG appends two lifecycle audit entries.
            assert [row["action"] for row in body["items"]] == [
                "version_published",
                "task_created",
            ]
            assert body["total"] == 2
        else:
            assert body["items"] == []
            assert body["total"] == 0
        assert body["has_more"] is False

        for params in ({"limit": 201}, {"limit": 0}, {"offset": -1}):
            rejected = client.get(path, params=params)
            assert rejected.status_code == 422, rejected.text


def test_run_lists_page_newest_first_and_hide_worker_fields(client):
    dag_id = _dag(client, "page-runs", concurrency=3)
    first = client.post(f"/dags/{dag_id}/trigger", json={})
    second = client.post(f"/dags/{dag_id}/trigger", json={})
    third = client.post(f"/dags/{dag_id}/trigger", json={})
    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text
    assert third.status_code == 201, third.text
    ids = [first.json()["id"], second.json()["id"], third.json()["id"]]
    assert claim_next_job(worker_id="worker-a") == ids[0]

    default = client.get("/runs")
    assert default.status_code == 200, default.text
    body = default.json()
    assert body["limit"] == 50
    assert body["offset"] == 0
    assert body["total"] == 3
    assert body["has_more"] is False
    assert [row["id"] for row in body["items"]] == [ids[2], ids[1], ids[0]]
    assert body["items"][0]["dag_name"] == "page-runs"
    for row in body["items"]:
        for field in HIDDEN_RUN_FIELDS:
            assert field not in row
        assert "attempts" not in row

    newest = client.get("/runs", params={"limit": 1, "offset": 0})
    assert newest.json()["items"][0]["id"] == ids[2]
    assert newest.json()["has_more"] is True
    assert newest.json()["total"] == 3

    middle = client.get("/runs", params={"limit": 1, "offset": 1})
    assert middle.json()["items"][0]["id"] == ids[1]
    assert middle.json()["has_more"] is True

    last = client.get("/runs", params={"limit": 2, "offset": 2})
    assert [row["id"] for row in last.json()["items"]] == [ids[0]]
    assert last.json()["has_more"] is False

    empty = client.get("/runs", params={"limit": 50, "offset": 3})
    assert empty.json()["items"] == []
    assert empty.json()["total"] == 3
    assert empty.json()["offset"] == 3
    assert empty.json()["has_more"] is False

    history = client.get(f"/dags/{dag_id}/runs", params={"limit": 2, "offset": 0})
    assert [row["id"] for row in history.json()["items"]] == [ids[2], ids[1]]
    assert history.json()["total"] == 3
    assert history.json()["has_more"] is True
    for row in history.json()["items"]:
        for field in HIDDEN_RUN_FIELDS:
            assert field not in row


def test_history_lists_page_independently(client):
    dag_id = _dag(client, "page-kinds", concurrency=2)
    formal = client.post(f"/dags/{dag_id}/trigger", json={})
    debugged = client.post(f"/dags/{dag_id}/debug", json={"dag_version_id": formal.json()["dag_version_id"]})
    dried = client.post(f"/dags/{dag_id}/dry-run", json={"dag_version_id": formal.json()["dag_version_id"]})
    assert formal.status_code == 201, formal.text
    assert debugged.status_code == 201, debugged.text
    assert dried.status_code == 201, dried.text

    formal_page = client.get(f"/dags/{dag_id}/runs", params={"limit": 1, "offset": 1})
    assert formal_page.json()["total"] == 1
    assert formal_page.json()["items"] == []
    assert formal_page.json()["has_more"] is False

    debug_page = client.get(f"/dags/{dag_id}/debug-runs")
    assert [row["id"] for row in debug_page.json()["items"]] == [debugged.json()["id"]]
    assert debug_page.json()["total"] == 1

    dry_page = client.get(f"/dags/{dag_id}/dry-runs", params={"offset": 5})
    assert dry_page.json()["items"] == []
    assert dry_page.json()["total"] == 1
    assert dry_page.json()["has_more"] is False


def test_audits_are_newest_first_and_page(client):
    dag_id = _dag(client, "page-audits", concurrency=3)
    for _ in range(3):
        triggered = client.post(f"/dags/{dag_id}/trigger", json={})
        assert triggered.status_code == 201, triggered.text

    listed = client.get("/audits")
    assert listed.status_code == 200, listed.text
    body = listed.json()
    actions = [row["action"] for row in body["items"] if row["action"] == "trigger"]
    assert len(actions) == 3
    trigger_ids = [row["id"] for row in body["items"] if row["action"] == "trigger"]
    assert trigger_ids == sorted(trigger_ids, reverse=True)
    assert body["items"][0]["id"] == max(row["id"] for row in body["items"])
    assert body["total"] == len(body["items"])
    assert body["limit"] == 50
    assert body["has_more"] is False

    page = client.get("/audits", params={"limit": 1, "offset": 0})
    assert page.json()["items"][0]["id"] == body["items"][0]["id"]
    assert page.json()["has_more"] is True
    assert page.json()["total"] == body["total"]

    skipped = client.get("/audits", params={"limit": 1, "offset": 1})
    assert skipped.json()["items"][0]["id"] == body["items"][1]["id"]

    past = client.get("/audits", params={"offset": body["total"]})
    assert past.json()["items"] == []
    assert past.json()["total"] == body["total"]
    assert past.json()["has_more"] is False


@pytest.mark.parametrize("path", ["/runs", "/audits"])
def test_empty_lists_are_an_empty_page(client, path):
    body = client.get(path).json()
    assert body == {
        "items": [],
        "total": 0,
        "limit": 50,
        "offset": 0,
        "has_more": False,
    }
