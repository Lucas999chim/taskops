from __future__ import annotations

import csv
import gc
import io
import inspect
import os
import re
import zipfile

import psycopg
import pytest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.engine import make_url

from app.config import get_settings
from app.database import get_session_factory
from app.models.data_source import DataSource
from app.services.logs import log_message
from app.services.operators import sql_export as sql_export_module
from app.services.operators.binding import AttemptCtx
from app.services.operators.sql_export import (
    ExportRejected,
    execute,
    single_result_statement,
)
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


class _Watch:
    cancelled = False

    def bind_sql(self, connection: object) -> None:
        return None


def _source(client, database, name: str, password: str | None = None) -> None:
    effective = password if password is not None else database.password
    created = client.post(
        "/data-sources",
        json={
            "name": name,
            "jdbc_url": database.jdbc_url,
            "driver": "postgresql",
            "username": database.username,
            "password": effective,
        },
    )
    assert created.status_code == 201, created.text
    assert effective not in created.text


def _publish(client, name: str, nodes: list[dict], edges: list[dict] | None = None) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": {"nodes": nodes, "edges": [] if edges is None else edges}},
    )
    assert version.status_code == 201, version.text
    return dag_id


def _node(config: dict, *, node_id: str = "export", inputs: list[dict] | None = None) -> dict:
    # The XCom endpoint reads attempt_xcom, so a test that reads published
    # values needs the flag on; the operator writes the XCOM line either way.
    node = {
        "id": node_id,
        "display_name": node_id,
        "operator": "sql_export",
        "pass_output_to_downstream": True,
        "config": config,
    }
    if inputs is not None:
        node["inputs"] = inputs
    return node


def _keep(monkeypatch) -> None:
    return None


def _run(client, dag_id: int, inputs: dict | None = None) -> dict:
    body = {} if inputs is None else {"inputs": inputs}
    queued = client.post(f"/dags/{dag_id}/trigger", json=body)
    assert queued.status_code == 201, queued.text
    run_id = queued.json()["id"]
    assert poll_once() == run_id
    response = client.get(f"/runs/{run_id}")
    assert response.status_code == 200, response.text
    return response.json()


def _attempt(body: dict, node_id: str = "export") -> dict:
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _log(client, run_id: int, attempt_id: int) -> tuple[str, list[str]]:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    content = response.json()["content"]
    return content, [log_message(line) for line in content.splitlines()]


def _xcom(client, run_id: int, attempt_id: int) -> dict:
    response = client.get(f"/runs/{run_id}/xcom")
    assert response.status_code == 200, response.text
    match = next(row for row in response.json()["attempts"] if row["attempt_id"] == attempt_id)
    assert match["xcom"]["status"] == "ok", match["xcom"]
    return match["xcom"]["values"]


def _directory(dag_id: int, run_id: int) -> Path:
    return get_settings().operator_workdir_path() / "files" / str(dag_id) / str(run_id)


def _files(dag_id: int, run_id: int) -> list[Path]:
    root = _directory(dag_id, run_id)
    if not root.exists():
        return []
    # Reserved .taskops-* metadata (artifact manifest and its lock) is not an artifact.
    return sorted(
        path
        for path in root.iterdir()
        if path.is_file() and not path.name.startswith(".taskops-")
    )


def _seed(database, statements: list[str]) -> None:
    for statement in statements:
        database.execute(statement)


def _csv_config(source: str, sql: str, **extra: object) -> dict:
    return {"data_source": source, "format": "csv", "sql": sql, **extra}


def _ctx(tmp_path: Path, config: dict, *, attempt_id: int = 41) -> AttemptCtx:
    return AttemptCtx(
        operator="sql_export",
        run_id=8,
        dag_id=4,
        attempt_id=attempt_id,
        node_id="export",
        config=config,
        visible=config,
        log_path=tmp_path / "export.log",
        cancel=_Watch(),  # type: ignore[arg-type]
        timeout_seconds=30,
        run_dir=tmp_path / "run",
        parents=set(),
        typed={},
        outgoing=(),
    )


