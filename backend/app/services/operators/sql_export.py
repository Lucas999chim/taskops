"""Stream a SQL result to csv or xlsx.

The connection is opened by ``credentials``. This module does not read
ciphertext. It does not commit. A mutation is refused before execute.
"""

from __future__ import annotations

import csv
import io
import json
import math
import sqlite3
import time
import zipfile
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Literal
from xml.sax.saxutils import escape

from app.database import get_session_factory
from app.services import credentials
from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    refused,
    running_message,
    started_message,
)
from app.services.operators.types import OperatorOutcome
from app.services.run_files import publish_file, run_directory
from app.services.sql_driver import SqlDriverError, apply_statement_timeout
from app.services.xcom import XcomError, xcom_line

_OPERATOR = "sql_export"
_BATCH = 256
_MUTATIONS = frozenset(
    {
        "INSERT",
        "UPDATE",
        "DELETE",
        "MERGE",
        "REPLACE",
        "TRUNCATE",
        "CREATE",
        "DROP",
        "ALTER",
        "GRANT",
        "REVOKE",
        "CALL",
        "EXEC",
        "EXECUTE",
        "UPSERT",
        "COPY",
    }
)
_SHEET_BAD = set(":\\/?*[]")
_NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
_NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_NS_PKG = "http://schemas.openxmlformats.org/package/2006/relationships"
_NS_TYPES = "http://schemas.openxmlformats.org/package/2006/content-types"
_CAUSES: dict[int, str] = {}


class ExportRejected(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


class _Cancelled(Exception):
    pass


@dataclass(frozen=True)
class CsvExport:
    data_source: str
    sql: str
    encoding: Literal["utf-8-sig", "utf-8"]
    filename_prefix: str | None
    shown_sql: str


@dataclass(frozen=True)
class XlsxSheet:
    name: str
    sql: str
    shown_sql: str


@dataclass(frozen=True)
class XlsxExport:
    data_source: str
    sheets: tuple[XlsxSheet, ...]
    filename_prefix: str | None


ExportRequest = CsvExport | XlsxExport


@dataclass(frozen=True)
class CellText:
    text: str


@dataclass(frozen=True)
class CellNumber:
    value: int | float


Cell = CellText | CellNumber


@dataclass(frozen=True)
class Written:
    row_count: int
    output_path: str | None
    byte_size: int | None
    sheets: tuple[tuple[str, int], ...] | None
    detail: str


def parse_export(config: Mapping[str, object], shown: Mapping[str, object] | None = None) -> ExportRequest:
    """Shape check after templates have been rendered."""
    source = _source_ref(config.get("data_source"))
    prefix = _prefix(config.get("filename_prefix"), "filename_prefix" in config)
    kind = config.get("format")
    visible = shown if shown is not None else config
    if kind == "csv":
        sql = _one_sql(config.get("sql"), "sql is required")
        encoding = _encoding(config.get("encoding"), "encoding" in config)
        return CsvExport(
            data_source=source,
            sql=sql,
            encoding=encoding,
            filename_prefix=prefix,
            shown_sql=_one_sql(visible.get("sql"), "sql is required"),
        )
    if kind == "xlsx":
        sheets = _sheets(config.get("sheets"), visible.get("sheets"))
        return XlsxExport(data_source=source, sheets=sheets, filename_prefix=prefix)
    if kind is None:
        raise ExportRejected("format is required")
    raise ExportRejected("format must be csv or xlsx")


def single_result_statement(sql: str) -> str:
    """One statement that is not a mutation."""
    parts = [part.strip() for part in sql.split(";") if part.strip()]
    if len(parts) != 1:
        raise ExportRejected("sql must be one statement")
    statement = parts[0]
    verb = _verb(_without_literals(statement))
    if verb in _MUTATIONS:
        raise ExportRejected(f"{verb} is not a result set")
    return statement


def cell_of(value: object) -> Cell:
    if value is None:
        return CellText("")
    if isinstance(value, bool):
        return CellText("true" if value else "false")
    if isinstance(value, int):
        return _integral_cell(value)
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise ExportRejected("value is not a finite number")
        if value == value.to_integral_value():
            return _integral_cell(int(value))
        return CellNumber(float(value))
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ExportRejected("value is not a finite number")
        return CellNumber(value)
    if isinstance(value, datetime):
        return CellText(value.isoformat())
    if isinstance(value, date):
        return CellText(value.isoformat())
    if isinstance(value, str):
        if any(ord(char) < 32 and char not in "\t\n\r" for char in value):
            raise ExportRejected("value cannot be exported")
        return CellText(value)
    raise ExportRejected("value cannot be exported")


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        request = parse_export(ctx.config, ctx.visible)
    except ExportRejected as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    try:
        with get_session_factory()() as session:
            connection = credentials.open_sql_connection(session, request.data_source)
    except credentials.DataSourceNotFound:
        return refused(ctx.log_path, _OPERATOR, "data source not found")
    except SqlDriverError as exc:
        return refused(ctx.log_path, _OPERATOR, str(exc))
    except credentials.CredentialError:
        return refused(ctx.log_path, _OPERATOR, "credential decrypt failed")
    append_log(ctx.log_path, started_message(_OPERATOR), level="INFO")
    ctx.cancel.bind_sql(connection)
    try:
        written = _write(connection, request, ctx)
    except _Cancelled:
        append_log(ctx.log_path, cancelled_message(_OPERATOR), level="WARN")
        return OperatorOutcome("cancelled", "cancelled")
    except ExportRejected as exc:
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason)
    except Exception as exc:
        reason = str(exc).splitlines()[0].strip() if str(exc).strip() else "export failed"
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, reason), level="ERROR")
        return OperatorOutcome("failed", reason)
    finally:
        _rollback(connection)
        _close(connection)
    _publish_xcom(ctx, request, written)
    append_log(ctx.log_path, exited_message(_OPERATOR, 0, written.detail), level="INFO")
    return OperatorOutcome("success", "completed")


