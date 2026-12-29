from __future__ import annotations

import base64
import csv
import json
import uuid
import zipfile
from dataclasses import replace
from pathlib import Path

import pymysql
import pytest

from app.config import get_settings
from app.services import credentials
from app.services.logs import log_message
from app.services.run_files import run_directory
from app.services.operators.file_import import (
    FileImportRejected,
    _cell_column,
    _open_source,
    _format_of,
    parse_import,
)
from app.services.sql_driver import (
    insert_placeholders,
    quote_sql_identifier,
    sql_dialect,
)
from app.worker import poll_once
from tests.rbac_helpers import (
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    login,
)
from tests.test_live_sql_smoke import _mysql_target, _require

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


class _Watch:
    cancelled = False

    def bind_sql(self, connection: object) -> None:
        return None


class _FakePg:
    pass


class _FakeMy:
    dialect = "mysql"


class _FakeOracle:
    dialect = "oracle"


def _suffix() -> str:
    return uuid.uuid4().hex[:10]


def _source(client, database, name: str = "warehouse", **extra) -> dict:
    payload = {
        "name": name,
        "jdbc_url": database.jdbc_url,
        "driver": "postgresql",
        "username": database.username,
        "password": database.password,
        **extra,
    }
    created = client.post("/data-sources", json=payload)
    assert created.status_code == 201, created.text
    return created.json()


def _node(
    node_id: str,
    operator: str,
    config: dict,
    *,
    pass_output: bool = False,
    inputs: list[dict] | None = None,
) -> dict:
    node = {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": config,
        "pass_output_to_downstream": pass_output,
    }
    if inputs is not None:
        node["inputs"] = inputs
    return node


def _start(inputs: list[dict] | None = None) -> dict:
    return _node("start", "start", {}, inputs=inputs or [])


def _publish(
    client,
    name: str,
    nodes: list[dict],
    edges: list[dict] | None = None,
    *,
    concurrency: int = 4,
    folder_id: int | None = None,
) -> int:
    body: dict = {"name": name, "concurrency": concurrency}
    if folder_id is not None:
        body["folder_id"] = folder_id
    created = client.post("/dags", json=body)
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": {"nodes": nodes, "edges": edges or []}},
    )
    assert version.status_code == 201, version.text
    return dag_id


def _run(client, dag_id: int, inputs: dict | None = None) -> dict:
    queued = client.post(
        f"/dags/{dag_id}/trigger", json={} if inputs is None else {"inputs": inputs}
    )
    assert queued.status_code == 201, queued.text
    run_id = int(queued.json()["id"])
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}")
    assert body.status_code == 200, body.text
    return body.json()


def _attempt(body: dict, node_id: str) -> dict:
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _messages(client, run_id: int, attempt_id: int) -> list[str]:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    return [log_message(line) for line in response.json()["content"].splitlines()]


def _xcom(client, run_id: int, attempt_id: int) -> dict:
    response = client.get(f"/runs/{run_id}/xcom")
    assert response.status_code == 200, response.text
    match = next(row for row in response.json()["attempts"] if row["attempt_id"] == attempt_id)
    assert match["xcom"]["status"] == "ok", match["xcom"]
    return match["xcom"]["values"]


def _upload(name: str, data: bytes) -> dict[str, str]:
    return {"name": name, "content_base64": base64.b64encode(data).decode("ascii")}


def _write_file_node(filename: str, data: bytes) -> dict:
    encoded = base64.b64encode(data).decode("ascii")
    return _node(
        "produce",
        "bash",
        {
            "command": (
                f"printf '%s' '{encoded}' | base64 -d "
                f'> "$TASKOPS_RUN_DIR/{filename}"'
            )
        },
        pass_output=True,
    )


def _import_config(source: str, target: str, **extra) -> dict:
    return {
        "data_source": source,
        "source_path": "orders.csv",
        "target_table": target,
        "file_format": "auto",
        "write_mode": "append",
        **extra,
    }


def _rows(database, table: str, order: str = "id") -> list[tuple]:
    with database.connect() as connection:
        return connection.execute(f"SELECT * FROM {table} ORDER BY {order}").fetchall()


def _write_xlsx(
    path: Path,
    rows: list[list[object]],
    *,
    sheet_name: str = "Sheet1",
    shared: bool = False,
) -> None:
    """Write a minimal but realistic XLSX, including sharedStrings when asked."""
    cols = "ABCDEFGHIJ"
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        strings: list[str] = []
        index: dict[str, int] = {}

        def cell_xml(row_number: int, col_number: int, value: object) -> str:
            ref = f"{cols[col_number]}{row_number}"
            if value is None:
                return ""
            if isinstance(value, bool):
                return f'<c r="{ref}" t="b"><v>{1 if value else 0}</v></c>'
            if isinstance(value, (int, float)):
                return f'<c r="{ref}"><v>{value}</v></c>'
            text = str(value)
            if shared:
                if text not in index:
                    index[text] = len(strings)
                    strings.append(text)
                return f'<c r="{ref}" t="s"><v>{index[text]}</v></c>'
            escaped = (
                text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            )
            return f'<c r="{ref}" t="inlineStr"><is><t xml:space="preserve">{escaped}</t></is></c>'

        row_xml = "".join(
            f'<row r="{number}">'
            + "".join(cell_xml(number, col, value) for col, value in enumerate(row))
            + "</row>"
            for number, row in enumerate(rows, start=1)
        )
        archive.writestr(
            "xl/worksheets/sheet1.xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            f"<sheetData>{row_xml}</sheetData></worksheet>",
        )
        if shared:
            items = "".join(
                "<si><t>"
                + text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                + "</t></si>"
                for text in strings
            )
            archive.writestr(
                "xl/sharedStrings.xml",
                '<?xml version="1.0" encoding="UTF-8"?>'
                '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                f"{items}</sst>",
            )
        archive.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/xl/workbook.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            '<Override PartName="/xl/worksheets/sheet1.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            + (
                '<Override PartName="/xl/sharedStrings.xml" '
                'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>'
                if shared
                else ""
            )
            + "</Types>",
        )
        archive.writestr(
            "xl/_rels/workbook.xml.rels",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" '
            'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
            'Target="worksheets/sheet1.xml"/>'
            "</Relationships>",
        )
        archive.writestr(
            "xl/workbook.xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            f'<sheets><sheet name="{sheet_name}" sheetId="1" r:id="rId1"/></sheets></workbook>',
        )


