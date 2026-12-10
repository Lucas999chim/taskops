"""Debug and try-runs stay out of the global Runs lists and dashboard health."""

from __future__ import annotations

from app.worker import poll_once

GRAPH = {
    "nodes": [
        {
            "id": "n",
            "display_name": "n",
            "operator": "bash",
            "config": {"command": "true"},
            "position": {"x": 40, "y": 120},
        }
    ],
    "edges": [],
}


def _dag(client, name: str) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": GRAPH})
    assert published.status_code == 201, published.text
    return dag_id


def test_debug_and_try_runs_are_hidden_from_runs_and_dashboard(client):
    dag_id = _dag(client, "hidden debug")

    debug = client.post(f"/dags/{dag_id}/debug", json={})
    assert debug.status_code == 201, debug.text
    assert debug.json()["kind"] == "debug"

    tried = client.post(f"/dags/{dag_id}/try-run", json={"node_id": "n"})
    assert tried.status_code == 201, tried.text
    assert poll_once() == tried.json()["id"]

    formal = client.get("/runs")
    assert formal.status_code == 200, formal.text
    assert formal.json()["total"] == 0

    nodes = client.get("/node-runs")
    assert nodes.status_code == 200, nodes.text
    assert nodes.json()["total"] == 0

    dashboard = client.get("/dashboard/summary?range=24h")
    assert dashboard.status_code == 200, dashboard.text
    body = dashboard.json()
    assert body["kpis"]["total_runs"] == 0
    assert body["issues"]["recent_runs"] == []
    task_row = next(row for row in body["tasks"] if row["id"] == dag_id)
    assert task_row["runs_in_range"] == 0

    history = client.get(f"/dags/{dag_id}/debug-runs")
    assert history.status_code == 200, history.text
    assert history.json()["total"] == 2
