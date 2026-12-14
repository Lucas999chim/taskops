"""The XCom endpoint reads ``attempt_xcom``, not the attempt log.

Each attempt reports only the rows it published, with the original JSON type.
An attempt with no rows — the placeholder attempt a trigger creates, a
legacy run, or one the retention sweep cleaned — reports empty values; the
log file is never parsed or written here.
"""

from __future__ import annotations

import os

import pytest

from app.services.logs import attempt_log_file
from app.services.xcom_store import store_attempt_xcom
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

_PUSH = {
    "nodes": [
        {
            "id": "n",
            "display_name": "n",
            "operator": "bash",
            "config": {
                "command": "printf '%s\\n' 'XCOM {\"rows\": 120, \"ok\": true}'"
            },
            "pass_output_to_downstream": True,
        }
    ],
    "edges": [],
}

_CHAIN = {
    "nodes": [
        {
            "id": "a",
            "display_name": "a",
            "operator": "bash",
            "config": {
                "command": "printf '%s\\n' 'XCOM {\"token\": \"first\"}'",
            },
            "pass_output_to_downstream": True,
        },
        {
            "id": "b",
            "display_name": "b",
            "operator": "bash",
            "config": {"command": "true"},
        },
    ],
    "edges": [{"source": "a", "target": "b"}],
}


def _queued(client, name: str, definition: dict) -> tuple[int, int]:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    queued = client.post(f"/dags/{dag_id}/trigger", json={})
    assert queued.status_code == 201, queued.text
    return dag_id, queued.json()["id"]


def _body(client, run_id: int) -> dict:
    response = client.get(f"/runs/{run_id}/xcom")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["run_id"] == run_id
    return body


def _of_node(body: dict, node_id: str | None) -> list[dict]:
    return [row for row in body["attempts"] if row["node_id"] == node_id]


def test_xcom_route_reads_rows_after_the_log_file_is_deleted(client):
    dag_id, run_id = _queued(client, "xcom-read", _PUSH)
    assert poll_once() == run_id

    body = _body(client, run_id)
    (node,) = _of_node(body, "n")
    assert node["attempt_number"] == 1
    assert node["xcom"] == {"status": "ok", "values": {"rows": 120, "ok": True}}
    (placeholder,) = _of_node(body, None)
    assert placeholder["xcom"] == {"status": "ok", "values": {}}

    path = attempt_log_file(dag_id, run_id, node["attempt_id"])
    assert path.is_file()
    os.remove(path)

    body = _body(client, run_id)
    assert _of_node(body, "n")[0]["xcom"] == {"status": "ok", "values": {"rows": 120, "ok": True}}
    assert _of_node(body, None)[0]["xcom"] == {"status": "ok", "values": {}}


def test_xcom_route_lists_each_attempt_with_its_own_rows(client):
    dag_id, run_id = _queued(client, "xcom-attempts", _CHAIN)
    assert poll_once() == run_id

    body = _body(client, run_id)
    assert len(_of_node(body, None)) == 1
    assert len(_of_node(body, "a")) == 1
    assert _of_node(body, "a")[0]["xcom"]["values"] == {"token": "first"}
    assert _of_node(body, "b")[0]["xcom"]["values"] == {}

    cleared = client.post(
        f"/runs/{run_id}/clear",
        json={
            "confirm_text": "I understand there is no automatic rollback, and I confirm.",
            "actor": "ada",
            "node_ids": ["a"],
            "cascade": False,
        },
    )
    assert cleared.status_code == 200, cleared.text
    assert poll_once() == run_id

    body = _body(client, run_id)
    rows = sorted(_of_node(body, "a"), key=lambda row: row["attempt_id"])
    assert [row["attempt_number"] for row in rows] == [1, 2]
    assert rows[0]["xcom"]["values"] == {}
    assert rows[1]["xcom"]["values"] == {"token": "first"}
    # The placeholder and the untouched node keep their single attempts.
    assert len(_of_node(body, None)) == 1
    assert len(_of_node(body, "b")) == 1


def test_xcom_route_reports_a_legacy_run_as_empty(client):
    dag_id, run_id = _queued(client, "xcom-legacy", _PUSH)
    (placeholder,) = _of_node(_body(client, run_id), None)
    path = attempt_log_file(dag_id, run_id, placeholder["attempt_id"])
    assert not path.exists()

    assert placeholder["xcom"] == {"status": "ok", "values": {}}
    assert not path.exists()


def test_xcom_route_reports_a_non_finite_stored_value_as_invalid(client):
    dag_id, run_id = _queued(client, "xcom-infinite", _PUSH)
    assert poll_once() == run_id
    (node,) = _of_node(_body(client, run_id), "n")

    # What an older execution stored when a node printed XCOM {"n": 1e309}:
    # the string form "inf" plus a typed_json of Infinity.
    store_attempt_xcom(
        run_id=run_id,
        node_id="n",
        attempt_id=node["attempt_id"],
        values={"n": "inf"},
        typed={"n": float("inf")},
    )

    match = next(
        row
        for row in _body(client, run_id)["attempts"]
        if row["attempt_id"] == node["attempt_id"]
    )
    assert match["xcom"] == {
        "status": "invalid",
        "reason": "xcom value is not finite: n",
    }
