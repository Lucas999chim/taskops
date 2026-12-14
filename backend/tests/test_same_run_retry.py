"""Retry on the run detail canvas reopens the same run for a confirmed node set."""

from __future__ import annotations

import pytest

from app.models.run import CLEAR_CONFIRM_TEXT
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

CHAIN = {
    "nodes": [
        {"id": "start", "display_name": "start", "operator": "start"},
        {"id": "extract", "display_name": "extract", "operator": "bash", "config": {"command": "echo extract"}},
        {"id": "load", "display_name": "load", "operator": "bash", "config": {"command": "echo load"}},
    ],
    "edges": [
        {"source": "start", "target": "extract"},
        {"source": "extract", "target": "load"},
    ],
}


def _published(client, name: str, definition: dict) -> tuple[int, int]:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id, version.json()["id"]


def _finished(client, dag_id: int) -> dict:
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    return body


def _retry(client, run_id: int, *, node_id: str, node_ids: list[str]):
    return client.post(
        f"/runs/{run_id}/clear",
        json={
            "confirm_text": CLEAR_CONFIRM_TEXT,
            "cascade": True,
            "node_id": node_id,
            "node_ids": node_ids,
        },
    )


def _rows(body: dict, node_id: str) -> list[dict]:
    return [row for row in body["attempts"] if row["node_id"] == node_id]


def test_confirmed_subset_stays_on_the_same_run_and_leaves_the_rest(client, tmp_path):
    extract_marker = tmp_path / "extract.txt"
    load_marker = tmp_path / "load.txt"
    definition = {
        "nodes": [
            {"id": "start", "display_name": "start", "operator": "start"},
            {
                "id": "extract", "display_name": "extract",
                "operator": "bash",
                "config": {"command": f"echo ran >> {extract_marker}"},
            },
            {
                "id": "load", "display_name": "load",
                "operator": "bash",
                "config": {"command": f"echo ran >> {load_marker}"},
            },
        ],
        "edges": [
            {"source": "start", "target": "extract"},
            {"source": "extract", "target": "load"},
        ],
    }
    dag_id, version_id = _published(client, "subset", definition)
    finished = _finished(client, dag_id)
    run_id = finished["id"]
    assert client.get(f"/dags/{dag_id}/runs").json()["total"] == 1
    kept = _rows(finished, "extract")
    assert len(kept) == 1
    assert kept[0]["status"] == "success"
    assert extract_marker.read_text(encoding="utf-8").count("ran") == 1
    assert load_marker.read_text(encoding="utf-8").count("ran") == 1

    retried = _retry(client, run_id, node_id="extract", node_ids=["load"])
    assert retried.status_code == 200, retried.text
    body = retried.json()
    assert body["id"] == run_id
    assert body["dag_version_id"] == version_id
    assert body["debug"] is False
    assert body["dry_run"] is False
    assert body["status"] == "queued"
    assert client.get(f"/dags/{dag_id}/runs").json()["total"] == 1
    assert client.get(f"/dags/{dag_id}/runs").json()["items"][0]["id"] == run_id

    extract_rows = _rows(body, "extract")
    assert len(extract_rows) == 1
    assert extract_rows[0]["id"] == kept[0]["id"]
    assert extract_rows[0]["status"] == "success"
    assert extract_rows[0]["attempt_number"] == kept[0]["attempt_number"]
    load_rows = _rows(body, "load")
    assert [row["status"] for row in load_rows] == ["success", "queued"]
    assert load_rows[0]["read_only"] is True
    assert load_rows[1]["read_only"] is False
    writable = [row["node_id"] for row in body["attempts"] if not row["read_only"]]
    assert writable == ["load"]

    assert poll_once() == run_id
    done = client.get(f"/runs/{run_id}").json()
    assert done["id"] == run_id
    assert done["status"] == "success"
    assert client.get(f"/dags/{dag_id}/runs").json()["total"] == 1
    extract_after = _rows(done, "extract")
    assert len(extract_after) == 1
    assert extract_after[0]["id"] == kept[0]["id"]
    assert extract_after[0]["status"] == "success"
    assert extract_marker.read_text(encoding="utf-8").count("ran") == 1
    assert load_marker.read_text(encoding="utf-8").count("ran") == 2


def test_deselected_order_follows_topology(client):
    dag_id, _version_id = _published(client, "order", CHAIN)
    run_id = _finished(client, dag_id)["id"]
    retried = _retry(client, run_id, node_id="start", node_ids=["load", "extract"])
    assert retried.status_code == 200, retried.text
    body = retried.json()
    assert body["id"] == run_id
    writable = [row["node_id"] for row in body["attempts"] if not row["read_only"]]
    assert writable == ["extract", "load"]
    start_rows = _rows(body, "start")
    assert len(start_rows) == 1
    assert start_rows[0]["status"] == "success"


def test_start_with_downstream_retries_the_whole_run(client):
    dag_id, version_id = _published(client, "whole", CHAIN)
    finished = _finished(client, dag_id)
    run_id = finished["id"]
    retried = _retry(
        client,
        run_id,
        node_id="start",
        node_ids=["start", "extract", "load"],
    )
    assert retried.status_code == 200, retried.text
    body = retried.json()
    assert body["id"] == run_id
    assert body["dag_version_id"] == version_id
    assert body["status"] == "queued"
    assert client.get(f"/dags/{dag_id}/runs").json()["total"] == 1
    writable = [row["node_id"] for row in body["attempts"] if not row["read_only"]]
    assert writable == ["start", "extract", "load"]


def test_nodes_outside_downstream_and_an_empty_set_are_refused(client):
    dag_id, _version_id = _published(client, "refused", CHAIN)
    finished = _finished(client, dag_id)
    run_id = finished["id"]
    before = client.get(f"/runs/{run_id}").json()

    outside = _retry(client, run_id, node_id="load", node_ids=["extract"])
    assert outside.status_code == 400, outside.text
    assert outside.json()["detail"]["reason"] == "node_not_in_downstream"
    assert outside.json()["detail"]["cause"] == "extract"

    empty = _retry(client, run_id, node_id="extract", node_ids=[])
    assert empty.status_code == 400, empty.text
    assert empty.json()["detail"]["reason"] == "retry_nodes_empty"

    duplicate = _retry(client, run_id, node_id="extract", node_ids=["load", "load"])
    assert duplicate.status_code == 400, duplicate.text
    assert duplicate.json()["detail"]["reason"] == "duplicate_retry_node"

    after = client.get(f"/runs/{run_id}").json()
    assert after["status"] == "success"
    assert after["id"] == run_id
    assert after["attempts"] == before["attempts"]
    assert client.get(f"/dags/{dag_id}/runs").json()["total"] == 1
