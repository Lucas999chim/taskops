"""Byte-offset continue-read and whole-file download for attempt logs."""

from __future__ import annotations

import subprocess
import sys
from typing import cast

import pytest

from app.services.logs import (
    LOG_PREFIX,
    LogLevel,
    append_log,
    attempt_log_file,
    log_message,
    logged_stdout,
    read_log_slice,
)
from app.services.operators.sql_execute import _log_result


def _attempt(client) -> tuple[int, int, int]:
    created = client.post("/dags", json={"name": "log-read", "concurrency": 1})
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


def test_append_log_prefixes_timestamp_level_and_message(tmp_path):
    path = tmp_path / "attempt.log"
    append_log(path, "hello")
    append_log(path, "careful", level="WARN")
    append_log(path, "boom", level="ERROR")
    append_log(path, "a\nb", level="DEBUG")
    append_log(path, "\n", level="INFO")
    lines = path.read_text(encoding="utf-8").splitlines()
    assert [log_message(line) for line in lines] == ["hello", "careful", "boom", "a", "b", ""]
    assert " INFO - hello" in lines[0]
    assert " WARN - careful" in lines[1]
    assert " ERROR - boom" in lines[2]
    assert " DEBUG - a" in lines[3]
    assert all(LOG_PREFIX.fullmatch(line) for line in lines)
    assert log_message("plain old line") == "plain old line"
    before = path.read_text(encoding="utf-8")
    append_log(path, "")
    assert path.read_text(encoding="utf-8") == before
    with pytest.raises(ValueError):
        append_log(path, "nope", level=cast(LogLevel, "TRACE"))


def test_logged_stdout_prefixes_child_lines(tmp_path):
    path = tmp_path / "child.log"
    with logged_stdout(path) as handle:
        process = subprocess.Popen(
            [sys.executable, "-c", "print('out'); print(); print('err')"],
            stdout=handle,
            stderr=subprocess.STDOUT,
        )
        assert process.wait(timeout=10) == 0
    assert [log_message(line) for line in path.read_text(encoding="utf-8").splitlines()] == [
        "out",
        "",
        "err",
    ]


def test_sql_result_log_counts_rows_without_dumping_cells(tmp_path):
    path = tmp_path / "rows.log"
    secret = "cell-must-not-be-logged"

    class _Cursor:
        description = [("n",), ("label",)]
        rowcount = -1

        def __init__(self) -> None:
            self._rows = [(index, secret) for index in range(21)]

        def fetchmany(self, count: int) -> list[tuple[int, str]]:
            batch = self._rows[:count]
            del self._rows[:count]
            return batch

    _log_result(path, _Cursor(), "SELECT n, label FROM secret")
    text = path.read_text(encoding="utf-8")
    lines = text.splitlines()
    messages = [log_message(line) for line in lines]
    assert messages == ["SELECT returned 21 rows"]
    assert " INFO - SELECT returned 21 rows" in lines[0]
    assert secret not in text
    assert "|" not in text
    assert "omitted" not in text


def test_sql_result_log_reports_rows_affected(tmp_path):
    path = tmp_path / "dml.log"

    class _Cursor:
        description = None
        rowcount = 2

    _log_result(path, _Cursor(), "UPDATE accounts SET active = 0")
    line = path.read_text(encoding="utf-8").splitlines()[0]
    assert log_message(line) == "UPDATE affected 2 rows"
    assert " INFO - UPDATE affected 2 rows" in line


def test_old_plain_log_still_reads(client):
    dag_id, run_id, attempt_id = _attempt(client)
    payload = "hello\nno prefix here\n"
    _write(dag_id, run_id, attempt_id, payload.encode())
    content, next_offset, eof = read_log_slice(dag_id, run_id, attempt_id, 0)
    assert content == payload
    assert next_offset == len(payload.encode())
    assert eof is True
    assert [log_message(line) for line in content.splitlines()] == ["hello", "no prefix here"]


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


def test_run_detail_reports_attempt_log_start_and_end(client):
    dag_id, run_id, attempt_id = _attempt(client)
    bare = client.get(f"/runs/{run_id}").json()["attempts"][0]
    assert bare["started_at"] is None
    assert bare["finished_at"] is None
    _write(
        dag_id,
        run_id,
        attempt_id,
        b"[2026-10-16T05:55:01.123Z] INFO - started bash\n"
        b"[2026-10-16T05:55:03.051Z] INFO - bash exited with code 0: true\n",
    )
    row = client.get(f"/runs/{run_id}").json()["attempts"][0]
    assert row["started_at"] == "2026-10-16T05:55:01.123Z"
    assert row["finished_at"] == "2026-10-16T05:55:03.051Z"