def check(config: dict, _env: CheckEnv) -> str | None:
    try:
        request = parse_export(config)
    except ExportRejected as exc:
        return f"{_OPERATOR}: {exc.reason}"
    try:
        with get_session_factory()() as session:
            credentials.resolve_data_source(session, request.data_source)
    except credentials.DataSourceNotFound:
        return f"{_OPERATOR}: data source not found"
    except SqlDriverError as exc:
        return f"{_OPERATOR}: {exc}"
    except credentials.CredentialError:
        return f"{_OPERATOR}: credential decrypt failed"
    return None


def _write(connection: object, request: ExportRequest, ctx: AttemptCtx) -> Written:
    if isinstance(request, CsvExport):
        return _write_csv(connection, request, ctx)
    return _write_xlsx(connection, request, ctx)


def _write_csv(connection: object, request: CsvExport, ctx: AttemptCtx) -> Written:
    cursor = _cursor(connection)
    partial: Path | None = None
    handle: io.TextIOWrapper | None = None
    try:
        _arm(connection, cursor, ctx)
        append_log(ctx.log_path, running_message(_OPERATOR, request.shown_sql), level="INFO")
        _check_cancel(ctx)
        cursor.execute(request.sql)
        _check_cancel(ctx)
        description = cursor.description
        if description is None:
            raise ExportRejected("query did not return a result set")
        names = [str(column[0]) if column[0] is not None else "" for column in description]
        row_count = 0
        writer = None
        while True:
            batch = cursor.fetchmany(_BATCH)
            if not batch:
                break
            _check_cancel(ctx)
            if writer is None:
                partial = _partial(ctx, request.filename_prefix, "csv")
                handle = partial.open("w", encoding=request.encoding, newline="")
                writer = csv.writer(handle, dialect=csv.excel)
                writer.writerow(names)
            assert writer is not None
            for row in batch:
                writer.writerow([_csv_field(cell_of(value)) for value in row])
                row_count += 1
        if writer is None or handle is None or partial is None:
            return Written(0, None, None, None, request.shown_sql)
        handle.flush()
        handle.close()
        handle = None
        final_name = _final_name(request.filename_prefix, ctx.attempt_id, "csv")
        return _finish_file(ctx, partial, final_name, row_count, None, request.shown_sql)
    except Exception as exc:
        if handle is not None:
            handle.close()
        _discard(partial)
        raise _translate(connection, ctx, exc) from None
    finally:
        _clear_progress(connection)
        _close(cursor)