def test_catalog_exposes_file_import_under_database(client):
    response = client.get("/operators/catalog")
    assert response.status_code == 200, response.text
    entry = next(row for row in response.json()["operators"] if row["id"] == "file_import")
    assert entry["builtin"] is True
    assert entry["label"] == "File Import"
    assert entry["category"] == "Database"
    assert entry["kind"] == "standard"
    params = {param["name"]: param for param in entry["params"]}
    assert list(params) == [
        "data_source",
        "source_path",
        "file_format",
        "sheet_name",
        "delimiter",
        "encoding",
        "target_table",
        "write_mode",
        "column_mapping",
        "batch_size",
        "max_rows",
    ]
    assert params["data_source"]["type"] == "connection"
    assert params["data_source"]["connection_kind"] == "data_source"
    assert params["data_source"]["required"] is True
    assert params["source_path"]["required"] is True
    assert params["source_path"]["templateable"] is True
    assert params["file_format"]["options"] == ["auto", "csv", "xlsx"]
    assert params["file_format"]["default"] == "auto"
    assert params["delimiter"]["default"] == ","
    assert params["encoding"]["default"] == "utf-8"
    assert params["target_table"]["required"] is True
    assert params["target_table"]["templateable"] is False
    assert params["write_mode"]["options"] == ["append", "truncate_insert"]
    assert params["write_mode"]["default"] == "append"
    assert params["column_mapping"]["required"] is False
    assert params["batch_size"]["default"] == 1000
    assert params["max_rows"]["default"] == 100000


def test_sql_driver_identifier_quoting_and_placeholders():
    assert sql_dialect(_FakePg()) == "postgresql"
    assert sql_dialect(_FakeMy()) == "mysql"
    assert sql_dialect(_FakeOracle()) == "oracle"
    assert quote_sql_identifier(_FakePg(), "public.orders", qualified=True) == '"public"."orders"'
    assert quote_sql_identifier(_FakeMy(), "orders", qualified=False) == "`orders`"
    assert quote_sql_identifier(_FakeOracle(), "orders") == '"orders"'
    assert insert_placeholders(_FakePg(), 3) == "%s, %s, %s"
    assert insert_placeholders(_FakeMy(), 2) == "%s, %s"
    assert insert_placeholders(_FakeOracle(), 3) == ":1, :2, :3"
    with pytest.raises(ValueError):
        insert_placeholders(_FakePg(), 0)


@pytest.mark.parametrize(
    "target",
    [
        "",
        "orders; DROP TABLE users",
        "public.orders;--",
        "public.orders.extra",
        "1orders",
        "orders-archive",
        '"orders"',
        "public.orders\n",
        "public.orders WHERE 1=1",
        "or--ders",
    ],
)
def test_target_table_identifiers_are_strictly_validated(target):
    with pytest.raises(FileImportRejected, match="target_table"):
        parse_import(
            {
                "data_source": "warehouse",
                "source_path": "orders.csv",
                "target_table": target,
            }
        )


def test_parse_import_clamps_and_rejects_bad_options():
    base = {
        "data_source": "warehouse",
        "source_path": "orders.csv",
        "target_table": "public.orders",
    }
    low = parse_import({**base, "batch_size": 0, "max_rows": 0})
    assert low.batch_size == 1
    assert low.max_rows == 0
    high = parse_import({**base, "batch_size": 99_999})
    assert high.batch_size == 10_000
    assert parse_import(base).delimiter == ","
    assert parse_import(base).encoding == "utf-8"
    assert parse_import(base).file_format == "auto"
    assert parse_import(base).write_mode == "append"
    assert parse_import({**base, "delimiter": "\t"}).delimiter == "\t"
    assert parse_import({**base, "source_path": "{{ input.feed }}"}).source_path == "{{ input.feed }}"

    bad = [
        {"file_format": "parquet"},
        {"write_mode": "replace"},
        {"delimiter": "||"},
        {"delimiter": "\n"},
        {"delimiter": ""},
        {"encoding": "not-a-codec"},
        {"encoding": ""},
        {"sheet_name": 12},
        {"batch_size": "100"},
        {"batch_size": True},
        {"max_rows": -1},
        {"max_rows": 1.5},
        {"column_mapping": "[]"},
        {"column_mapping": '{"id": "bad-column"}'},
        {"column_mapping": '{"id": "id); DROP TABLE x; --"}'},
        {"column_mapping": '{"id": 4}'},
        {"column_mapping": '{"id": "same", "name": "SAME"}'},
        {"column_mapping": '{"id": "a", "id": "b"}'},
        {"column_mapping": "{not-json"},
        {"source_path": ""},
        {"data_source": ""},
    ]
    for patch in bad:
        with pytest.raises(FileImportRejected):
            parse_import({**base, **patch})