def test_csv_writes_one_quoted_file_with_a_bom(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "warehouse")
    _seed(
        database,
        [
            "CREATE TABLE note(body TEXT, n INTEGER)",
            "INSERT INTO note(body, n) VALUES ('a,b', 1)",
            "INSERT INTO note(body, n) VALUES ('say \"hi\"', 2)",
            "INSERT INTO note(body, n) VALUES ('line\nbreak', 3)",
        ],
    )
    dag_id = _publish(
        client,
        "csv-quote",
        [
            _node(
                _csv_config(
                    "warehouse",
                    "SELECT body, n FROM note ORDER BY n",
                )
            )
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success"
    attempt = _attempt(body)
    content, messages = _log(client, body["id"], attempt["id"])
    assert "started sql_export" in messages
    assert any(message.startswith("running sql_export:") for message in messages)
    assert any(message.startswith("sql_export exited with code 0:") for message in messages)
    assert "acquired connection slot" in content
    name = "export.csv"
    values = _xcom(client, body["id"], attempt["id"])
    assert values["format"] == "csv"
    assert values["row_count"] == 3
    assert values["output_path"] == name
    assert values["byte_size"] == (_directory(dag_id, body["id"]) / name).stat().st_size
    published = _files(dag_id, body["id"])
    assert [path.name for path in published] == [name]
    raw = published[0].read_bytes()
    assert raw.startswith(b"\xef\xbb\xbf")
    rows = list(csv.reader(io.StringIO(raw.decode("utf-8-sig")), dialect=csv.excel))
    assert rows == [
        ["body", "n"],
        ["a,b", "1"],
        ['say "hi"', "2"],
        ["line\nbreak", "3"],
    ]
    text = raw.decode("utf-8-sig")
    assert "\r\n" in text
    assert '"a,b"' in text
    assert '"say ""hi"""' in text


def test_csv_utf8_has_no_bom(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "plain")
    _seed(database, ["CREATE TABLE t(label TEXT)", "INSERT INTO t(label) VALUES ('ok')"])
    dag_id = _publish(
        client,
        "csv-utf8",
        [_node(_csv_config("plain", "SELECT label FROM t", encoding="utf-8"))],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success"
    attempt = _attempt(body)
    name = "export.csv"
    raw = (_directory(dag_id, body["id"]) / name).read_bytes()
    assert not raw.startswith(b"\xef\xbb\xbf")
    rows = list(csv.reader(io.StringIO(raw.decode("utf-8")), dialect=csv.excel))
    assert rows == [["label"], ["ok"]]
    assert _xcom(client, body["id"], attempt["id"])["output_path"] == name


def test_csv_with_no_rows_writes_no_file(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "empty")
    dag_id = _publish(
        client,
        "csv-empty",
        [_node(_csv_config("empty", "SELECT 1 AS n WHERE false"))],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success"
    attempt = _attempt(body)
    assert _files(dag_id, body["id"]) == []
    assert _xcom(client, body["id"], attempt["id"]) == {"row_count": 0, "format": "csv"}
    _content, messages = _log(client, body["id"], attempt["id"])
    assert any(message.startswith("sql_export exited with code 0:") for message in messages)


def test_filename_prefix_is_kept_without_attempt_id(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "prefixed")
    dag_id = _publish(
        client,
        "csv-prefix",
        [_node(_csv_config("prefixed", "SELECT 7 AS n", filename_prefix="orders-"))],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success"
    attempt = _attempt(body)
    name = "orders-.csv"
    assert [path.name for path in _files(dag_id, body["id"])] == [name]
    assert _xcom(client, body["id"], attempt["id"])["output_path"] == name


def test_exact_filename_extension_dedup_and_allow_download_false(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "exact")
    dag_id = _publish(
        client,
        "csv-exact",
        [
            _node(
                _csv_config(
                    "exact",
                    "SELECT 42 AS n",
                    filename="orders_{{ ds_nodash }}",
                    allow_download=False,
                ),
                node_id="templated",
            ),
            _node(
                _csv_config(
                    "exact",
                    "SELECT 9 AS n",
                    filename="report.CSV",
                ),
                node_id="with_ext",
            ),
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success", body
    by_node = {row["node_id"]: row for row in body["attempts"]}
    templated_name = _xcom(client, body["id"], by_node["templated"]["id"])["output_path"]
    assert re.fullmatch(r"orders_\d{8}\.csv", templated_name), templated_name
    assert _xcom(client, body["id"], by_node["with_ext"]["id"])["output_path"] == "report.CSV"

    listed = client.get(f"/runs/{body['id']}/artifacts")
    assert listed.status_code == 200, listed.text
    assert [row["path"] for row in listed.json()["artifacts"]] == ["report.CSV"]
    assert client.get(f"/runs/{body['id']}/artifacts/{templated_name}").status_code == 404
    assert client.get(f"/runs/{body['id']}/artifacts/.taskops-artifact-policy.json").status_code == 404
    assert client.get(f"/runs/{body['id']}/artifacts/report.CSV").status_code == 200


def test_missing_sql_is_refused_and_writes_no_file(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "missing")
    dag_id = _publish(client, "csv-missing", [_node({"data_source": "missing", "format": "csv"})])
    body = _run(client, dag_id)
    assert body["status"] == "failed"
    attempt = _attempt(body)
    assert attempt["status"] == "failed"
    _content, messages = _log(client, body["id"], attempt["id"])
    assert "started sql_export" in messages
    assert "sql_export failed: sql is required" in messages
    assert not any("exited" in message for message in messages)
    assert _files(dag_id, body["id"]) == []


def test_credential_failure_hides_the_password(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    password = "s3cret-db-pass"
    _source(client, database, "locked", password)
    with get_session_factory()() as session:
        row = session.scalar(select(DataSource).where(DataSource.name == "locked"))
        assert row is not None
        row.password_ciphertext = "not-a-fernet-token"
        session.commit()
    dag_id = _publish(client, "csv-locked", [_node(_csv_config("locked", "SELECT 1"))])
    body = _run(client, dag_id)
    assert body["status"] == "failed"
    attempt = _attempt(body)
    content, messages = _log(client, body["id"], attempt["id"])
    assert "sql_export failed: credential decrypt failed" in messages
    assert not any("exited" in message for message in messages)
    assert password not in content
    assert "not-a-fernet-token" not in content
    assert _files(dag_id, body["id"]) == []


def test_timeout_fails_and_publishes_no_file(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "slow")
    dag_id = _publish(
        client,
        "csv-timeout",
        [
            _node(
                _csv_config(
                    "slow",
                    "WITH RECURSIVE c(x) AS ("
                    "SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500000000"
                    ") SELECT max(x) FROM c",
                    timeout_seconds=1,
                )
            )
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "failed"
    attempt = _attempt(body)
    _content, messages = _log(client, body["id"], attempt["id"])
    assert "started sql_export" in messages
    assert any(message.startswith("running sql_export:") for message in messages)
    assert "sql_export exited with code 1: timeout" in messages
    assert _files(dag_id, body["id"]) == []


def test_mutations_do_not_change_the_database(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "mutate")
    _seed(database, ["CREATE TABLE t(n INTEGER)", "INSERT INTO t(n) VALUES (1)"])
    for index, (verb, sql) in enumerate(
        (("INSERT", "INSERT INTO t(n) VALUES (2)"), ("UPDATE", "UPDATE t SET n = 9"))
    ):
        dag_id = _publish(client, f"csv-mutate-{index}", [_node(_csv_config("mutate", sql))])
        body = _run(client, dag_id)
        assert body["status"] == "failed"
        attempt = _attempt(body)
        _content, messages = _log(client, body["id"], attempt["id"])
        assert f"sql_export failed: {verb} is not a result set" in messages
        assert not any("exited" in message for message in messages)
        assert _files(dag_id, body["id"]) == []
    with database.connect() as connection:
        assert connection.execute("SELECT n FROM t").fetchall() == [(1,)]


def test_sql_failure_leaves_no_file(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "bad")
    dag_id = _publish(client, "csv-bad", [_node(_csv_config("bad", "SELECT missing_column"))])
    body = _run(client, dag_id)
    assert body["status"] == "failed"
    attempt = _attempt(body)
    _content, messages = _log(client, body["id"], attempt["id"])
    assert "started sql_export" in messages
    assert any(message.startswith("running sql_export:") for message in messages)
    assert any(message.startswith("sql_export exited with code 1:") for message in messages)
    assert _files(dag_id, body["id"]) == []


def test_wide_integers_stay_text_in_csv_and_xlsx(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "digits")
    sql = "SELECT 1000000000000000 AS big, 999999999999999 AS fit"
    dag_id = _publish(
        client,
        "digits",
        [
            _node(_csv_config("digits", sql), node_id="csv"),
            _node(
                {
                    "data_source": "digits",
                    "format": "xlsx",
                    "sheets": [{"name": "Digits", "sql": sql}],
                },
                node_id="xlsx",
            ),
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success"
    by_node = {row["node_id"]: row for row in body["attempts"]}
    csv_name = "export.csv"
    csv_rows = list(
        csv.reader(
            io.StringIO((_directory(dag_id, body["id"]) / csv_name).read_text(encoding="utf-8-sig")),
            dialect=csv.excel,
        )
    )
    assert csv_rows == [["big", "fit"], ["1000000000000000", "999999999999999"]]
    sheet = _sheet_xml(_directory(dag_id, body["id"]) / "export.xlsx")
    assert ">1000000000000000</t>" in sheet
    assert "<v>1000000000000000</v>" not in sheet
    assert "<v>999999999999999</v>" in sheet


def test_xlsx_sheet_names_and_empty_sheets(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "book")
    _seed(database, ["CREATE TABLE t(n INTEGER)", "INSERT INTO t(n) VALUES (4)", "INSERT INTO t(n) VALUES (5)"])
    dag_id = _publish(
        client,
        "xlsx-book",
        [
            _node(
                {
                    "data_source": "book",
                    "format": "xlsx",
                    "filename_prefix": "book-",
                    "encoding": "nope",
                    "sheets": [
                        {"name": "Orders", "sql": "SELECT n FROM t ORDER BY n"},
                        {"name": "Gone", "sql": "SELECT n FROM t WHERE false"},
                        {"name": "Kept", "sql": "SELECT 'x' AS label"},
                    ],
                },
                node_id="named",
            ),
            _node(
                {
                    "data_source": "book",
                    "format": "xlsx",
                    "sheets": [{"name": "", "sql": "SELECT 1 AS n"}],
                },
                node_id="blank",
            ),
            _node(
                {
                    "data_source": "book",
                    "format": "xlsx",
                    "sheets": [
                        {"name": "A", "sql": "SELECT 1 WHERE false"},
                        {"name": "B", "sql": "SELECT 1 WHERE false"},
                    ],
                },
                node_id="none",
            ),
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success"
    by_node = {row["node_id"]: row for row in body["attempts"]}
    named = by_node["named"]
    book_name = "book-.xlsx"
    names, workbook, sheets = _workbook(_directory(dag_id, body["id"]) / book_name)
    assert "xl/sharedStrings.xml" not in names
    assert 'name="Orders"' in workbook
    assert 'name="Kept"' in workbook
    assert "Gone" not in workbook
    assert len(sheets) == 2
    joined = "\n".join(sheets.values())
    assert ">4</v>" in joined
    assert ">5</v>" in joined
    values = _xcom(client, body["id"], named["id"])
    assert values["output_path"] == book_name
    assert values["format"] == "xlsx"
    assert values["row_count"] == 3
    assert values["sheets"] == '[{"name":"Orders","row_count":2},{"name":"Kept","row_count":1}]'
    blank = by_node["blank"]
    _names, blank_book, _sheets = _workbook(_directory(dag_id, body["id"]) / "export.xlsx")
    assert 'name="Sheet1"' in blank_book
    empty = _xcom(client, body["id"], by_node["none"]["id"])
    assert empty == {"row_count": 0, "format": "xlsx", "sheets": "[]"}
    assert "output_path" not in empty
    assert "byte_size" not in empty
    published = {path.name for path in _files(dag_id, body["id"])}
    assert published == {"book-.xlsx", "export.xlsx"}


def test_bad_sheet_names_fail_before_a_file(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "names")
    cases = [
        ([{"name": "", "sql": "SELECT 1"}, {"name": "B", "sql": "SELECT 1"}], "sheet name is required"),
        (
            [{"name": "Open", "sql": "SELECT 1"}, {"name": "open", "sql": "SELECT 1"}],
            "sheet name is duplicated",
        ),
        ([{"name": "Bad/Name", "sql": "SELECT 1"}], "sheet name is invalid"),
    ]
    for index, (sheets, reason) in enumerate(cases):
        dag_id = _publish(
            client,
            f"xlsx-bad-{index}",
            [_node({"data_source": "names", "format": "xlsx", "sheets": sheets})],
        )
        body = _run(client, dag_id)
        assert body["status"] == "failed"
        attempt = _attempt(body)
        _content, messages = _log(client, body["id"], attempt["id"])
        assert f"sql_export failed: {reason}" in messages
        assert not any("exited" in message for message in messages)
        assert _files(dag_id, body["id"]) == []


def test_placeholders_expand_and_a_data_source_name_stays_literal(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    source_name = "wh-{{ input.region }}"
    _source(client, database, source_name)
    _seed(database, ["CREATE TABLE t(n INTEGER)", "INSERT INTO t(n) VALUES (1)"])
    fields = [
        {"name": "region", "type": "string", "required": True},
        {"name": "prefix", "type": "string", "required": True},
        {"name": "sheet", "type": "string", "required": True},
    ]
    dag_id = _publish(
        client,
        "export-placeholders",
        [
            {
                "id": "start",
                "operator": "start",
                "display_name": "Start",
                "config": {},
                "inputs": fields,
            },
            _node(
                {
                    "data_source": source_name,
                    "format": "xlsx",
                    "filename_prefix": "{{ input.prefix }}",
                    "sheets": [
                        {
                            "name": "{{ input.sheet }}",
                            "sql": "SELECT {{ input.region }} AS region",
                        }
                    ],
                }
            ),
        ],
        [{"source": "start", "target": "export"}],
    )
    body = _run(
        client,
        dag_id,
        {"region": "eu", "prefix": "orders-", "sheet": "Open"},
    )
    assert body["status"] == "success"
    attempt = _attempt(body)
    name = "orders-.xlsx"
    assert _xcom(client, body["id"], attempt["id"])["output_path"] == name
    names, workbook, sheets = _workbook(_directory(dag_id, body["id"]) / name)
    assert names
    assert 'name="Open"' in workbook
    assert "input.sheet" not in workbook
    assert ">eu</t>" in "\n".join(sheets.values())


def test_dry_run_does_not_open_the_database(client, tmp_path, pg_target):
    database = pg_target
    _source(client, database, "dry")
    dag_id = _publish(client, "export-dry", [_node(_csv_config("dry", "SELECT 1"))])
    response = client.post(f"/dags/{dag_id}/dry-run", json={})
    assert response.status_code == 201, response.text
    run_id = response.json()["id"]
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success"
    attempt = _attempt(body)
    content, _messages = _log(client, run_id, attempt["id"])
    assert "dry-run: sql_export checked; not executed" in content
    assert database.table_names() == set()


def test_datetimes_are_iso_text_and_rows_are_streamed(client, tmp_path, monkeypatch):
    aware = datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone(timedelta(hours=8)))
    naive = datetime(2024, 5, 6, 7, 8, 9)
    seen = _install_cursor(
        monkeypatch,
        description=("when_aware", "when_naive", "big"),
        rows=[(aware, naive, 10**16)],
    )
    outcome = execute(
        _ctx(
            tmp_path,
            {
                "data_source": "fake",
                "format": "csv",
                "sql": "SELECT when_aware, when_naive, big",
            },
            attempt_id=41,
        )
    )
    assert outcome.status == "success"
    csv_path = _directory(4, 8) / "export.csv"
    rows = list(csv.reader(io.StringIO(csv_path.read_text(encoding="utf-8-sig")), dialect=csv.excel))
    assert rows == [
        ["when_aware", "when_naive", "big"],
        ["2026-01-02T03:04:05+08:00", "2024-05-06T07:08:09", "10000000000000000"],
    ]
    assert "2024-05-06T07:08:09Z" not in csv_path.read_text(encoding="utf-8-sig")
    assert seen["fetchall"] is False
    assert seen["commit"] is False

    seen_xlsx = _install_cursor(
        monkeypatch,
        description=("when_aware", "when_naive", "big"),
        rows=[(aware, naive, 10**16)],
    )
    outcome = execute(
        _ctx(
            tmp_path,
            {
                "data_source": "fake",
                "format": "xlsx",
                "sheets": [
                    {"name": "When", "sql": "SELECT when_aware, when_naive, big"},
                ],
            },
            attempt_id=42,
        )
    )
    assert outcome.status == "success"
    sheet = _sheet_xml(_directory(4, 8) / "export.xlsx")
    assert "2026-01-02T03:04:05+08:00" in sheet
    assert "2024-05-06T07:08:09" in sheet
    assert "2024-05-06T07:08:09Z" not in sheet
    assert "2024-05-06T07:08:09+" not in sheet
    wide = "10000000000000000"
    assert f">{wide}</t>" in sheet
    assert f"<v>{wide}</v>" not in sheet
    assert seen_xlsx["fetchall"] is False
    assert seen_xlsx["commit"] is False


def test_rows_are_not_retained_or_loaded_at_once(client, tmp_path, monkeypatch):
    total = 3000

    class Row(tuple):
        alive = 0

        def __new__(cls, values: tuple[int, ...]):
            row = super().__new__(cls, values)
            cls.alive += 1
            return row

        def __del__(self) -> None:
            type(self).alive -= 1

    class Cursor:
        def __init__(self) -> None:
            self.description = (("n",),)
            self.left = total
            self.produced = 0
            self.held = 0

        def execute(self, _sql: str) -> None:
            return None

        def fetchmany(self, size: int) -> list[Row]:
            self.held = max(self.held, Row.alive)
            count = min(size, self.left)
            self.left -= count
            start = self.produced
            self.produced += count
            rows = [Row((start + offset,)) for offset in range(count)]
            self.held = max(self.held, Row.alive)
            return rows

        def fetchall(self) -> list[Row]:
            raise RuntimeError("fetchall")

        def close(self) -> None:
            return None

    cursor = Cursor()

    class Connection:
        def cursor(self) -> Cursor:
            return cursor

        def commit(self) -> None:
            raise RuntimeError("commit")

        def rollback(self) -> None:
            return None

        def close(self) -> None:
            return None

    monkeypatch.setattr(
        "app.services.credentials.open_sql_connection",
        lambda _session, _ref: Connection(),
    )
    outcome = execute(_ctx(tmp_path, _csv_config("fake", "SELECT n"), attempt_id=43))
    assert outcome.status == "success", outcome.message
    gc.collect()
    assert cursor.held < 1000
    assert Row.alive == 0
    path = _directory(4, 8) / "export.csv"
    assert sum(1 for _line in path.open(encoding="utf-8-sig")) == total + 1


def test_export_source_does_not_read_passwords():
    source = inspect.getsource(sql_export_module)
    assert "password_ciphertext" not in source
    assert "decrypt_secret" not in source
    assert "password_ref" not in source


def _install_cursor(monkeypatch, *, description: tuple[str, ...], rows: list[tuple]) -> dict:
    state = {"fetchall": False, "commit": False}

    class Cursor:
        def __init__(self) -> None:
            self.description = tuple((name,) for name in description)
            self._rows = rows
            self._served = False

        def execute(self, _sql: str) -> None:
            return None

        def fetchmany(self, _size: int) -> list[tuple]:
            if self._served:
                return []
            self._served = True
            return self._rows

        def fetchall(self) -> list[tuple]:
            state["fetchall"] = True
            raise RuntimeError("fetchall")

        def close(self) -> None:
            return None

    class Connection:
        def cursor(self) -> Cursor:
            return Cursor()

        def commit(self) -> None:
            state["commit"] = True
            raise RuntimeError("commit")

        def rollback(self) -> None:
            return None

        def close(self) -> None:
            return None

    monkeypatch.setattr(
        "app.services.credentials.open_sql_connection",
        lambda _session, _ref: Connection(),
    )
    return state


def _workbook(path: Path) -> tuple[list[str], str, dict[str, str]]:
    with zipfile.ZipFile(path) as archive:
        names = archive.namelist()
        workbook = archive.read("xl/workbook.xml").decode("utf-8")
        sheets = {
            name: archive.read(name).decode("utf-8")
            for name in names
            if name.startswith("xl/worksheets/")
        }
    return names, workbook, sheets


def _sheet_xml(path: Path) -> str:
    _names, _book, sheets = _workbook(path)
    return "\n".join(sheets.values())


def test_single_result_statement_uses_the_shared_scanner():
    assert single_result_statement("SELECT 'a;b'") == "SELECT 'a;b'"
    assert single_result_statement("SELECT 1;") == "SELECT 1"
    assert single_result_statement("SELECT /* ; */ 1") == "SELECT /* ; */ 1"
    assert single_result_statement("SELECT $$a;b$$") == "SELECT $$a;b$$"
    assert single_result_statement("SELECT $tag$a;b$tag$") == "SELECT $tag$a;b$tag$"
    for bad in ("SELECT 1; SELECT 2", "", "   ", "-- ;", "SELECT 'x"):
        with pytest.raises(ExportRejected):
            single_result_statement(bad)
    with pytest.raises(ExportRejected):
        single_result_statement("INSERT INTO t VALUES (1)")
    with pytest.raises(ExportRejected):
        single_result_statement("(INSERT INTO t VALUES (1))")
    assert single_result_statement("(SELECT 1)") == "(SELECT 1)"
    assert single_result_statement("WITH x AS (SELECT 1) SELECT * FROM x")
    assert single_result_statement("EXPLAIN ANALYZE SELECT 1")
    assert single_result_statement("EXPLAIN (ANALYZE, BUFFERS) SELECT 1")
    assert single_result_statement("EXPLAIN (ANALYZE) (SELECT 1)")
    assert single_result_statement("EXPLAIN ANALYZE (SELECT 1)")
    assert single_result_statement("'INSERT'") == "'INSERT'"
    assert single_result_statement("SELECT 'INSERT'") == "SELECT 'INSERT'"
    assert single_result_statement("WITH x AS (SELECT E'a\\'b' AS v) SELECT * FROM x")
    assert single_result_statement("WITH x AS (SELECT 1 AS a$b$c) SELECT * FROM x")
    assert single_result_statement("SELECT 'into'")
    assert single_result_statement('SELECT 1 AS "into"')
    assert single_result_statement("SELECT /* into */ 1")
    assert single_result_statement("SELECT $$into$$")
    assert single_result_statement("SELECT 1 AS into")
    assert single_result_statement("SELECT t.into FROM (SELECT 1 AS into) t")
    assert single_result_statement(
        'SELECT t.into FROM (SELECT 1 AS "into") t ORDER BY t.into'
    )
    assert single_result_statement(
        'SELECT v.into FROM (VALUES (1)) AS v("into")'
    )
    assert single_result_statement('SELECT "t".into FROM (SELECT 1 AS into) "t"')
    assert single_result_statement("SELECT t1.into FROM (SELECT 1 AS into) t1")
    assert single_result_statement(
        'SELECT v1.into FROM (VALUES (1)) AS v1("into")'
    )
    assert single_result_statement("SELECT t_1.into FROM (SELECT 1 AS into) t_1")
    assert single_result_statement(
        "SELECT abc123.into FROM (SELECT 1 AS into) abc123"
    )
    assert single_result_statement("SELECT t1 . into FROM (SELECT 1 AS into) t1")
    assert single_result_statement("SELECT _t.into FROM (SELECT 1 AS into) _t")
    assert single_result_statement(
        "SELECT a$b.into FROM (SELECT 1 AS into) a$b"
    )
    assert single_result_statement(
        "SELECT 表格.into FROM (SELECT 1 AS into) 表格"
    )
    assert single_result_statement("SELECT 1.5 AS into")
    assert single_result_statement("SELECT .5 AS into")
    for bad in (
        "WITH x AS (SELECT 1) INSERT INTO t VALUES (1)",
        "WITH x AS (SELECT 1) UPDATE t SET n = 1",
        "WITH x AS (SELECT 1), y AS (SELECT 2) DELETE FROM t",
        "EXPLAIN ANALYZE INSERT INTO t VALUES (1)",
        "EXPLAIN (ANALYZE, BUFFERS) INSERT INTO t VALUES (1)",
        "EXPLAIN (ANALYZE) WITH x AS (SELECT 1) DELETE FROM t",
        "WITH x AS (INSERT INTO t VALUES (1) RETURNING v) SELECT * FROM x",
        "WITH x AS (DELETE FROM t RETURNING v) SELECT * FROM x",
        "EXPLAIN ANALYZE WITH x AS (INSERT INTO t VALUES (1) RETURNING v) SELECT * FROM x",
        "WITH x AS (SELECT E'a\\'b' AS v) INSERT INTO t VALUES (2)",
        "WITH x AS (SELECT 1 AS a$b$c) INSERT INTO t VALUES (3)",
        "EXPLAIN (ANALYZE) (WITH x AS (INSERT INTO t VALUES (1) RETURNING v) SELECT * FROM x)",
        "EXPLAIN ANALYZE (WITH x AS (DELETE FROM t RETURNING v) SELECT * FROM x)",
        "EXPLAIN (ANALYZE, BUFFERS) (WITH x AS (UPDATE t SET n=1 RETURNING n) SELECT * FROM x)",
        "SELECT 1 INTO t",
        "WITH x AS (SELECT 1) SELECT * INTO t FROM x",
        "EXPLAIN ANALYZE SELECT 1 INTO t",
        "EXPLAIN (ANALYZE) (SELECT 1 INTO t)",
        "(SELECT 1 INTO t)",
        'SELECT 1 INTO "t"',
        'SELECT 1 AS "x" INTO t',
        "SELECT 1 AS into, 2 AS y INTO t",
        "SELECT 1 INTO between",
        "SELECT 1 INTO filter",
        "SELECT 1 INTO nulls",
        "SELECT 1 INTO over",
        "SELECT 1 INTO set",
        "SELECT 1 INTO values",
        "SELECT 1. INTO t",
        "SELECT 1. INTO between",
        'SELECT 1. INTO "t"',
        "SELECT 1.INTO t",
        "SELECT 1 . INTO t",
        "SELECT .5 INTO t",
        "SELECT t1.into INTO t",
        "SELECT abc123.into INTO t",
    ):
        with pytest.raises(ExportRejected):
            single_result_statement(bad)


def test_csv_export_accepts_semicolons_inside_one_statement(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "semicolon")
    dag_id = _publish(
        client,
        "csv-semicolon",
        [_node(_csv_config("semicolon", "SELECT 'a;b' AS v, 2 AS n /* ; */"))],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success", body
    attempt = _attempt(body)
    name = "export.csv"
    raw = (_directory(dag_id, body["id"]) / name).read_bytes()
    rows = list(csv.reader(io.StringIO(raw.decode("utf-8-sig")), dialect=csv.excel))
    assert rows == [["v", "n"], ["a;b", "2"]]

    trailing = _publish(
        client,
        "csv-trailing-semicolon",
        [_node(_csv_config("semicolon", "SELECT 7 AS v;"))],
    )
    trailing_body = _run(client, trailing)
    assert trailing_body["status"] == "success", trailing_body


def test_csv_export_rejects_two_statements(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "multi")
    dag_id = _publish(
        client,
        "csv-multi",
        [_node(_csv_config("multi", "SELECT 1; SELECT 2"))],
    )
    body = _run(client, dag_id)
    assert body["status"] == "failed"
    attempt = _attempt(body)
    _content, messages = _log(client, body["id"], attempt["id"])
    assert "sql_export failed: sql must be one statement" in messages
    assert _files(dag_id, body["id"]) == []


def test_csv_export_accepts_with_select_and_rejects_with_insert(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "cte")
    with database.connect() as connection:
        connection.execute("CREATE TABLE kept(v INTEGER)")
    accepted = _publish(
        client,
        "csv-with-select",
        [_node(_csv_config("cte", "WITH x AS (SELECT 'a;b' AS v) SELECT v FROM x"))],
    )
    body = _run(client, accepted)
    assert body["status"] == "success", body
    attempt = _attempt(body)
    name = "export.csv"
    raw = (_directory(accepted, body["id"]) / name).read_bytes()
    assert list(csv.reader(io.StringIO(raw.decode("utf-8-sig")), dialect=csv.excel)) == [
        ["v"],
        ["a;b"],
    ]

    rejected = _publish(
        client,
        "csv-with-insert",
        [_node(_csv_config("cte", "WITH x AS (SELECT 1) INSERT INTO kept(v) VALUES (1)"))],
    )
    rejected_body = _run(client, rejected)
    assert rejected_body["status"] == "failed"
    rejected_attempt = _attempt(rejected_body)
    _content, messages = _log(client, rejected_body["id"], rejected_attempt["id"])
    assert "sql_export failed: INSERT is not a result set" in messages
    assert _files(rejected, rejected_body["id"]) == []
    nested = _publish(
        client,
        "csv-with-insert-cte",
        [
            _node(
                _csv_config(
                    "cte",
                    "WITH x AS (INSERT INTO kept(v) VALUES (1) RETURNING v) SELECT * FROM x",
                )
            )
        ],
    )
    for index, sql in enumerate(
        (
            "WITH x AS (SELECT E'a\\'b' AS v) INSERT INTO kept(v) VALUES (2)",
            "WITH x AS (SELECT 1 AS a$b$c) INSERT INTO kept(v) VALUES (3)",
        )
    ):
        guarded = _publish(
            client,
            f"csv-with-guard-{index}",
            [_node(_csv_config("cte", sql))],
        )
        guarded_body = _run(client, guarded)
        assert guarded_body["status"] == "failed"
        guarded_attempt = _attempt(guarded_body)
        _content, guarded_messages = _log(client, guarded_body["id"], guarded_attempt["id"])
        assert "sql_export failed: INSERT is not a result set" in guarded_messages
        assert _files(guarded, guarded_body["id"]) == []

    nested_body = _run(client, nested)
    assert nested_body["status"] == "failed"
    nested_attempt = _attempt(nested_body)
    _content, nested_messages = _log(client, nested_body["id"], nested_attempt["id"])
    assert "sql_export failed: INSERT is not a result set" in nested_messages
    assert _files(nested, nested_body["id"]) == []
    with database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM kept").fetchone() == (0,)


def test_csv_export_explain_guard(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "explain")
    with database.connect() as connection:
        connection.execute("CREATE TABLE t(v INTEGER)")
        connection.execute("INSERT INTO t(v) VALUES (1)")

    accepted = _publish(
        client,
        "csv-explain-select",
        [_node(_csv_config("explain", "EXPLAIN SELECT v FROM t"))],
    )
    body = _run(client, accepted)
    assert body["status"] == "success", body

    rejected = _publish(
        client,
        "csv-explain-insert",
        [_node(_csv_config("explain", "EXPLAIN INSERT INTO t(v) VALUES (2)"))],
    )
    rejected_body = _run(client, rejected)
    assert rejected_body["status"] == "failed"
    rejected_attempt = _attempt(rejected_body)
    _content, messages = _log(client, rejected_body["id"], rejected_attempt["id"])
    assert "sql_export failed: INSERT is not a result set" in messages
    assert _files(rejected, rejected_body["id"]) == []
    with database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM t").fetchone() == (1,)


def test_csv_export_rejects_select_into(client, tmp_path, monkeypatch, pg_target):
    _keep(monkeypatch)
    database = pg_target
    _source(client, database, "into")
    with database.connect() as connection:
        connection.execute("CREATE TABLE t(v INTEGER)")
        connection.execute("INSERT INTO t(v) VALUES (1)")

    for index, sql in enumerate(
        (
            "SELECT 1 INTO t",
            "WITH x AS (SELECT 1) SELECT * INTO t FROM x",
            "EXPLAIN ANALYZE SELECT 1 INTO t",
        )
    ):
        dag_id = _publish(
            client,
            f"csv-into-{index}",
            [_node(_csv_config("into", sql))],
        )
        body = _run(client, dag_id)
        assert body["status"] == "failed", body
        attempt = _attempt(body)
        _content, messages = _log(client, body["id"], attempt["id"])
        assert "sql_export failed: SELECT INTO is not allowed in an export" in messages
        assert _files(dag_id, body["id"]) == []

    assert single_result_statement("SELECT 'into'")
    assert single_result_statement('SELECT 1 AS "into"')


def _postgres_connection():
    base = os.environ.get("TEST_POSTGRES_URL", "").strip()
    if not base:
        pytest.skip("TEST_POSTGRES_URL is not set")
    url = make_url(base)
    return psycopg.connect(
        host=url.host,
        port=url.port or 5432,
        dbname=url.database,
        user=url.username,
        password=url.password,
    )


def test_explain_parenthesized_cte_write_has_no_postgres_side_effect():
    connection = _postgres_connection()
    try:
        with connection.cursor() as cursor:
            cursor.execute("CREATE TEMP TABLE qa_explain_bypass(v integer)")
        connection.commit()

        malicious = (
            "EXPLAIN (ANALYZE) (WITH x AS (INSERT INTO qa_explain_bypass(v) VALUES (1) RETURNING v) SELECT * FROM x)",
            "EXPLAIN ANALYZE (WITH x AS (DELETE FROM qa_explain_bypass RETURNING v) SELECT * FROM x)",
            "EXPLAIN (ANALYZE, BUFFERS) (WITH x AS (UPDATE qa_explain_bypass SET v = 1 RETURNING v) SELECT * FROM x)",
        )
        for sql in malicious:
            try:
                statement = single_result_statement(sql)
            except ExportRejected:
                continue
            connection.execute(statement)
            connection.commit()
            pytest.fail(f"guard accepted and executed {sql}")

        with connection.cursor() as cursor:
            cursor.execute("SELECT count(*) FROM qa_explain_bypass")
            assert cursor.fetchone()[0] == 0

        assert single_result_statement("EXPLAIN (ANALYZE) (SELECT 1)")
    finally:
        connection.close()


def test_select_into_write_has_no_postgres_side_effect():
    connection = _postgres_connection()
    try:
        with connection.cursor() as cursor:
            cursor.execute("DROP TABLE IF EXISTS qa_into_probe")
        connection.commit()

        malicious = (
            "SELECT 1 INTO qa_into_probe",
            "WITH x AS (SELECT 1) SELECT * INTO qa_into_probe FROM x",
            "EXPLAIN ANALYZE SELECT 1 INTO qa_into_probe",
            'SELECT 1 INTO "qa_into_probe"',
            'SELECT 1 AS "x" INTO qa_into_probe',
            "SELECT 1 INTO between",
            "SELECT 1 INTO filter",
            "SELECT 1 INTO nulls",
            "SELECT 1 INTO over",
            "SELECT 1 INTO set",
            "SELECT 1 INTO values",
            "SELECT 1. INTO qa_into_probe",
            "SELECT 1. INTO between",
            'SELECT 1. INTO "values"',
            "SELECT 1.INTO qa_into_probe",
            "SELECT t1.into INTO qa_into_probe",
        )
        for sql in malicious:
            with pytest.raises(ExportRejected):
                single_result_statement(sql)

        with connection.cursor() as cursor:
            cursor.execute("SELECT to_regclass('qa_into_probe')")
            assert cursor.fetchone()[0] is None

        # The vectors are real: raw execution creates the table. Roll each one
        # back so the probe leaves no trace, proving only the guard rejected it.
        for vector in (
            "SELECT 1 INTO qa_into_probe",
            "SELECT 1. INTO qa_into_probe",
        ):
            connection.execute(vector)
            with connection.cursor() as cursor:
                cursor.execute("SELECT to_regclass('qa_into_probe')")
                assert cursor.fetchone()[0] is not None
            connection.rollback()
            with connection.cursor() as cursor:
                cursor.execute("SELECT to_regclass('qa_into_probe')")
                assert cursor.fetchone()[0] is None

        assert single_result_statement("SELECT 'into'")
        assert single_result_statement('SELECT 1 AS "into"')
        with connection.cursor() as cursor:
            cursor.execute(single_result_statement("SELECT 1 AS into"))
            assert cursor.fetchone() == (1,)
            cursor.execute(
                single_result_statement("SELECT t.into FROM (SELECT 1 AS into) t")
            )
            assert cursor.fetchone() == (1,)
            for qualified in (
                "SELECT t1.into FROM (SELECT 1 AS into) t1",
                "SELECT _t.into FROM (SELECT 1 AS into) _t",
                "SELECT a$b.into FROM (SELECT 1 AS into) a$b",
            ):
                cursor.execute(single_result_statement(qualified))
                assert cursor.fetchone() == (1,)
        connection.rollback()
    finally:
        connection.rollback()
        with connection.cursor() as cursor:
            cursor.execute("DROP TABLE IF EXISTS qa_into_probe")
        connection.commit()
        connection.close()


def test_readonly_guard_rejects_do_blocks_and_sequence_mutators():
    for bad in (
        "DO $$ BEGIN PERFORM 1; END $$",
        "DO $body$ BEGIN PERFORM 1; END $body$",
        "DO LANGUAGE plpgsql $$ BEGIN NULL; END $$",
        "(DO $$ BEGIN NULL; END $$)",
        "EXPLAIN ANALYZE DO $$ BEGIN NULL; END $$",
        "SELECT nextval('seq')",
        "SELECT setval('seq', 1)",
        "SELECT pg_catalog.nextval('seq')",
        "SELECT public.setval ('seq', 1)",
        "WITH x AS (SELECT nextval('seq')) SELECT * FROM x",
        "EXPLAIN (ANALYZE) (SELECT setval('seq', 1))",
        'SELECT "nextval"(\'seq\')',
        "SELECT nextval /* comment */ ('seq')",
    ):
        with pytest.raises(ExportRejected):
            single_result_statement(bad)

    for good in (
        "SELECT 'nextval('",
        "SELECT 'setval('",
        "SELECT 'DO $$ BEGIN NULL; END $$'",
        "SELECT /* nextval( */ 1",
        "SELECT $$nextval($$",
        "SELECT nextval FROM t",
        "SELECT my_nextval(1)",
        "WITH x AS (SELECT 1 AS nextval) SELECT nextval FROM x",
    ):
        assert single_result_statement(good) == good


def test_cr_comment_sequence_mutators_leave_postgres_sequences_untouched():
    connection = _postgres_connection()
    try:
        with connection.cursor() as cursor:
            cursor.execute("DROP SEQUENCE IF EXISTS qa_cr_seq")
            cursor.execute("CREATE SEQUENCE qa_cr_seq")
        connection.commit()

        malicious = (
            "SELECT nextval -- note\r('qa_cr_seq')",
            "SELECT setval -- note\r('qa_cr_seq', 77)",
            (
                'SELECT U&"\\006e\\0065\\0078\\0074\\0076\\0061\\006c" -- note\r'
                "('qa_cr_seq')"
            ),
            "SELECT U&\"s!0065tval\" UESCAPE '!' -- note\r('qa_cr_seq', 77)",
            "SELECT U&\"nex!0074val\" UESCAPE -- note\r '!'('qa_cr_seq')",
        )
        for sql in malicious:
            with pytest.raises(ExportRejected):
                single_result_statement(sql)

        with connection.cursor() as cursor:
            cursor.execute("SELECT last_value, is_called FROM qa_cr_seq")
            assert cursor.fetchone() == (1, False)

        # PostgreSQL 16 ends the comment at CR: raw execution advances the
        # sequence, proving these payloads are real mutators.
        with connection.cursor() as cursor:
            cursor.execute(malicious[0])
            assert cursor.fetchone() == (1,)
        connection.rollback()
        with connection.cursor() as cursor:
            cursor.execute("SELECT last_value, is_called FROM qa_cr_seq")
            assert cursor.fetchone() == (1, True)
    finally:
        connection.rollback()
        with connection.cursor() as cursor:
            cursor.execute("DROP SEQUENCE IF EXISTS qa_cr_seq")
        connection.commit()
        connection.close()


def test_unicode_escape_sequence_mutators_leave_postgres_sequences_untouched():
    connection = _postgres_connection()
    try:
        with connection.cursor() as cursor:
            cursor.execute("DROP SEQUENCE IF EXISTS qa_unicode_seq")
            cursor.execute("CREATE SEQUENCE qa_unicode_seq")
        connection.commit()

        malicious = (
            r'''SELECT U&"\006e\0065\0078\0074\0076\0061\006c"('qa_unicode_seq')''',
            r'''SELECT U&"\+00006e\+000065\+000078\+000074\+000076\+000061\+00006c"('qa_unicode_seq')''',
            r'''SELECT U&"nex!0074val" UESCAPE '!'('qa_unicode_seq')''',
            r'''SELECT U&"\0073\0065\0074\0076\0061\006c"('qa_unicode_seq', 77)''',
            r'''SELECT U&"s!0065tval" UESCAPE '!'('qa_unicode_seq', 77)''',
        )
        for sql in malicious:
            with pytest.raises(ExportRejected):
                single_result_statement(sql)

        with connection.cursor() as cursor:
            cursor.execute("SELECT last_value, is_called FROM qa_unicode_seq")
            assert cursor.fetchone() == (1, False)

        # The payloads are real PostgreSQL calls: raw execution advances the
        # sequence, and the change survives a rollback.
        with connection.cursor() as cursor:
            cursor.execute(malicious[0])
            assert cursor.fetchone() == (1,)
        connection.rollback()
        with connection.cursor() as cursor:
            cursor.execute("SELECT last_value, is_called FROM qa_unicode_seq")
            assert cursor.fetchone() == (1, True)
    finally:
        connection.rollback()
        with connection.cursor() as cursor:
            cursor.execute("DROP SEQUENCE IF EXISTS qa_unicode_seq")
        connection.commit()
        connection.close()
