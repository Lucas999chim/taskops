"""Execute SQL on a connection opened by ``app.services.credentials``.

This module does not read DataSource rows, ciphertext, or plaintext passwords.
Cancel interrupts the sqlite connection. That interrupt is best effort.
"""

from __future__ import annotations

import sqlite3
import time
from pathlib import Path

from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log
from app.services.operators.types import OperatorOutcome


def run_sql_execute(
    *,
    connection: sqlite3.Connection,
    sql: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float,
) -> OperatorOutcome:
    if not isinstance(sql, str) or sql.strip() == "":
        append_log(log_path, "sql_execute: sql is required")
        return OperatorOutcome("failed", "sql is required")
    statements = [part.strip() for part in sql.split(";") if part.strip()]
    if not statements:
        append_log(log_path, "sql_execute: sql is required")
        return OperatorOutcome("failed", "sql is required")
    append_log(log_path, sql.rstrip())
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
                append_log(log_path, "cancelled: sql interrupted")
                return OperatorOutcome("cancelled", "sql interrupted")
            cursor.execute(statement)
            _log_result(log_path, cursor)
        connection.commit()
    except sqlite3.OperationalError as exc:
        connection.rollback()
        if cancel.cancelled:
            append_log(log_path, "cancelled: sql interrupted")
            return OperatorOutcome("cancelled", "sql interrupted")
        if timed_out:
            append_log(log_path, "failed: sql timeout")
            return OperatorOutcome("failed", "timeout")
        append_log(log_path, f"failed: {exc}")
        return OperatorOutcome("failed", "sql failed")
    except sqlite3.Error as exc:
        connection.rollback()
        append_log(log_path, f"failed: {exc}")
        return OperatorOutcome("failed", "sql failed")
    finally:
        connection.set_progress_handler(None, 0)
    if cancel.cancelled:
        return OperatorOutcome("cancelled", "sql interrupted")
    append_log(log_path, "ok")
    return OperatorOutcome("success", "ok")


def _log_result(path: Path, cursor: sqlite3.Cursor) -> None:
    if cursor.description is None:
        append_log(path, f"rowcount {cursor.rowcount}")
        return
    rows = cursor.fetchmany(20)
    columns = [item[0] for item in cursor.description]
    append_log(path, "columns " + ", ".join(columns))
    for row in rows:
        append_log(path, "\t".join("" if value is None else str(value) for value in row))
    leftover = cursor.fetchmany(1)
    if leftover:
        append_log(path, "… more rows omitted")