def _write_xlsx(connection: object, request: XlsxExport, ctx: AttemptCtx) -> Written:
    cursor = _cursor(connection)
    partial: Path | None = None
    archive: zipfile.ZipFile | None = None
    written: list[tuple[str, int]] = []
    sheet_index = 0
    try:
        _arm(connection, cursor, ctx)
        for sheet in request.sheets:
            append_log(ctx.log_path, running_message(_OPERATOR, sheet.shown_sql), level="INFO")
            _check_cancel(ctx)
            cursor.execute(sheet.sql)
            _check_cancel(ctx)
            if cursor.description is None:
                raise ExportRejected("query did not return a result set")
            names = [str(column[0]) if column[0] is not None else "" for column in cursor.description]
            first = cursor.fetchmany(_BATCH)
            if not first:
                continue
            if archive is None:
                partial = _partial(ctx, request.filename_prefix, "xlsx")
                archive = zipfile.ZipFile(partial, "w", compression=zipfile.ZIP_DEFLATED)
            assert archive is not None and partial is not None
            sheet_index += 1
            count = _write_sheet(archive, sheet_index, names, first, cursor, ctx)
            written.append((sheet.name, count))
        if archive is None or partial is None:
            detail = ", ".join(sheet.name for sheet in request.sheets)
            return Written(0, None, None, (), detail)
        _write_workbook(archive, written)
        archive.close()
        archive = None
        final_name = _final_name(request.filename_prefix, ctx.attempt_id, "xlsx")
        detail = ", ".join(name for name, _count in written)
        return _finish_file(
            ctx,
            partial,
            final_name,
            sum(count for _name, count in written),
            tuple(written),
            detail,
        )
    except Exception as exc:
        if archive is not None:
            archive.close()
        _discard(partial)
        raise _translate(connection, ctx, exc) from None
    finally:
        _clear_progress(connection)
        _close(cursor)


def _write_sheet(archive: zipfile.ZipFile, index: int, names: list[str], first: list, cursor: object, ctx: AttemptCtx) -> int:
    count = 0
    with archive.open(f"xl/worksheets/sheet{index}.xml", "w") as raw:
        handle = io.TextIOWrapper(raw, encoding="utf-8", newline="\n")
        handle.write(
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<worksheet xmlns="{_NS_MAIN}"><sheetData>'
        )
        row_number = 1
        _write_xml_row(handle, row_number, [CellText(name) for name in names])
        pending: list | None = first
        while pending:
            _check_cancel(ctx)
            for row in pending:
                row_number += 1
                _write_xml_row(handle, row_number, [cell_of(value) for value in row])
                count += 1
            pending = cursor.fetchmany(_BATCH)
        handle.write("</sheetData></worksheet>")
        handle.flush()
        handle.detach()
    return count


def _write_xml_row(handle: io.TextIOWrapper, row_number: int, cells: list[Cell]) -> None:
    handle.write(f'<row r="{row_number}">')
    for index, cell in enumerate(cells, start=1):
        ref = f"{_column(index)}{row_number}"
        if isinstance(cell, CellNumber):
            handle.write(f'<c r="{ref}"><v>{_number_text(cell.value)}</v></c>')
            continue
        text = escape(cell.text)
        handle.write(f'<c r="{ref}" t="inlineStr"><is><t xml:space="preserve">{text}</t></is></c>')
    handle.write("</row>")


