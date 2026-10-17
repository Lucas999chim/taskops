"""PATCH /dags/{id} can rename a task. Names stay unique."""

from __future__ import annotations


def test_patch_renames_a_task_and_keeps_the_name_when_only_concurrency_changes(client):
    created = client.post("/dags", json={"name": "nightly", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]

    renamed = client.patch(
        f"/dags/{dag_id}",
        json={"name": "nightly-etl", "concurrency": 2},
    )
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["name"] == "nightly-etl"
    assert renamed.json()["concurrency"] == 2

    detail = client.get(f"/dags/{dag_id}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["name"] == "nightly-etl"
    listed = client.get("/dags")
    assert listed.status_code == 200, listed.text
    row = next(item for item in listed.json() if item["id"] == dag_id)
    assert row["name"] == "nightly-etl"

    kept = client.patch(f"/dags/{dag_id}", json={"concurrency": 4})
    assert kept.status_code == 200, kept.text
    assert kept.json()["name"] == "nightly-etl"
    assert kept.json()["concurrency"] == 4
    assert client.get(f"/dags/{dag_id}").json()["name"] == "nightly-etl"


def test_duplicate_name_is_409_and_leaves_the_task_unchanged(client):
    first = client.post("/dags", json={"name": "nightly", "concurrency": 1})
    second = client.post("/dags", json={"name": "weekly", "concurrency": 1})
    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text
    dag_id = first.json()["id"]

    same = client.patch(f"/dags/{dag_id}", json={"name": "nightly", "concurrency": 3})
    assert same.status_code == 200, same.text
    assert same.json()["name"] == "nightly"
    assert same.json()["concurrency"] == 3

    conflict = client.patch(f"/dags/{dag_id}", json={"name": "weekly", "concurrency": 9})
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["detail"] == "dag name already exists"

    detail = client.get(f"/dags/{dag_id}").json()
    assert detail["name"] == "nightly"
    assert detail["concurrency"] == 3
    assert client.get(f"/dags/{second.json()['id']}").json()["name"] == "weekly"


def test_rename_rejects_a_blank_or_missing_name_and_a_missing_task(client):
    created = client.post("/dags", json={"name": "nightly"})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]

    blank = client.patch(f"/dags/{dag_id}", json={"name": "", "concurrency": 1})
    assert blank.status_code == 422
    null_name = client.patch(f"/dags/{dag_id}", json={"name": None, "concurrency": 1})
    assert null_name.status_code == 422
    too_long = client.patch(f"/dags/{dag_id}", json={"name": "x" * 256, "concurrency": 1})
    assert too_long.status_code == 422
    missing = client.patch("/dags/999", json={"name": "ghost", "concurrency": 1})
    assert missing.status_code == 404
    assert client.get(f"/dags/{dag_id}").json()["name"] == "nightly"