def test_csv_round_trip_from_sql_export_xcom_and_utf8_bom(client, pg_target):
    suffix = _suffix()
    source_table = f"fi_src_{suffix}"
    target_table = f"fi_dst_{suffix}"
    pg_target.execute(
        f"CREATE TABLE {source_table}(id INTEGER, name TEXT)"
    )
    pg_target.execute(
        f"INSERT INTO {source_table}(id, name) VALUES "
        "(1, 'Ada'), (2, 'a,b'), (3, NULL)"
    )
    pg_target.execute(
        f"CREATE TABLE {target_table}(id INTEGER, name TEXT)"
    )
    _source(client, pg_target)
    dag_id = _publish(
        client,
        f"fi-csv-round-trip-{suffix}",
        [
            _node(
                "export",
                "sql_export",
                {
                    "data_source": "warehouse",
                    "format": "csv",
                    "sql": f"SELECT id, name FROM {source_table} ORDER BY id",
                },
                pass_output=True,
            ),
            _node(
                "import",
                "file_import",
                {
                    "data_source": "warehouse",
                    "source_path": "{{ xcom.export.output_path }}",
                    "target_table": f"public.{target_table}",
                    "batch_size": 2,
                },
                pass_output=True,
            ),
        ],
        [{"source": "export", "target": "import"}],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success", body
    assert _rows(pg_target, target_table) == [(1, "Ada"), (2, "a,b"), (3, None)]
    export = _attempt(body, "export")
    imported = _attempt(body, "import")
    values = _xcom(client, body["id"], imported["id"])
    assert values == {
        "rows_imported": 3,
        "target_table": f"public.{target_table}",
        "source_path": "export.csv",
    }
    messages = _messages(client, body["id"], imported["id"])
    assert "started file_import" in messages
    assert any(message.startswith("running file_import:") for message in messages)
    assert any(
        message.startswith("file_import exited with code 0:") for message in messages
    )
    # The exported CSV has a UTF-8 BOM; the default utf-8 import consumed it.
    assert _rows(pg_target, source_table) == [(1, "Ada"), (2, "a,b"), (3, None)]


def test_xlsx_round_trip_sheet_selection_and_truncate_insert(client, pg_target):
    suffix = _suffix()
    source_table = f"fi_xsrc_{suffix}"
    orders_table = f"fi_xorders_{suffix}"
    totals_table = f"fi_xtotals_{suffix}"
    pg_target.execute(
        f"CREATE TABLE {source_table}(id INTEGER, name TEXT)"
    )
    pg_target.execute(
        f"INSERT INTO {source_table}(id, name) VALUES (1, 'one'), (2, 'two')"
    )
    pg_target.execute(
        f"CREATE TABLE {orders_table}(id INTEGER, name TEXT)"
    )
    pg_target.execute(
        f"INSERT INTO {orders_table}(id, name) VALUES (99, 'stale')"
    )
    pg_target.execute(f"CREATE TABLE {totals_table}(total INTEGER)")
    _source(client, pg_target)
    dag_id = _publish(
        client,
        f"fi-xlsx-round-trip-{suffix}",
        [
            _node(
                "export",
                "sql_export",
                {
                    "data_source": "warehouse",
                    "format": "xlsx",
                    "filename_prefix": "book-",
                    "sheets": [
                        {
                            "name": "Orders",
                            "sql": f"SELECT id, name FROM {source_table} ORDER BY id",
                        },
                        {"name": "Totals", "sql": f"SELECT sum(id) AS total FROM {source_table}"},
                    ],
                },
                pass_output=True,
            ),
            _node(
                "import_orders",
                "file_import",
                {
                    "data_source": "warehouse",
                    "source_path": "{{ xcom.export.output_path }}",
                    "sheet_name": "Orders",
                    "target_table": f"public.{orders_table}",
                    "write_mode": "truncate_insert",
                },
                pass_output=True,
            ),
            _node(
                "import_totals",
                "file_import",
                {
                    "data_source": "warehouse",
                    "source_path": "{{ xcom.export.output_path }}",
                    "sheet_name": "Totals",
                    "target_table": f"public.{totals_table}",
                    "write_mode": "append",
                },
                pass_output=True,
            ),
        ],
        [
            {"source": "export", "target": "import_orders"},
            {"source": "export", "target": "import_totals"},
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success", body
    assert _rows(pg_target, orders_table) == [(1, "one"), (2, "two")]
    assert _rows(pg_target, totals_table, order="total") == [(3,)]
    orders = _attempt(body, "import_orders")
    totals = _attempt(body, "import_totals")
    assert _xcom(client, body["id"], orders["id"])["rows_imported"] == 2
    assert _xcom(client, body["id"], totals["id"])["rows_imported"] == 1


def test_xcom_relative_file_path_reads_upstream_in_downstream_run_dir(
    client, pg_target
):
    suffix = _suffix()
    target_table = f"fi_xpath_{suffix}"
    pg_target.execute(f"CREATE TABLE {target_table}(id INTEGER, name TEXT)")
    _source(client, pg_target)
    producer = _node(
        "produce",
        "bash",
        {
            "command": (
                'mkdir -p "$TASKOPS_RUN_DIR/sub" && '
                'printf "id,name\\n1,Ada\\n" > "$TASKOPS_RUN_DIR/sub/orders.csv" && '
                'printf \'XCOM {"file_path": "sub/orders.csv"}\\n\''
            )
        },
        pass_output=True,
    )
    consumer = _node(
        "consume",
        "bash",
        {
            "command": (
                'grep -q "1,Ada" "$TASKOPS_RUN_DIR/sub/orders.csv" && '
                'printf \'XCOM {"file_path": "sub/orders.csv"}\\n\''
            )
        },
        pass_output=True,
    )
    dag_id = _publish(
        client,
        f"fi-xcom-path-{suffix}",
        [
            producer,
            consumer,
            _node(
                "import",
                "file_import",
                {
                    "data_source": "warehouse",
                    "source_path": "{{ xcom.consume.file_path }}",
                    "target_table": f"public.{target_table}",
                },
                pass_output=True,
            ),
        ],
        [
            {"source": "produce", "target": "consume"},
            {"source": "consume", "target": "import"},
        ],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success", body
    assert _rows(pg_target, target_table) == [(1, "Ada")]
    run_id = int(body["id"])
    root = run_directory(dag_id, run_id)
    assert (root / "sub" / "orders.csv").read_text(encoding="utf-8") == (
        "id,name\n1,Ada\n"
    )
    flat = sorted(
        path.relative_to(root).as_posix()
        for path in root.rglob("*")
        if path.is_file() and not path.name.startswith(".taskops-")
    )
    assert flat == ["sub/orders.csv"]
    assert [path.name for path in root.iterdir() if path.is_dir()] == ["sub"]
    assert list(get_settings().operator_workdir_path().glob("to-run-stage-*")) == []


def test_run_input_file_column_mapping_and_pinned_input_path(client, pg_target):
    suffix = _suffix()
    target_table = f"fi_input_{suffix}"
    pg_target.execute(
        f"CREATE TABLE {target_table}(order_id INTEGER, customer_name TEXT)"
    )
    _source(client, pg_target)
    dag_id = _publish(
        client,
        f"fi-input-{suffix}",
        [
            _start([{"name": "feed", "type": "file", "required": True}]),
            _node(
                "import",
                "file_import",
                {
                    "data_source": "warehouse",
                    "source_path": "{{ input.feed }}",
                    "target_table": f"public.{target_table}",
                    "column_mapping": json.dumps(
                        {"Order ID": "order_id", "Customer Name": "customer_name"}
                    ),
                },
                pass_output=True,
            ),
        ],
        [{"source": "start", "target": "import"}],
    )
    body = _run(
        client,
        dag_id,
        {
            "feed": _upload(
                "orders.csv",
                b"Order ID,Customer Name,Ignored\n7,Seven,x\n8,,\n",
            )
        },
    )
    assert body["status"] == "success", body
    assert _rows(pg_target, target_table, order="order_id") == [(7, "Seven"), (8, None)]
    imported = _attempt(body, "import")
    values = _xcom(client, body["id"], imported["id"])
    assert values["rows_imported"] == 2
    assert values["source_path"].endswith("/feed/orders.csv")
    root = get_settings().operator_workdir_path()
    assert list(root.glob(f"to-input-{body['id']}-*")) == []


def test_shared_strings_xlsx_and_csv_parsing_details(tmp_path):
    path = tmp_path / "shared.xlsx"
    _write_xlsx(
        path,
        [
            ["id", "name", "active"],
            [1, "Ada", True],
            [2.5, "a & b", False],
        ],
        shared=True,
    )
    request = parse_import(
        {"data_source": "x", "source_path": str(path), "target_table": "t"}
    )
    with _open_source(path, request, _format_of(request.file_format, path)) as opened:
        assert opened.columns == ("id", "name", "active")
        rows = [opened.project(row) for row in opened.raw_rows]
    assert rows == [(1, "Ada", True), (2.5, "a & b", False)]

    csv_path = tmp_path / "details.csv"
    csv_path.write_bytes(b"name;note\r\nAda;hello\r\n")
    csv_request = parse_import(
        {
            "data_source": "x",
            "source_path": "details.csv",
            "target_table": "t",
            "delimiter": ";",
            "encoding": "utf-8",
        }
    )
    with _open_source(csv_path, csv_request, _format_of(csv_request.file_format, csv_path)) as opened:
        assert opened.columns == ("name", "note")
        assert [opened.project(row) for row in opened.raw_rows] == [("Ada", "hello")]

    for name, payload, reason in [
        ("empty.csv", b"", "file is empty"),
        ("blank-header.csv", b"a,,c\n1,2,3\n", "empty column"),
        ("bad-header.csv", b"a,b); DROP TABLE x; --\n1,2\n", "invalid"),
        ("dup-header.csv", b"a,A\n1,2\n", "duplicate"),
    ]:
        bad = tmp_path / name
        bad.write_bytes(payload)
        bad_req = parse_import(
            {"data_source": "x", "source_path": name, "target_table": "t"}
        )
        with pytest.raises(FileImportRejected, match=reason):
            with _open_source(bad, bad_req, _format_of(bad_req.file_format, bad)):
                pass

    wrong = tmp_path / "wrong.csv"
    wrong.write_bytes(b"a,b\n1,2,3\n")
    wrong_req = parse_import(
        {"data_source": "x", "source_path": "wrong.csv", "target_table": "t"}
    )
    with pytest.raises(FileImportRejected, match="wrong column count"):
        with _open_source(wrong, wrong_req, _format_of(wrong_req.file_format, wrong)) as opened:
            [opened.project(row) for row in opened.raw_rows]


def test_path_traversal_and_symlink_escape_are_rejected(client, pg_target, tmp_path):
    suffix = _suffix()
    target_table = f"fi_path_{suffix}"
    pg_target.execute(f"CREATE TABLE {target_table}(id INTEGER, name TEXT)")
    _source(client, pg_target)
    outside = tmp_path / "outside.csv"
    outside.write_text("id,name\n1,secret\n", encoding="utf-8")

    # Traversal and absolute paths outside the run share the run-files error.
    for index, source_path in enumerate(("../outside.csv", str(outside), "/etc/passwd")):
        dag_id = _publish(
            client,
            f"fi-path-{suffix}-{index}",
            [
                _node(
                    "import",
                    "file_import",
                    _import_config("warehouse", f"public.{target_table}", source_path=source_path),
                    pass_output=True,
                )
            ],
        )
        body = _run(client, dag_id)
        assert body["status"] == "failed", body
        attempt = _attempt(body, "import")
        messages = _messages(client, body["id"], attempt["id"])
        assert "file_import failed: path escapes the run directory" in messages
    assert _rows(pg_target, target_table) == []

    # A symlink inside the run folder that points outside must also be refused.
    dag_id = _publish(
        client,
        f"fi-symlink-{suffix}",
        [
            _node(
                "produce",
                "bash",
                {
                    "command": (
                        f'ln -s "{outside}" "$TASKOPS_RUN_DIR/escape.csv"'
                    )
                },
            ),
            _node(
                "import",
                "file_import",
                _import_config(
                    "warehouse", f"public.{target_table}", source_path="escape.csv"
                ),
                pass_output=True,
            ),
        ],
        [{"source": "produce", "target": "import"}],
    )
    body = _run(client, dag_id)
    assert body["status"] == "failed", body
    attempt = _attempt(body, "import")
    messages = _messages(client, body["id"], attempt["id"])
    assert "file_import failed: path escapes the run directory" in messages
    assert _rows(pg_target, target_table) == []


@pytest.mark.parametrize("write_mode", ["truncate_insert", "append"])
@pytest.mark.parametrize("batch_size", [1, 1000])
def test_mid_batch_error_rolls_back_all_rows_and_clear(
    client, pg_target, write_mode, batch_size
):
    suffix = _suffix()
    target_table = f"fi_rollback_{write_mode}_{suffix}"
    pg_target.execute(f"CREATE TABLE {target_table}(id INTEGER, name TEXT)")
    pg_target.execute(f"INSERT INTO {target_table}(id, name) VALUES (99, 'keep')")
    _source(client, pg_target)
    dag_id = _publish(
        client,
        f"fi-rollback-{write_mode}-{suffix}",
        [
            _write_file_node("orders.csv", b"id,name\n1,ok\nnot-an-int,bad\n2,after\n"),
            _node(
                "import",
                "file_import",
                _import_config(
                    "warehouse",
                    f"public.{target_table}",
                    batch_size=batch_size,
                    write_mode=write_mode,
                ),
                pass_output=True,
            ),
        ],
        [{"source": "produce", "target": "import"}],
    )
    body = _run(client, dag_id)
    assert body["status"] == "failed", body
    assert _rows(pg_target, target_table) == [(99, "keep")]
    imported = _attempt(body, "import")
    messages = _messages(client, body["id"], imported["id"])
    assert any(
        message.startswith("file_import exited with code 1:") for message in messages
    )


def test_sql_injection_attempts_are_rejected_or_parameterized(client, pg_target):
    suffix = _suffix()
    target_table = f"fi_sqli_{suffix}"
    pg_target.execute(f"CREATE TABLE {target_table}(id INTEGER, name TEXT)")
    pg_target.execute(f"INSERT INTO {target_table}(id, name) VALUES (99, 'keep')")
    _source(client, pg_target)
    injection_table = f"public.{target_table}; DROP TABLE public.{target_table}; --"
    dag_id = _publish(
        client,
        f"fi-sqli-table-{suffix}",
        [
            _node(
                "produce",
                "bash",
                {"command": 'printf "id,name\\n1,x\\n" > "$TASKOPS_RUN_DIR/orders.csv"'},
            ),
            _node(
                "import",
                "file_import",
                _import_config(
                    "warehouse",
                    injection_table,
                    write_mode="truncate_insert",
                ),
            ),
        ],
        [{"source": "produce", "target": "import"}],
    )
    body = _run(client, dag_id)
    assert body["status"] == "failed", body
    attempt = _attempt(body, "import")
    messages = _messages(client, body["id"], attempt["id"])
    assert (
        "file_import failed: target_table must be a valid SQL identifier"
        in messages
    )
    assert _rows(pg_target, target_table) == [(99, "keep")]

    header = b"id,name); DROP TABLE public.fi_sqli; --\n1,x\n"
    dag_id = _publish(
        client,
        f"fi-sqli-header-{suffix}",
        [
            _write_file_node("orders.csv", header),
            _node(
                "import",
                "file_import",
                _import_config(
                    "warehouse",
                    f"public.{target_table}",
                    write_mode="truncate_insert",
                ),
            ),
        ],
        [{"source": "produce", "target": "import"}],
    )
    body = _run(client, dag_id)
    assert body["status"] == "failed", body
    attempt = _attempt(body, "import")
    messages = _messages(client, body["id"], attempt["id"])
    assert any("column name is invalid" in message for message in messages)
    assert _rows(pg_target, target_table) == [(99, "keep")]

    value = "x'); DROP TABLE public.fi_sqli; --"
    dag_id = _publish(
        client,
        f"fi-sqli-value-{suffix}",
        [
            _write_file_node("orders.csv", b"id,name\n1,\"x'); DROP TABLE public.fi_sqli; --\"\n"),
            _node(
                "import",
                "file_import",
                _import_config(
                    "warehouse",
                    f"public.{target_table}",
                    write_mode="append",
                ),
                pass_output=True,
            ),
        ],
        [{"source": "produce", "target": "import"}],
    )
    body = _run(client, dag_id)
    assert body["status"] == "success", body
    rows = _rows(pg_target, target_table)
    assert rows == [(1, value), (99, "keep")]
    assert target_table in pg_target.table_names()


def test_missing_headers_mapping_and_max_rows_roll_back(client, pg_target):
    suffix = _suffix()
    target_table = f"fi_limits_{suffix}"
    pg_target.execute(f"CREATE TABLE {target_table}(id INTEGER, name TEXT)")
    pg_target.execute(f"INSERT INTO {target_table}(id, name) VALUES (99, 'keep')")
    _source(client, pg_target)

    for name, payload, reason, mapping in [
        ("empty-header.csv", b"id,,name\n1,x,y\n", "empty column", None),
        ("wrong-cols.csv", b"id,name\n1\n", "wrong column count", None),
        ("missing-map.csv", b"Order ID,Name\n1,x\n", "header not found", {"Missing": "id"}),
    ]:
        config = _import_config("warehouse", f"public.{target_table}", write_mode="truncate_insert")
        if mapping is not None:
            config["column_mapping"] = json.dumps(mapping)
        dag_id = _publish(
            client,
            f"fi-badfile-{suffix}-{name}",
            [
                _write_file_node("orders.csv", payload),
                _node("import", "file_import", config),
            ],
            [{"source": "produce", "target": "import"}],
        )
        body = _run(client, dag_id)
        assert body["status"] == "failed", (name, body)
        attempt = _attempt(body, "import")
        messages = _messages(client, body["id"], attempt["id"])
        assert any(reason in message for message in messages), (name, messages)
        assert _rows(pg_target, target_table) == [(99, "keep")]

    dag_id = _publish(
        client,
        f"fi-max-rows-{suffix}",
        [
            _write_file_node("orders.csv", b"id,name\n1,a\n2,b\n3,c\n"),
            _node(
                "import",
                "file_import",
                _import_config(
                    "warehouse",
                    f"public.{target_table}",
                    write_mode="truncate_insert",
                    batch_size=1,
                    max_rows=2,
                ),
            ),
        ],
        [{"source": "produce", "target": "import"}],
    )
    body = _run(client, dag_id)
    assert body["status"] == "failed", body
    attempt = _attempt(body, "import")
    messages = _messages(client, body["id"], attempt["id"])
    assert any("max_rows" in message for message in messages), messages
    assert _rows(pg_target, target_table) == [(99, "keep")]


def test_dry_run_checks_static_file_identifiers_and_connection_without_writes(
    client, pg_target, monkeypatch
):
    suffix = _suffix()
    target_table = f"fi_dry_{suffix}"
    pg_target.execute(f"CREATE TABLE {target_table}(id INTEGER, name TEXT)")
    _source(client, pg_target)
    monkeypatch.setattr(
        credentials,
        "open_sql_connection",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("dry-run opened SQL")),
    )

    def dry(definition: dict) -> tuple[int, dict]:
        dag_id = _publish(client, f"fi-dry-{suffix}-{uuid.uuid4().hex[:6]}", definition["nodes"], definition["edges"])
        response = client.post(f"/dags/{dag_id}/dry-run", json={})
        assert response.status_code == 201, response.text
        run_id = int(response.json()["id"])
        return dag_id, client.get(f"/runs/{run_id}").json()

    static_missing = {
        "nodes": [
            _node(
                "import",
                "file_import",
                _import_config("warehouse", f"public.{target_table}", source_path="missing.csv"),
            )
        ],
        "edges": [],
    }
    _dag_id, body = dry(static_missing)
    assert body["status"] == "failed", body
    attempt = _attempt(body, "import")
    messages = _messages(client, body["id"], attempt["id"])
    assert any("file is missing" in message for message in messages), messages

    bad_identifier = {
        "nodes": [
            _node(
                "import",
                "file_import",
                _import_config("warehouse", f"public.{target_table}; DROP TABLE x"),
            )
        ],
        "edges": [],
    }
    _dag_id, body = dry(bad_identifier)
    assert body["status"] == "failed", body
    attempt = _attempt(body, "import")
    messages = _messages(client, body["id"], attempt["id"])
    assert any("target_table must be a valid SQL identifier" in message for message in messages)

    missing_source = {
        "nodes": [
            _node(
                "import",
                "file_import",
                _import_config("missing-ds", f"public.{target_table}"),
            )
        ],
        "edges": [],
    }
    _dag_id, body = dry(missing_source)
    assert body["status"] == "failed", body
    attempt = _attempt(body, "import")
    messages = _messages(client, body["id"], attempt["id"])
    assert any("data source not found" in message for message in messages), messages

    dynamic = {
        "nodes": [
            _start([{"name": "feed", "type": "file", "required": True}]),
            _node(
                "import",
                "file_import",
                _import_config("warehouse", f"public.{target_table}", source_path="{{ input.feed }}"),
            ),
        ],
        "edges": [{"source": "start", "target": "import"}],
    }
    dag_id = _publish(
        client,
        f"fi-dry-dynamic-{suffix}",
        dynamic["nodes"],
        dynamic["edges"],
    )
    response = client.post(
        f"/dags/{dag_id}/dry-run",
        json={"inputs": {"feed": _upload("feed.csv", b"id,name\n1,one\n")}},
    )
    assert response.status_code == 201, response.text
    body = client.get(f"/runs/{response.json()['id']}").json()
    assert body["status"] == "success", body
    assert _rows(pg_target, target_table) == []
    logs = _messages(client, body["id"], _attempt(body, "import")["id"])
    assert "dry-run: file_import checked; not executed" in logs


def test_connection_refs_team_scope_and_delete_guard_cover_file_import(client, pg_target):
    suffix = _suffix()
    source = _source(client, pg_target, f"fi-ref-{suffix}")
    dag_id = _publish(
        client,
        f"fi-ref-task-{suffix}",
        [
            _start(),
            _node(
                "import",
                "file_import",
                {
                    "data_source": f"fi-ref-{suffix}",
                    "source_path": "orders.csv",
                    "target_table": "public.orders",
                },
            ),
        ],
        [{"source": "start", "target": "import"}],
    )
    exported = client.get(f"/dags/{dag_id}/export?source=active")
    assert exported.status_code == 200, exported.text
    refs = exported.json()["connection_refs"]
    assert any(
        entry == {"kind": "data_source", "name": f"fi-ref-{suffix}"}
        for entry in refs.values()
    ), refs

    refused = client.delete(f"/data-sources/{source['id']}")
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"]["tasks"] == [
        {"id": dag_id, "name": f"fi-ref-task-{suffix}"}
    ]

    team_id = create_team(client, f"FI Team {suffix}")
    scoped = client.post(
        "/data-sources",
        json={
            "name": f"fi-team-source-{suffix}",
            "jdbc_url": pg_target.jdbc_url,
            "driver": "postgresql",
            "username": pg_target.username,
            "password": pg_target.password,
            "team_id": team_id,
        },
    )
    assert scoped.status_code == 201, scoped.text
    folder_id = create_folder(client, f"FI folder {suffix}")
    create_local_user(client, f"fi-editor-{suffix}")
    grant_folder_acl(client, folder_id, f"fi-editor-{suffix}", "Editor")
    headers = login(client, f"fi-editor-{suffix}")
    task = client.post(
        "/dags",
        json={"name": f"fi-team-task-{suffix}", "folder_id": folder_id},
    )
    assert task.status_code == 201, task.text
    task_id = int(task.json()["id"])
    blocked = client.put(
        f"/dags/{task_id}/draft",
        headers=headers,
        json={
            "definition": {
                "nodes": [
                    _node(
                        "import",
                        "file_import",
                        {
                            "data_source": f"fi-team-source-{suffix}",
                            "source_path": "orders.csv",
                            "target_table": "public.orders",
                        },
                    )
                ],
                "edges": [],
            }
        },
    )
    assert blocked.status_code == 403, blocked.text
    assert "not available to your team" in blocked.json()["detail"]


def test_live_mysql_file_import_round_trip_mapping_and_rollback(client):
    target = _require(_mysql_target())
    suffix = _suffix()
    src = f"fi_mysql_src_{suffix}"
    csv_table = f"fi_mysql_csv_{suffix}"
    xlsx_table = f"fi_mysql_xlsx_{suffix}"
    map_table = f"fi_mysql_map_{suffix}"
    rollback_table = f"fi_mysql_rb_{suffix}"
    connection = pymysql.connect(
        host=target.host,
        port=target.port,
        user=target.user,
        password=target.password,
        database=target.database,
        autocommit=True,
    )
    try:
        with connection.cursor() as cursor:
            cursor.execute(f"CREATE TABLE `{src}` (id INT, name VARCHAR(100))")
            cursor.execute(f"INSERT INTO `{src}` (id, name) VALUES (1, 'Ada'), (2, 'O''Brien')")
            for table in (csv_table, xlsx_table):
                cursor.execute(f"CREATE TABLE `{table}` (id INT, name VARCHAR(100))")
            cursor.execute(f"INSERT INTO `{csv_table}` (id, name) VALUES (99, 'stale')")
            cursor.execute(f"INSERT INTO `{xlsx_table}` (id, name) VALUES (99, 'stale')")
            cursor.execute(
                f"CREATE TABLE `{map_table}` (order_id INT, customer_name VARCHAR(100))"
            )
            cursor.execute(
                f"CREATE TABLE `{rollback_table}` "
                "(id INT PRIMARY KEY, name VARCHAR(100))"
            )
            cursor.execute(
                f"INSERT INTO `{rollback_table}` (id, name) VALUES (99, 'keep')"
            )

            def fetch(table: str, order: str = "id") -> list[tuple]:
                cursor.execute(f"SELECT * FROM `{table}` ORDER BY {order}")
                return list(cursor.fetchall())

            created = client.post(
                "/data-sources",
                json={
                    "name": f"live-mysql-{suffix}",
                    "jdbc_url": target.jdbc_url,
                    "driver": target.label,
                    "username": target.user,
                    "password": target.password,
                },
            )
            assert created.status_code == 201, created.text
            source_name = f"live-mysql-{suffix}"
            if target.password:
                assert target.password not in created.text

            csv_dag = _publish(
                client,
                f"fi-mysql-csv-{suffix}",
                [
                    _node(
                        "export",
                        "sql_export",
                        {
                            "data_source": source_name,
                            "format": "csv",
                            "sql": f"SELECT id, name FROM `{src}` ORDER BY id",
                        },
                        pass_output=True,
                    ),
                    _node(
                        "import",
                        "file_import",
                        {
                            "data_source": source_name,
                            "source_path": "{{ xcom.export.output_path }}",
                            "target_table": csv_table,
                            "write_mode": "truncate_insert",
                            "batch_size": 1,
                        },
                        pass_output=True,
                    ),
                ],
                [{"source": "export", "target": "import"}],
            )
            body = _run(client, csv_dag)
            assert body["status"] == "success", body
            assert fetch(csv_table) == [(1, "Ada"), (2, "O'Brien")]
            imported = _attempt(body, "import")
            assert _xcom(client, body["id"], imported["id"])["rows_imported"] == 2

            xlsx_dag = _publish(
                client,
                f"fi-mysql-xlsx-{suffix}",
                [
                    _node(
                        "export",
                        "sql_export",
                        {
                            "data_source": source_name,
                            "format": "xlsx",
                            "sheets": [
                                {
                                    "name": "Orders",
                                    "sql": f"SELECT id, name FROM `{src}` ORDER BY id",
                                }
                            ],
                        },
                        pass_output=True,
                    ),
                    _node(
                        "import",
                        "file_import",
                        {
                            "data_source": source_name,
                            "source_path": "{{ xcom.export.output_path }}",
                            "sheet_name": "Orders",
                            "target_table": xlsx_table,
                            "write_mode": "append",
                        },
                        pass_output=True,
                    ),
                ],
                [{"source": "export", "target": "import"}],
            )
            body = _run(client, xlsx_dag)
            assert body["status"] == "success", body
            assert fetch(xlsx_table) == [(1, "Ada"), (2, "O'Brien"), (99, "stale")]
            imported = _attempt(body, "import")
            assert _xcom(client, body["id"], imported["id"])["rows_imported"] == 2

            map_dag = _publish(
                client,
                f"fi-mysql-map-{suffix}",
                [
                    _write_file_node(
                        "orders.csv",
                        b"Order ID,Customer Name\n3,Lin\n4,Chan\n",
                    ),
                    _node(
                        "import",
                        "file_import",
                        {
                            "data_source": source_name,
                            "source_path": "orders.csv",
                            "target_table": map_table,
                            "column_mapping": json.dumps(
                                {"Order ID": "order_id", "Customer Name": "customer_name"}
                            ),
                            "batch_size": 1,
                        },
                        pass_output=True,
                    ),
                ],
                [{"source": "produce", "target": "import"}],
            )
            body = _run(client, map_dag)
            assert body["status"] == "success", body
            assert fetch(map_table, order="order_id") == [(3, "Lin"), (4, "Chan")]

            rb_dag = _publish(
                client,
                f"fi-mysql-rb-{suffix}",
                [
                    _write_file_node("orders.csv", b"id,name\n1,ok\n1,dup\n2,after\n"),
                    _node(
                        "import",
                        "file_import",
                        {
                            "data_source": source_name,
                            "source_path": "orders.csv",
                            "target_table": rollback_table,
                            "write_mode": "truncate_insert",
                            "batch_size": 1,
                        },
                    ),
                ],
                [{"source": "produce", "target": "import"}],
            )
            body = _run(client, rb_dag)
            assert body["status"] == "failed", body
            assert fetch(rollback_table) == [(99, "keep")]

            for preview_mode in ("append", "truncate_insert"):
                preview_definition = {
                    "nodes": [
                        _start(),
                        _write_file_node("orders.csv", b"id,name\n1,preview\n2,preview2\n"),
                        _node(
                            "import",
                            "file_import",
                            {
                                "data_source": source_name,
                                "source_path": "orders.csv",
                                "target_table": rollback_table,
                                "write_mode": preview_mode,
                                "batch_size": 1,
                            },
                        ),
                    ],
                    "edges": [
                        {"source": "start", "target": "produce"},
                        {"source": "produce", "target": "import"},
                    ],
                }
                debugged = client.post(
                    f"/dags/{rb_dag}/debug", json={"definition": preview_definition}
                )
                assert debugged.status_code == 201, debugged.text
                preview_body = debugged.json()
                assert preview_body["status"] == "success", preview_body
                assert fetch(rollback_table) == [(99, "keep")]
                messages = _messages(
                    client, int(preview_body["id"]), _attempt(preview_body, "import")["id"]
                )
                assert any("preview only" in message for message in messages), messages
    finally:
        try:
            with connection.cursor() as cursor:
                for table in (src, csv_table, xlsx_table, map_table, rollback_table):
                    cursor.execute(f"DROP TABLE IF EXISTS `{table}`")
        finally:
            connection.close()


@pytest.mark.parametrize("scope", ["debug", "try-run"])
@pytest.mark.parametrize("write_mode", ["append", "truncate_insert"])
def test_preview_debug_and_try_run_never_persist_clear_or_inserts(
    client, pg_target, scope, write_mode
):
    suffix = _suffix()
    target_table = f"fi_preview_{write_mode}_{suffix}"
    pg_target.execute(f"CREATE TABLE {target_table}(id INTEGER, name TEXT)")
    pg_target.execute(f"INSERT INTO {target_table}(id, name) VALUES (99, 'keep')")
    _source(client, pg_target)
    created = client.post(
        "/dags", json={"name": f"fi-preview-{scope}-{write_mode}-{suffix}", "concurrency": 1}
    )
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    csv_bytes = b"id,name\n1,new\n2,newer\n"

    if scope == "debug":
        definition = {
            "nodes": [
                _start(),
                _write_file_node("orders.csv", csv_bytes),
                _node(
                    "import",
                    "file_import",
                    _import_config(
                        "warehouse",
                        f"public.{target_table}",
                        write_mode=write_mode,
                        batch_size=1,
                    ),
                    pass_output=True,
                ),
            ],
            "edges": [
                {"source": "start", "target": "produce"},
                {"source": "produce", "target": "import"},
            ],
        }
        response = client.post(f"/dags/{dag_id}/debug", json={"definition": definition})
        assert response.status_code == 201, response.text
        body = response.json()
        assert body["debug"] is True
        assert body["status"] == "success", body
        run_id = int(body["id"])
    else:
        node = _node(
            "import",
            "file_import",
            _import_config(
                "warehouse",
                f"public.{target_table}",
                source_path="{{ input.feed }}",
                write_mode=write_mode,
                batch_size=1,
            ),
            pass_output=True,
            inputs=[{"name": "feed", "type": "file", "required": True}],
        )
        definition = {"nodes": [node], "edges": []}
        response = client.post(
            f"/dags/{dag_id}/try-run",
            json={
                "node_id": "import",
                "definition": definition,
                "inputs": {"feed": _upload("orders.csv", csv_bytes)},
            },
        )
        assert response.status_code == 201, response.text
        assert response.json()["try_node_id"] == "import"
        run_id = int(response.json()["id"])
        assert poll_once() == run_id
        body = client.get(f"/runs/{run_id}").json()
        assert body["status"] == "success", body

    # qa P1: preview must never clear or append to the target table, and must
    # not leave rows behind from the rolled-back validation transaction.
    assert _rows(pg_target, target_table) == [(99, "keep")]
    imported = _attempt(body, "import")
    messages = _messages(client, run_id, imported["id"])
    joined = " ".join(messages)
    assert "preview only" in joined
    assert "validated 2 rows" in joined
    assert "rolled back, no rows persisted" in joined
    assert any(message.startswith("file_import exited with code 0:") for message in messages)
    values = _xcom(client, run_id, imported["id"])
    assert values["rows_imported"] == 2
    assert values["target_table"] == f"public.{target_table}"


@pytest.mark.parametrize("scope", ["debug", "try-run"])
def test_preview_type_error_fails_without_persisting_clear_or_rows(
    client, pg_target, scope
):
    suffix = _suffix()
    target_table = f"fi_preview_err_{suffix}"
    pg_target.execute(f"CREATE TABLE {target_table}(id INTEGER, name TEXT)")
    pg_target.execute(f"INSERT INTO {target_table}(id, name) VALUES (99, 'keep')")
    _source(client, pg_target)
    created = client.post(
        "/dags", json={"name": f"fi-preview-err-{scope}-{suffix}", "concurrency": 1}
    )
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    bad_csv = b"id,name\n1,ok\nnot-an-int,bad\n"

    if scope == "debug":
        definition = {
            "nodes": [
                _start(),
                _write_file_node("orders.csv", bad_csv),
                _node(
                    "import",
                    "file_import",
                    _import_config(
                        "warehouse",
                        f"public.{target_table}",
                        write_mode="truncate_insert",
                        batch_size=1,
                    ),
                ),
            ],
            "edges": [
                {"source": "start", "target": "produce"},
                {"source": "produce", "target": "import"},
            ],
        }
        response = client.post(f"/dags/{dag_id}/debug", json={"definition": definition})
        assert response.status_code == 201, response.text
        body = response.json()
        run_id = int(body["id"])
    else:
        node = _node(
            "import",
            "file_import",
            _import_config(
                "warehouse",
                f"public.{target_table}",
                source_path="{{ input.feed }}",
                write_mode="truncate_insert",
                batch_size=1,
            ),
            inputs=[{"name": "feed", "type": "file", "required": True}],
        )
        response = client.post(
            f"/dags/{dag_id}/try-run",
            json={
                "node_id": "import",
                "definition": {"nodes": [node], "edges": []},
                "inputs": {"feed": _upload("orders.csv", bad_csv)},
            },
        )
        assert response.status_code == 201, response.text
        run_id = int(response.json()["id"])
        assert poll_once() == run_id
        body = client.get(f"/runs/{run_id}").json()

    assert body["status"] == "failed", body
    assert _rows(pg_target, target_table) == [(99, "keep")]
    messages = _messages(client, run_id, _attempt(body, "import")["id"])
    joined = " ".join(messages)
    assert "preview only" in joined
    assert any(message.startswith("file_import exited with code 1:") for message in messages)


def _rewrite_xlsx_member(path: Path, member: str, transform) -> None:
    with zipfile.ZipFile(path) as archive:
        entries = [(info, archive.read(info.filename)) for info in archive.infolist()]
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for info, data in entries:
            if info.filename == member:
                data = transform(data)
            archive.writestr(info, data)


def test_xlsx_column_cap_rejects_huge_cell_reference_before_allocation(tmp_path):
    bad = tmp_path / "huge-ref.xlsx"
    _write_xlsx(bad, [["id", "name"], ["1", "Ada"]])
    _rewrite_xlsx_member(
        bad,
        "xl/worksheets/sheet1.xml",
        lambda data: data.replace(b'r="A1"', b'r="ZZZZZZ1"', 1),
    )
    request = parse_import(
        {
            "data_source": "x",
            "source_path": "huge-ref.xlsx",
            "target_table": "t",
            "file_format": "xlsx",
        }
    )
    with pytest.raises(FileImportRejected, match="not a valid XLSX"):
        with _open_source(bad, request, _format_of(request.file_format, bad)) as opened:
            list(opened.raw_rows)

    assert _cell_column("XFD1") == 16384
    assert _cell_column("XFE1") == 0
    assert _cell_column("ZZZZZZ1") == 0


def test_csv_rejects_non_text_codec_deterministically(tmp_path):
    bad = [
        {"encoding": "rot_13"},
        {"encoding": "base64_codec"},
        {"encoding": "hex_codec"},
    ]
    base = {
        "data_source": "x",
        "source_path": "orders.csv",
        "target_table": "t",
    }
    for patch in bad:
        with pytest.raises(FileImportRejected, match="encoding is invalid"):
            parse_import({**base, **patch})

    path = tmp_path / "orders.csv"
    path.write_bytes(b"id,name\n1,Ada\n")
    request = replace(parse_import(base), encoding="rot_13")
    with pytest.raises(FileImportRejected, match="encoding is invalid"):
        with _open_source(path, request, _format_of(request.file_format, path)):
            pass


def test_csv_large_cell_over_128_kib_imports_and_limit_error_is_accurate(tmp_path):
    cell = "x" * (200 * 1024)
    path = tmp_path / "wide.csv"
    path.write_bytes(f"id,name\n1,{cell}\n".encode("utf-8"))
    request = parse_import(
        {"data_source": "x", "source_path": "wide.csv", "target_table": "t"}
    )
    with _open_source(path, request, _format_of(request.file_format, path)) as opened:
        assert [opened.project(row) for row in opened.raw_rows] == [
            ("1", cell)
        ]

    original_limit = csv.field_size_limit()
    try:
        csv.field_size_limit(32)
        with pytest.raises(FileImportRejected, match="CSV cell exceeds") as excinfo:
            with _open_source(
                path, request, _format_of(request.file_format, path)
            ) as opened:
                list(opened.raw_rows)
        assert "not valid CSV" not in excinfo.value.reason
    finally:
        csv.field_size_limit(original_limit)
