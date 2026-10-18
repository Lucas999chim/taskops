"""Global run list is newest first and does not include attempt bodies."""

from __future__ import annotations


def _dag(client, name: str) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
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


def test_global_runs_are_newest_first_across_tasks(client):
    alpha = _dag(client, "alpha")
    beta = _dag(client, "beta")
    first = client.post(f"/dags/{alpha}/trigger", json={"triggered_by": "ada"})
    second = client.post(f"/dags/{beta}/trigger", json={"triggered_by": "grace"})
    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text

    listed = client.get("/runs")
    assert listed.status_code == 200, listed.text
    rows = listed.json()["items"]
    assert [row["id"] for row in rows] == [second.json()["id"], first.json()["id"]]
    assert rows[0]["dag_id"] == beta
    assert rows[0]["dag_name"] == "beta"
    assert rows[0]["status"] == "queued"
    assert rows[0]["triggered_by"] == "local-admin"
    assert rows[1]["dag_name"] == "alpha"
    assert "attempts" not in rows[0]
    assert rows[0]["id"] == client.get(f"/runs/{rows[0]['id']}").json()["id"]


def test_global_runs_empty(client):
    assert client.get("/runs").json()["items"] == []
