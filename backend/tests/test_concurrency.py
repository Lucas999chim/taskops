"""concurrency replaces single_run: default, patch, and the legacy migration."""

from __future__ import annotations


from sqlalchemy import text

from app.database import get_engine


def test_new_task_defaults_to_concurrency_one_and_patch_updates_it(client):
    created = client.post("/dags", json={"name": "plain"})
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["concurrency"] == 1
    dag_id = body["id"]

    listed = client.get("/dags")
    assert listed.status_code == 200, listed.text
    row = next(item for item in listed.json() if item["id"] == dag_id)
    assert row["concurrency"] == 1
    detail = client.get(f"/dags/{dag_id}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["concurrency"] == 1

    updated = client.patch(f"/dags/{dag_id}", json={"concurrency": 3})
    assert updated.status_code == 200, updated.text
    assert updated.json()["concurrency"] == 3
    assert client.get(f"/dags/{dag_id}").json()["concurrency"] == 3

    zero = client.patch(f"/dags/{dag_id}", json={"concurrency": 0})
    assert zero.status_code == 422
    negative = client.post("/dags", json={"name": "nope", "concurrency": -1})
    assert negative.status_code == 422
    missing = client.patch("/dags/999", json={"concurrency": 2})
    assert missing.status_code == 404


def test_debug_try_and_dry_run_do_not_consume_concurrency(client):
    created = client.post("/dags", json={"name": "side", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    definition = {
        "nodes": [{"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "true"}}],
        "edges": [],
    }
    assert client.post(f"/dags/{dag_id}/versions", json={"definition": definition}).status_code == 201

    assert client.post(f"/dags/{dag_id}/debug", json={"definition": definition}).status_code == 201
    first = client.post(f"/dags/{dag_id}/trigger", json={})
    assert first.status_code == 201, first.text
    assert client.post(f"/runs/{first.json()['id']}/cancel").status_code == 200

    assert client.post(f"/dags/{dag_id}/try-run", json={"node_id": "n"}).status_code == 201
    second = client.post(f"/dags/{dag_id}/trigger", json={})
    assert second.status_code == 201, second.text
    assert client.post(f"/runs/{second.json()['id']}/cancel").status_code == 200

    assert client.post(f"/dags/{dag_id}/dry-run", json={}).status_code == 201
    third = client.post(f"/dags/{dag_id}/trigger", json={})
    assert third.status_code == 201, third.text
    blocked = client.post(f"/dags/{dag_id}/trigger", json={})
    assert blocked.status_code == 409
    assert blocked.json()["detail"]["holder"]["run_id"] == third.json()["id"]

def _concurrency_by_name() -> dict[str, int]:
    with get_engine().connect() as connection:
        return {
            name: concurrency
            for name, concurrency in connection.execute(
                text("SELECT name, concurrency FROM dags ORDER BY id")
            )
        }
