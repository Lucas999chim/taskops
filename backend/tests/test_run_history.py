"""Task list and per-task run history reads."""

from __future__ import annotations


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


def test_dag_run_history_is_newest_first(client):
    dag_id = _dag(client, "history", concurrency=2)
    other_id = _dag(client, "other")
    first = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    second = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "grace"})
    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text

    listed = client.get(f"/dags/{dag_id}/runs")
    assert listed.status_code == 200, listed.text
    rows = listed.json()["items"]
    assert [row["id"] for row in rows] == [second.json()["id"], first.json()["id"]]
    assert rows[0]["status"] == "queued"
    assert rows[0]["triggered_by"] == "local-admin"
    assert rows[0]["dag_id"] == dag_id
    assert "attempts" not in rows[0]

    missing = client.get("/dags/999/runs")
    assert missing.status_code == 404
    assert missing.json()["detail"] == "dag not found"

    tasks = client.get("/dags")
    assert tasks.status_code == 200, tasks.text
    by_id = {row["id"]: row for row in tasks.json()}
    assert by_id[dag_id]["name"] == "history"
    assert by_id[dag_id]["latest_run"]["id"] == second.json()["id"]
    assert by_id[other_id]["latest_run"] is None

    one = client.get(f"/dags/{dag_id}")
    assert one.status_code == 200, one.text
    assert one.json()["name"] == "history"
    assert one.json()["latest_run"]["triggered_by"] == "local-admin"
    assert client.get("/dags/999").status_code == 404


def test_dag_with_no_runs_lists_empty_history(client):
    dag_id = _dag(client, "empty-history")
    listed = client.get(f"/dags/{dag_id}/runs")
    assert listed.status_code == 200
    assert listed.json()["items"] == []
