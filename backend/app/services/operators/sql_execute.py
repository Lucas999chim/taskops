"""Execute SQL on a connection opened by ``app.services.credentials``.

This module does not read DataSource rows, ciphertext, or plaintext passwords.
Cancel interrupts a sqlite connection. MySQL, PostgreSQL, and Oracle use a
driver statement timeout and, when the connection has ``cancel()``, that call.
Both are best effort.
"""

from __future__ import annotations

import sqlite3
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log
from app.services.operators.types import OperatorOutcome


def run_sql_execute(
    *,
    connection: sqlite3.Connection | object,
    sql: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float,
) -> OperatorOutcome:
    if not isinstance(sql, str) or sql.strip() == "":
        append_log(log_path, "sql_execute: sql is required", level="ERROR")
        return OperatorOutcome("failed", "sql is required")
    statements = [part.strip() for part in sql.split(";") if part.strip()]
    if not statements:
        append_log(log_path, "sql_execute: sql is required", level="ERROR")
        return OperatorOutcome("failed", "sql is required")
    append_log(log_path, sql.rstrip(), level="INFO")
    if isinstance(connection, sqlite3.Connection):
        return _run_sqlite(
            connection,
            statements,
            log_path=log_path,
            cancel=cancel,
            timeout_seconds=timeout_seconds,
        )
    return _run_dbapi(
        connection,
        statements,
        log_path=log_path,
        cancel=cancel,
        timeout_seconds=timeout_seconds,
    )


def _run_sqlite(
    connection: sqlite3.Connection,
    statements: list[str],
    *,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float,
) -> OperatorOutcome:
    cancel.bind_sql(connection)
    started = time.monotonic()
    timed_out = False

    def _progress() -> int:
        nonlocal timed_out
        if cancel.cancelled:
            return 1
        if time.monotonic() - started >= timeout_seconds:
            timed_out = True
            return 1
        return 0

    connection.set_progress_handler(_progress, 10_000)
    cursor = connection.cursor()
    try:
        for statement in statements:
            if cancel.cancelled:
                connection.rollback()
                append_log(log_path, "cancelled: sql interrupted", level="WARN")
                return OperatorOutcome("cancelled", "sql interrupted")
            cursor.execute(statement)
            _log_result(log_path, cursor)
        connection.commit()
    except sqlite3.OperationalError as exc:
        connection.rollback()
        if cancel.cancelled:
            append_log(log_path, "cancelled: sql interrupted", level="WARN")
            return OperatorOutcome("cancelled", "sql interrupted")
        if timed_out:
            append_log(log_path, "failed: sql timeout", level="ERROR")
            return OperatorOutcome("failed", "timeout")
        append_log(log_path, f"failed: {exc}", level="ERROR")
        return OperatorOutcome("failed", "sql failed")
    except sqlite3.Error as exc:
        connection.rollback()
        append_log(log_path, f"failed: {exc}", level="ERROR")
        return OperatorOutcome("failed", "sql failed")
    finally:
        connection.set_progress_handler(None, 0)
    if cancel.cancelled:
        return OperatorOutcome("cancelled", "sql interrupted")
    append_log(log_path, "ok", level="INFO")
    return OperatorOutcome("success", "ok")


def _run_dbapi(
    connection: object,
    statements: list[str],
    *,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float,
) -> OperatorOutcome:
    cancel.bind_sql(connection)
    cursor = connection.cursor()
    try:
        _apply_statement_timeout(connection, cursor, timeout_seconds, log_path)
        for statement in statements:
            if cancel.cancelled:
                _rollback(connection)
                append_log(log_path, "cancelled: sql interrupted", level="WARN")
                return OperatorOutcome("cancelled", "sql interrupted")
            cursor.execute(statement)
            _log_result(log_path, cursor)
        connection.commit()
    except Exception as exc:
        _rollback(connection)
        if cancel.cancelled:
            append_log(log_path, "cancelled: sql interrupted", level="WARN")
            return OperatorOutcome("cancelled", "sql interrupted")
        append_log(log_path, f"failed: {exc}", level="ERROR")
        return OperatorOutcome("failed", "sql failed")
    finally:
        cursor.close()
    if cancel.cancelled:
        return OperatorOutcome("cancelled", "sql interrupted")
    append_log(log_path, "ok", level="INFO")
    return OperatorOutcome("success", "ok")


