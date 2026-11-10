"""GET /runs/{id}/xcom reads attempt logs and does not write them."""

from __future__ import annotations

from app.services.logs import attempt_log_file

_GRAPH = {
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


def _queued(client) -> tuple[int, int, int]:
    created = client.post("/dags", json={"name": "xcom-read", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": _GRAPH})
    assert version.status_code == 201, version.text
    queued = client.post(f"/dags/{dag_id}/trigger", json={})
    assert queued.status_code == 201, queued.text
    body = queued.json()
    attempt = body["attempts"][0]
    return dag_id, body["id"], attempt["id"]


def _xcom(client, run_id: int, attempt_id: int) -> dict:
    response = client.get(f"/runs/{run_id}/xcom")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["run_id"] == run_id
    match = next(row for row in body["attempts"] if row["attempt_id"] == attempt_id)
    assert "values" in match["xcom"] or "reason" in match["xcom"]
    assert not ("values" in match["xcom"] and "reason" in match["xcom"])
    return match["xcom"]


def test_xcom_route_reads_values_and_leaves_the_file(client):
    dag_id, run_id, attempt_id = _queued(client)
    path = attempt_log_file(dag_id, run_id, attempt_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "\n".join(
            [
                '[2026-10-16T05:55:01.123Z] INFO - XCOM {"rows": 120, "ok": true}',
                "[2026-10-16T05:55:01.124Z] INFO - done",
                "",
            ]
        ),
        encoding="utf-8",
    )
    before = path.read_bytes()
    assert _xcom(client, run_id, attempt_id) == {
        "status": "ok",
        "values": {"rows": 120, "ok": True},
    }
    assert path.read_bytes() == before


def test_xcom_route_invalid_line_hides_values_and_leaves_the_file(client):
    dag_id, run_id, attempt_id = _queued(client)
    path = attempt_log_file(dag_id, run_id, attempt_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        '[2026-10-16T05:55:01.123Z] INFO - XCOM {"rows": 120}\n'
        "[2026-10-16T05:55:01.124Z] INFO - XCOM {nope}\n",
        encoding="utf-8",
    )
    before = path.read_bytes()
    assert _xcom(client, run_id, attempt_id) == {
        "status": "invalid",
        "reason": "xcom json is invalid",
    }
    assert path.read_bytes() == before


def test_xcom_route_missing_file_is_empty_and_stays_missing(client):
    dag_id, run_id, attempt_id = _queued(client)
    path = attempt_log_file(dag_id, run_id, attempt_id)
    assert not path.exists()
    assert _xcom(client, run_id, attempt_id) == {"status": "ok", "values": {}}
    assert not path.exists()


def test_xcom_route_rejects_a_non_finite_value(client):
    dag_id, run_id, attempt_id = _queued(client)
    path = attempt_log_file(dag_id, run_id, attempt_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        '[2026-10-16T05:55:01.123Z] INFO - XCOM {"rows": 120, "n": 1e309}\n',
        encoding="utf-8",
    )
    assert _xcom(client, run_id, attempt_id) == {
        "status": "invalid",
        "reason": "xcom value is not finite: n",
    }
