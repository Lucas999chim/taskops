"""Execute SQL on a connection opened by ``app.services.credentials``.

``execute`` asks credentials to open the connection. This module does not
read DataSource rows, ciphertext, or plaintext passwords.
Cancel interrupts a sqlite connection. MySQL, PostgreSQL, and Oracle use a
driver statement timeout and, when the connection has ``cancel()``, that call.
Both are best effort.
"""

from __future__ import annotations

import sqlite3
import time
from pathlib import Path
from typing import Any

from app.database import get_session_factory
from app.services import credentials
from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv, text_field
from app.services.operators.log_text import (
    cancelled_message,
    failed_message,
    refused,
    running_message,
    started_message,
    statement_verb,
)
from app.services.operators.types import OperatorOutcome
from app.services.sql_driver import SqlDriverError


def run_sql_execute(
    *,
    connection: sqlite3.Connection | object,
    sql: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float,
    shown: str | None = None,
) -> OperatorOutcome:
    append_log(log_path, started_message("sql_execute"), level="INFO")
    if not isinstance(sql, str) or sql.strip() == "":
        return _fail(log_path, "sql is required", "sql is required")
    statements = [part.strip() for part in sql.split(";") if part.strip()]
    if not statements:
        return _fail(log_path, "sql is required", "sql is required")
    visible = _visible_statements(statements, shown)
    if isinstance(connection, sqlite3.Connection):
        return _run_sqlite(
            connection,
            statements,
            visible,
            log_path=log_path,
            cancel=cancel,
            timeout_seconds=timeout_seconds,
        )
    return _run_dbapi(
        connection,
        statements,
        visible,
        log_path=log_path,
        cancel=cancel,
        timeout_seconds=timeout_seconds,
    )


def _visible_statements(statements: list[str], masked_sql: str | None) -> list[str]:
    if masked_sql is None:
        return statements
    parts = [part.strip() for part in masked_sql.split(";") if part.strip()]
    return [parts[index] if index < len(parts) else "***" for index, _statement in enumerate(statements)]


def _run_sqlite(
    connection: sqlite3.Connection,
    statements: list[str],
    visible: list[str],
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
        for statement, logged in zip(statements, visible, strict=True):
            if cancel.cancelled:
                connection.rollback()
                return _cancel(log_path)
            append_log(log_path, running_message("sql_execute", logged), level="INFO")
            cursor.execute(statement)
            _log_result(log_path, cursor, logged)
        connection.commit()
    except sqlite3.OperationalError as exc:
        connection.rollback()
        if cancel.cancelled:
            return _cancel(log_path)
        if timed_out:
            return _fail(log_path, "timeout", "timeout")
        return _fail(log_path, str(exc), "sql failed")
    except sqlite3.Error as exc:
        connection.rollback()
        return _fail(log_path, str(exc), "sql failed")
    finally:
        connection.set_progress_handler(None, 0)
    if cancel.cancelled:
        return _cancel(log_path)
    return OperatorOutcome("success", "completed")


def _run_dbapi(
    connection: object,
    statements: list[str],
    visible: list[str],
    *,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float,
) -> OperatorOutcome:
    cancel.bind_sql(connection)
    cursor = connection.cursor()
    try:
        _apply_statement_timeout(connection, cursor, timeout_seconds, log_path)
        for statement, logged in zip(statements, visible, strict=True):
            if cancel.cancelled:
                _rollback(connection)
                return _cancel(log_path)
            append_log(log_path, running_message("sql_execute", logged), level="INFO")
            cursor.execute(statement)
            _log_result(log_path, cursor, logged)
        connection.commit()
    except Exception as exc:
        _rollback(connection)
        if cancel.cancelled:
            return _cancel(log_path)
        return _fail(log_path, str(exc), "sql failed")
    finally:
        cursor.close()
    if cancel.cancelled:
        return _cancel(log_path)
    return OperatorOutcome("success", "completed")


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
        append_log(log_path, "sql_execute continued without a statement timeout", level="WARN")


def _rollback(connection: object) -> None:
    try:
        connection.rollback()
    except Exception:
        return


# Count in batches and discard each batch. A large SELECT is not copied into
# the attempt log.
_COUNT_BATCH = 256


_DML = frozenset({"INSERT", "UPDATE", "DELETE"})


def _log_result(path: Path, cursor: Any, statement: str) -> None:
    """One result line. Count only, or completed when the driver has no count."""
    verb = statement_verb(statement)
    if cursor.description is not None:
        append_log(path, f"{verb} returned {_rows_noun(_count_rows(cursor))}", level="INFO")
        return
    count = cursor.rowcount
    if verb in _DML and isinstance(count, int) and count >= 0:
        append_log(path, f"{verb} affected {_rows_noun(count)}", level="INFO")
        return
    append_log(path, f"{verb} completed", level="INFO")


def _fail(log_path: Path, reason: str, outcome: str) -> OperatorOutcome:
    append_log(log_path, failed_message("sql_execute", reason), level="ERROR")
    return OperatorOutcome("failed", outcome)


def _cancel(log_path: Path) -> OperatorOutcome:
    append_log(log_path, cancelled_message("sql_execute"), level="WARN")
    return OperatorOutcome("cancelled", "sql interrupted")


def _count_rows(cursor: Any) -> int:
    total = 0
    while True:
        batch = cursor.fetchmany(_COUNT_BATCH)
        if not batch:
            return total
        total += len(batch)


def _rows_noun(count: int) -> str:
    noun = "row" if count == 1 else "rows"
    return f"{count} {noun}"


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    ref = ctx.config.get("data_source")
    if isinstance(ref, bool) or not isinstance(ref, (str, int)):
        return refused(ctx.log_path, "sql_execute", "data_source is required")
    try:
        with get_session_factory()() as session:
            connection = credentials.open_sql_connection(session, ref)
    except credentials.DataSourceNotFound:
        return refused(ctx.log_path, "sql_execute", "data source not found")
    except SqlDriverError as exc:
        return refused(ctx.log_path, "sql_execute", str(exc))
    except credentials.CredentialError:
        return refused(ctx.log_path, "sql_execute", "credential decrypt failed")
    try:
        return run_sql_execute(
            connection=connection,
            sql=ctx.config.get("sql", ""),
            log_path=ctx.log_path,
            cancel=ctx.cancel,
            timeout_seconds=ctx.timeout_seconds,
            shown=text_field(ctx.visible, "sql"),
        )
    finally:
        connection.close()


def check(config: dict, _env: CheckEnv) -> str | None:
    problem = _sql_connection(config)
    if problem:
        return problem
    sql = config.get("sql")
    if not isinstance(sql, str) or not any(part.strip() for part in sql.split(";")):
        return "sql_execute: sql is required"
    return None


def _sql_connection(config: dict) -> str | None:
    ref = config.get("data_source")
    if isinstance(ref, bool) or not isinstance(ref, (str, int)):
        return "sql_execute: data_source is required"
    try:
        with get_session_factory()() as session:
            credentials.resolve_data_source(session, ref)
    except credentials.DataSourceNotFound:
        return "sql_execute: data source not found"
    except SqlDriverError as exc:
        return f"sql_execute: {exc}"
    except credentials.CredentialError:
        return "sql_execute: credential decrypt failed"
    return None
