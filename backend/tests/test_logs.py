"""Byte-offset continue-read and whole-file download for attempt logs."""

from __future__ import annotations

from app.services.logs import attempt_log_file, read_log_slice


def _attempt(client) -> tuple[int, int, int]:
    created = client.post("/dags", json={"name": "log-read", "single_run": False})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [{"id": "n", "operator": "bash", "config": {"command": "true"}}],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    triggered = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert triggered.status_code == 201, triggered.text
    body = triggered.json()
    return dag_id, body["id"], body["attempts"][0]["id"]


def _write(dag_id: int, run_id: int, attempt_id: int, payload: bytes) -> None:
    path = attempt_log_file(dag_id, run_id, attempt_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(payload)


def test_read_log_slice_continues_on_utf8_boundaries(client, monkeypatch):
    monkeypatch.setattr("app.services.logs.LOG_READ_LIMIT", 4)
    dag_id, run_id, attempt_id = _attempt(client)
    payload = "你好".encode()
    _write(dag_id, run_id, attempt_id, payload)

    content, next_offset, eof = read_log_slice(dag_id, run_id, attempt_id, 0)
    assert (content, next_offset, eof) == ("你", 3, False)

    parts = [content]
    offset = next_offset
    for _ in range(8):
        content, next_offset, eof = read_log_slice(dag_id, run_id, attempt_id, offset)
        assert len(content.encode("utf-8")) == next_offset - offset
        parts.append(content)
        offset = next_offset
        if eof:
            break
    else:
        raise AssertionError("continue-read did not reach eof")

    assert "".join(parts).encode("utf-8") == payload
    assert offset == len(payload)
    content, next_offset, eof = read_log_slice(dag_id, run_id, attempt_id, offset)
    assert content == ""
    assert next_offset == len(payload)
    assert eof is True
    content, next_offset, eof = read_log_slice(dag_id, run_id, attempt_id, 100)
    assert (content, next_offset, eof) == ("", len(payload), True)


def test_missing_log_is_eof(client):
    dag_id, run_id, attempt_id = _attempt(client)
    content, next_offset, eof = read_log_slice(dag_id, run_id, attempt_id, 0)
    assert (content, next_offset, eof) == ("", 0, True)


def test_log_route_continue_read_and_download(client, monkeypatch):
    monkeypatch.setattr("app.services.logs.LOG_READ_LIMIT", 5)
    dag_id, run_id, attempt_id = _attempt(client)
    payload = ("start\n" + "你好" * 10 + "\nend").encode()
    _write(dag_id, run_id, attempt_id, payload)
    url = f"/runs/{run_id}/attempts/{attempt_id}/log"

    parts: list[str] = []
    offset = 0
    for _ in range(30):
        response = client.get(url, params={"offset": offset})
        assert response.status_code == 200, response.text
        body = response.json()
        assert set(body) >= {"content", "next_offset", "eof"}
        assert len(body["content"].encode("utf-8")) == body["next_offset"] - offset
        parts.append(body["content"])
        offset = body["next_offset"]
        if body["eof"]:
            break
    else:
        raise AssertionError("log route did not reach eof")

    assert "".join(parts).encode("utf-8") == payload
    again = client.get(url, params={"offset": offset})
    assert again.status_code == 200, again.text
    assert again.json()["content"] == ""
    assert again.json()["eof"] is True
    assert again.json()["next_offset"] == len(payload)

    middle = client.get(url, params={"offset": 6})
    assert middle.status_code == 200, middle.text
    assert middle.json()["content"].encode("utf-8") == payload[6 : middle.json()["next_offset"]]
    assert not middle.json()["content"].startswith("start")

    downloaded = client.get(url, params={"download": True, "offset": 4})
    assert downloaded.status_code == 200, downloaded.text
    assert downloaded.content == payload
    disposition = downloaded.headers["content-disposition"]
    assert f'filename="{attempt_id}.log"' in disposition

    missing = client.get(f"/runs/{run_id}/attempts/999999/log")
    assert missing.status_code == 404
    negative = client.get(url, params={"offset": -1})
    assert negative.status_code == 400