def _write_workbook(archive: zipfile.ZipFile, sheets: list[tuple[str, int]]) -> None:
    overrides = [
        (
            '<Override PartName="/xl/workbook.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        )
    ]
    rels = []
    sheet_xml = []
    for index, (name, _count) in enumerate(sheets, start=1):
        overrides.append(
            "<Override "
            f'PartName="/xl/worksheets/sheet{index}.xml" '
            'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        )
        rels.append(
            f'<Relationship Id="rId{index}" '
            f'Type="{_NS_REL}/worksheet" Target="worksheets/sheet{index}.xml"/>'
        )
        sheet_xml.append(
            f'<sheet name="{_attr(name)}" sheetId="{index}" r:id="rId{index}"/>'
        )
    archive.writestr(
        "[Content_Types].xml",
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<Types xmlns="{_NS_TYPES}">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        + "".join(overrides)
        + "</Types>",
    )
    archive.writestr(
        "_rels/.rels",
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<Relationships xmlns="{_NS_PKG}">'
        f'<Relationship Id="rId1" Type="{_NS_REL}/officeDocument" Target="xl/workbook.xml"/>'
        "</Relationships>",
    )
    archive.writestr(
        "xl/workbook.xml",
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<workbook xmlns="{_NS_MAIN}" xmlns:r="{_NS_REL}"><sheets>'
        + "".join(sheet_xml)
        + "</sheets></workbook>",
    )
    archive.writestr(
        "xl/_rels/workbook.xml.rels",
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<Relationships xmlns="{_NS_PKG}">'
        + "".join(rels)
        + "</Relationships>",
    )


def _finish_file(
    ctx: AttemptCtx,
    partial: Path,
    final_name: str,
    row_count: int,
    sheets: tuple[tuple[str, int], ...] | None,
    detail: str,
) -> Written:
    byte_size = partial.stat().st_size
    payload = _payload(row_count, final_name, byte_size, sheets)
    try:
        line = xcom_line(payload)
    except XcomError as exc:
        raise ExportRejected(exc.reason) from None
    publish_file(partial, partial.with_name(final_name))
    append_log(ctx.log_path, line, level="INFO")
    return Written(row_count, final_name, byte_size, sheets, detail)


def _publish_xcom(ctx: AttemptCtx, request: ExportRequest, written: Written) -> None:
    if written.output_path is not None:
        return
    kind: Literal["csv", "xlsx"] = "csv" if isinstance(request, CsvExport) else "xlsx"
    payload: dict[str, object] = {"row_count": written.row_count, "format": kind}
    if kind == "xlsx":
        payload["sheets"] = "[]"
    append_log(ctx.log_path, xcom_line(payload), level="INFO")


def _payload(
    row_count: int,
    final_name: str,
    byte_size: int,
    sheets: tuple[tuple[str, int], ...] | None,
) -> dict[str, object]:
    kind = "xlsx" if final_name.endswith(".xlsx") else "csv"
    payload: dict[str, object] = {
        "row_count": row_count,
        "format": kind,
        "output_path": final_name,
        "byte_size": byte_size,
    }
    if sheets is not None:
        payload["sheets"] = json.dumps(
            [{"name": name, "row_count": count} for name, count in sheets],
            separators=(",", ":"),
        )
    return payload


def _arm(connection: object, cursor: object, ctx: AttemptCtx) -> None:
    if isinstance(connection, sqlite3.Connection):
        _progress(connection, ctx)
        return
    if not apply_statement_timeout(connection, cursor, ctx.timeout_seconds):
        append_log(
            ctx.log_path,
            f"{_OPERATOR} continued without a statement timeout",
            level="WARN",
        )


def _progress(connection: sqlite3.Connection, ctx: AttemptCtx) -> None:
    started = time.monotonic()
    key = id(connection)
    _CAUSES[key] = ""

    def handler() -> int:
        if ctx.cancel.cancelled:
            _CAUSES[key] = "cancel"
            return 1
        if time.monotonic() - started >= ctx.timeout_seconds:
            _CAUSES[key] = "timeout"
            return 1
        return 0

    connection.set_progress_handler(handler, 10_000)


def _translate(connection: object, ctx: AttemptCtx, exc: Exception) -> Exception:
    if isinstance(exc, (_Cancelled, ExportRejected)):
        return exc
    cause = _CAUSES.get(id(connection), "")
    if ctx.cancel.cancelled or cause == "cancel":
        return _Cancelled()
    if cause == "timeout":
        return ExportRejected("timeout")
    if isinstance(exc, sqlite3.Error):
        return ExportRejected(str(exc))
    return exc


def _clear_progress(connection: object) -> None:
    _CAUSES.pop(id(connection), None)
    if isinstance(connection, sqlite3.Connection):
        connection.set_progress_handler(None, 0)


def _check_cancel(ctx: AttemptCtx) -> None:
    if ctx.cancel.cancelled:
        raise _Cancelled


def _cursor(connection: object) -> object:
    return connection.cursor()


def _partial(ctx: AttemptCtx, prefix: str | None, extension: str) -> Path:
    directory = run_directory(ctx.dag_id, ctx.run_id)
    return directory / f"{_final_name(prefix, ctx.attempt_id, extension)}.partial"


def _final_name(prefix: str | None, attempt_id: int, extension: str) -> str:
    if prefix is None:
        return f"export-{attempt_id}.{extension}"
    return f"{prefix}{attempt_id}.{extension}"


def _csv_field(cell: Cell) -> str:
    if isinstance(cell, CellText):
        return cell.text
    return _number_text(cell.value)


def _number_text(value: int | float) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    text = format(value, "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    if text in {"", "-", "-0"}:
        return "0"
    return text


def _integral_cell(value: int) -> Cell:
    if len(str(abs(value))) > 15:
        return CellText(str(value))
    return CellNumber(value)


def _attr(value: str) -> str:
    return escape(value, {'"': "&quot;"})


def _column(index: int) -> str:
    letters = []
    while index:
        index, remainder = divmod(index - 1, 26)
        letters.append(chr(65 + remainder))
    return "".join(reversed(letters))


def _source_ref(value: object) -> str:
    if isinstance(value, bool) or not isinstance(value, (str, int)) or str(value).strip() == "":
        raise ExportRejected("data_source is required")
    return str(value)


def _prefix(value: object, present: bool) -> str | None:
    if not present or value is None:
        return None
    if not isinstance(value, str):
        raise ExportRejected("filename prefix is invalid")
    if (
        value == ""
        or value in {".", ".."}
        or len(value) > 120
        or "/" in value
        or "\\" in value
        or "\x00" in value
    ):
        raise ExportRejected("filename prefix is invalid")
    return value


def _encoding(value: object, present: bool) -> Literal["utf-8-sig", "utf-8"]:
    if not present or value is None or value == "":
        return "utf-8-sig"
    if value == "utf-8-sig" or value == "utf-8":
        return value
    raise ExportRejected("encoding must be utf-8-sig or utf-8")


def _one_sql(value: object, missing: str) -> str:
    if not isinstance(value, str) or value.strip() == "":
        raise ExportRejected(missing)
    return single_result_statement(value)


def _sheets(raw: object, shown: object) -> tuple[XlsxSheet, ...]:
    if not isinstance(raw, list) or not raw:
        raise ExportRejected("sheets is required")
    visible = shown if isinstance(shown, list) and len(shown) == len(raw) else raw
    drafted: list[tuple[str, str, str]] = []
    for item, shown_item in zip(raw, visible, strict=True):
        if not isinstance(item, dict):
            raise ExportRejected("sheet is invalid")
        sql = _one_sql(item.get("sql"), "sheet sql is required")
        name = item.get("name", "")
        if name is None:
            name = ""
        if not isinstance(name, str):
            raise ExportRejected("sheet name is invalid")
        shown_sql = sql
        if isinstance(shown_item, dict) and isinstance(shown_item.get("sql"), str):
            shown_sql = shown_item["sql"]
        drafted.append((name, sql, shown_sql))
    if len(drafted) == 1 and drafted[0][0].strip() == "":
        names = ["Sheet1"]
    else:
        names = []
        for name, _sql, _shown in drafted:
            if name.strip() == "":
                raise ExportRejected("sheet name is required")
            names.append(name)
    checked = [_excel_name(name) for name in names]
    folded = [name.casefold() for name in checked]
    if len(set(folded)) != len(folded):
        raise ExportRejected("sheet name is duplicated")
    return tuple(
        XlsxSheet(name=name, sql=sql, shown_sql=shown_sql)
        for name, (_raw, sql, shown_sql) in zip(checked, drafted, strict=True)
    )


def _excel_name(name: str) -> str:
    if not 1 <= len(name) <= 31 or name[0] == "'" or name[-1] == "'":
        raise ExportRejected("sheet name is invalid")
    if any(char in _SHEET_BAD or ord(char) < 32 for char in name):
        raise ExportRejected("sheet name is invalid")
    return name


def _verb(sql: str) -> str:
    parts = sql.split(None, 1)
    if not parts:
        return ""
    letters: list[str] = []
    for char in parts[0]:
        if char.isalpha():
            letters.append(char)
        elif letters:
            break
    return "".join(letters).upper()


def _without_literals(sql: str) -> str:
    out: list[str] = []
    index = 0
    length = len(sql)
    while index < length:
        if sql.startswith("--", index):
            end = sql.find("\n", index)
            index = length if end < 0 else end
            continue
        if sql.startswith("/*", index):
            end = sql.find("*/", index + 2)
            index = length if end < 0 else end + 2
            continue
        quote = sql[index]
        if quote in {"'", '"'}:
            index += 1
            while index < length:
                if sql[index] == quote:
                    if index + 1 < length and sql[index + 1] == quote:
                        index += 2
                        continue
                    index += 1
                    break
                index += 1
            out.append(" ")
            continue
        out.append(quote)
        index += 1
    return "".join(out)


def _discard(path: Path | None) -> None:
    if path is not None and path.exists():
        path.unlink()


def _rollback(connection: object) -> None:
    rollback = getattr(connection, "rollback", None)
    if not callable(rollback):
        return
    try:
        rollback()
    except Exception:
        return


def _close(resource: object) -> None:
    close = getattr(resource, "close", None)
    if callable(close):
        try:
            close()
        except Exception:
            return