def _apply_statement_timeout(connection: object, cursor: object, timeout_seconds: float, log_path: Path) -> None:
    """Best-effort query timeout. sqlite uses its progress handler instead."""
    milliseconds = int(timeout_seconds * 1000)
    if milliseconds < 1:
        milliseconds = 1
    if milliseconds > 2_147_483_647:
        milliseconds = 2_147_483_647
    module = type(connection).__module__
    try:
        if module.startswith("pymysql"):
            cursor.execute(f"SET SESSION max_execution_time = {milliseconds}")
            return
        if module.startswith("psycopg"):
            cursor.execute("SELECT set_config('statement_timeout', %s, false)", (str(milliseconds),))
            return
        if module.startswith("oracledb"):
            connection.call_timeout = milliseconds
    except Exception:
        append_log(log_path, "sql_execute: statement timeout was not applied", level="WARN")


def _rollback(connection: object) -> None:
    try:
        connection.rollback()
    except Exception:
        return


_MAX_CELL = 64
_SAMPLE_ROWS = 20


def format_sql_table(columns: Sequence[object], rows: Sequence[Sequence[object]]) -> str:
    """Render a SELECT sample as a monospace text table.

    Cells stay on one line. ``None`` is ``NULL``. A very long cell is cut so
    the row remains readable. This is not a spreadsheet.
    """
    headers = [_header(name, index) for index, name in enumerate(columns)]
    if not headers:
        return "(no columns)"
    body = [_cells(row, len(headers)) for row in rows]
    widths = [len(header) for header in headers]
    for line in body:
        for index, cell in enumerate(line):
            widths[index] = max(widths[index], len(cell))

    def rule() -> str:
        return "+" + "+".join("-" * (width + 2) for width in widths) + "+"

    def render(cells: Sequence[str]) -> str:
        return "| " + " | ".join(cell.ljust(widths[index]) for index, cell in enumerate(cells)) + " |"

    lines = [rule(), render(headers), rule()]
    lines.extend(render(line) for line in body)
    lines.append(rule())
    return "\n".join(lines)


def _log_result(path: Path, cursor: Any) -> None:
    if cursor.description is None:
        count = cursor.rowcount
        if isinstance(count, int) and count >= 0:
            noun = "row" if count == 1 else "rows"
            append_log(path, f"{count} {noun} affected", level="INFO")
        else:
            append_log(path, "statement completed", level="INFO")
        return
    rows = [tuple(row) for row in cursor.fetchmany(_SAMPLE_ROWS)]
    columns = [item[0] for item in cursor.description]
    truncated = bool(cursor.fetchmany(1))
    append_log(path, format_sql_table(columns, rows), level="INFO")
    shown = len(rows)
    if truncated:
        append_log(path, f"{shown} rows shown; more omitted", level="WARN")
        return
    if shown == 1:
        append_log(path, "1 row", level="INFO")
        return
    append_log(path, f"{shown} rows", level="INFO")


def _header(name: object, index: int) -> str:
    if name is None:
        return f"column{index + 1}"
    text = _cell(name)
    if text.strip() == "":
        return f"column{index + 1}"
    return text


def _cells(row: Sequence[object], width: int) -> list[str]:
    cells = [_cell(value) for value in row]
    if len(cells) < width:
        cells.extend([""] * (width - len(cells)))
    elif len(cells) > width:
        del cells[width:]
    return cells


def _cell(value: object) -> str:
    if value is None:
        return "NULL"
    text = str(value).replace("\r\n", " ").replace("\n", " ").replace("\r", " ").replace("\t", " ")
    if len(text) > _MAX_CELL:
        return text[: _MAX_CELL - 1] + "…"
    return text
