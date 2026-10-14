"""Publishing a DagVersion appends a new row and leaves older rows unchanged."""

from __future__ import annotations


def _dag(client, name: str) -> int:
    created = client.post("/dags", json={"name": name})
    assert created.status_code == 201, created.text
    return created.json()["id"]


def test_published_versions_stay_immutable(client):
    dag_id = _dag(client, "canvas")
    first_definition = {
        "nodes": [
            {
                "id": "write",
                "operator": "bash",
                "pass_output_to_downstream": False,
                "config": {"command": "echo v1"},
                "position": {"x": 40, "y": 80},
            }
        ],
        "edges": [],
    }
    first = client.post(f"/dags/{dag_id}/versions", json={"definition": first_definition})
    assert first.status_code == 201, first.text
    assert first.json()["version"] == 1

    second_definition = {
        "nodes": [
            {
                "id": "write",
                "operator": "bash",
                "pass_output_to_downstream": False,
                "config": {"command": "echo v2"},
                "position": {"x": 120, "y": 80},
            },
            {
                "id": "wait",
                "operator": "timedelta",
                "pass_output_to_downstream": False,
                "config": {"seconds": 1},
                "position": {"x": 320, "y": 80},
            },
        ],
        "edges": [{"source": "write", "target": "wait"}],
    }
    second = client.post(f"/dags/{dag_id}/versions", json={"definition": second_definition})
    assert second.status_code == 201, second.text
    assert second.json()["version"] == 2

    listed = client.get(f"/dags/{dag_id}/versions")
    assert listed.status_code == 200, listed.text
    rows = listed.json()
    assert [row["version"] for row in rows] == [2, 1]
    assert rows[0]["definition"] == second_definition
    assert rows[1]["definition"] == first_definition
    assert rows[1]["definition"]["nodes"][0]["config"]["command"] == "echo v1"

    assert client.get("/dags/999/versions").status_code == 404


def test_dag_without_versions_lists_empty(client):
    dag_id = _dag(client, "blank-canvas")
    listed = client.get(f"/dags/{dag_id}/versions")
    assert listed.status_code == 200
    assert listed.json() == []
