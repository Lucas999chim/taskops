"""Execute SQL on a connection opened by ``app.services.credentials``.

``execute`` asks credentials to open the connection. This module does not
read DataSource rows, ciphertext, or plaintext passwords.
Cancel uses a driver statement timeout and, when the connection has
``cancel()``, that call. Both are best effort.

The advanced options keep the old default behavior:

* ``fetch_mode=none`` publishes nothing. ``scalar`` publishes the first column
  of the last result set as ``scalar``; ``first_row`` publishes that row as a
  JSON object under ``first_row``. An empty result or a result set that cannot
  fit the XCom limits is logged and does not fail the statement.
* ``allow_multi_statement=false`` keeps the single-statement guard. When true,
  every scanned statement runs in order in one transaction and any error rolls
  the whole batch back.
* ``autocommit=false`` keeps the normal commit. When true, the connection is
  switched to autocommit before the first statement for DDL such as ``VACUUM``
  or ``CREATE INDEX CONCURRENTLY``, then restored before the connection closes.
"""

from __future__ import annotations

import json
from datetime import date, datetime
from decimal import Decimal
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
from app.services.sql_driver import SqlDriverError, apply_statement_timeout
from app.services.sql_statement import SqlStatementError, split_statements
from app.services.xcom import XcomError, xcom_line

_FETCH_MODES = ("none", "scalar", "first_row")


def run_sql_execute(
    *,
    connection: object,
    sql: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float | None,
    shown: str | None = None,
    fetch_mode: str = "none",
    allow_multi_statement: bool = False,
    autocommit: bool = False,
) -> OperatorOutcome:
    append_log(log_path, started_message("sql_execute"), level="INFO")
    if not isinstance(sql, str) or sql.strip() == "":
        return _fail(log_path, "sql is required", "sql is required")
    try:
        parsed = split_statements(sql)
    except SqlStatementError as exc:
        return _fail(log_path, exc.reason, "sql rejected")
    if not parsed:
        return _fail(log_path, "sql is required", "sql is required")
    if len(parsed) > 1 and not allow_multi_statement:
        return _fail(
            log_path,
            "sql_execute accepts a single statement",
            "sql rejected",
        )
    if fetch_mode not in _FETCH_MODES:
        return _fail(
            log_path,
            "fetch_mode must be none, scalar, or first_row",
            "sql rejected",
            retryable=False,
        )
    if allow_multi_statement and autocommit:
        return _fail(
            log_path,
            "allow_multi_statement and autocommit cannot both be enabled",
            "sql rejected",
            retryable=False,
        )
    if allow_multi_statement:
        statements = parsed
        visible = _visible_statements(parsed, shown)
    else:
        statements = [parsed[0]]
        visible = [_visible_statement(parsed[0], shown)]
    return _run_dbapi(
        connection,
        statements,
        visible,
        log_path=log_path,
        cancel=cancel,
        timeout_seconds=timeout_seconds,
        fetch_mode=fetch_mode,
        autocommit=autocommit,
    )


def _visible_statement(statement: str, masked_sql: str | None) -> str:
    """Use the masked text when it is a single statement, else the real one."""
    if masked_sql is None:
        return statement
    try:
        masked = split_statements(masked_sql)
    except SqlStatementError:
        return masked_sql.strip()
    if len(masked) == 1:
        return masked[0]
    return masked_sql.strip()


def _visible_statements(statements: list[str], masked_sql: str | None) -> list[str]:
    """Masked text for each statement, falling back to the real text.

    A masked batch that does not split into the same number of statements is
    still shown as one masked line per statement, so a sensitive input never
    appears in the log.
    """
    if masked_sql is None:
        return list(statements)
    try:
        masked = split_statements(masked_sql)
    except SqlStatementError:
        return [masked_sql.strip() for _ in statements]
    if len(masked) == len(statements):
        return masked
    return [masked_sql.strip() for _ in statements]


def _run_dbapi(
    connection: object,
    statements: list[str],
    visible: list[str],
    *,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float | None,
    fetch_mode: str = "none",
    autocommit: bool = False,
) -> OperatorOutcome:
    cancel.bind_sql(connection)
    previous_autocommit: bool | None = None
    switched_autocommit = False
    if autocommit:
        previous_autocommit = _autocommit_state(connection)
        if not _set_autocommit(connection, True):
            return _fail(
                log_path,
                "autocommit is not supported by this driver",
                "sql rejected",
            )
        switched_autocommit = True
    cursor = connection.cursor()
    try:
        if not apply_statement_timeout(connection, cursor, timeout_seconds):
            append_log(log_path, "sql_execute continued without a statement timeout", level="WARN")
        last_result: tuple[list[str], tuple | None] | None = None
        for statement, logged in zip(statements, visible, strict=True):
            if cancel.cancelled:
                if not autocommit:
                    _rollback(connection)
                return _cancel(log_path)
            append_log(log_path, running_message("sql_execute", logged), level="INFO")
            cursor.execute(statement)
            result = _log_result(log_path, cursor, logged, keep_first=fetch_mode != "none")
            if result is not None:
                last_result = result
        if fetch_mode != "none":
            _publish_fetch(log_path, fetch_mode, last_result)
        if not autocommit:
            connection.commit()
    except Exception as exc:
        if not autocommit:
            _rollback(connection)
        if cancel.cancelled:
            return _cancel(log_path)
        return _fail(log_path, str(exc), "sql failed")
    finally:
        cursor.close()
        if switched_autocommit and previous_autocommit is False:
            _set_autocommit(connection, False)
    if cancel.cancelled:
        return _cancel(log_path)
    return OperatorOutcome("success", "completed")


def _rollback(connection: object) -> None:
    try:
        connection.rollback()
    except Exception:
        return


def _autocommit_state(connection: object) -> bool | None:
    """Best-effort read of the connection's autocommit flag."""
    attr = getattr(connection, "autocommit", None)
    if callable(attr):
        getter = getattr(connection, "get_autocommit", None)
        if callable(getter):
            try:
                return bool(getter())
            except Exception:
                return None
        return None
    if isinstance(attr, bool):
        return attr
    return None


def _set_autocommit(connection: object, enabled: bool) -> bool:
    """Set autocommit through the psycopg/oracledb property or PyMySQL method."""
    attr = getattr(connection, "autocommit", None)
    try:
        if callable(attr):
            attr(enabled)
            return True
        if attr is not None or hasattr(connection, "autocommit"):
            setattr(connection, "autocommit", enabled)
            return True
    except Exception:
        return False
    return False


# Count in batches and discard each batch. A large SELECT is not copied into
# the attempt log.
_COUNT_BATCH = 256


_DML = frozenset({"INSERT", "UPDATE", "DELETE"})


def _log_result(
    path: Path,
    cursor: Any,
    statement: str,
    *,
    keep_first: bool = False,
) -> tuple[list[str], tuple | None] | None:
    """One result line. Count only, or completed when the driver has no count.

    With ``keep_first`` a result set returns its column names and first row so
    the caller can publish a deterministic XCom value after the batch.
    """
    verb = statement_verb(statement)
    if cursor.description is not None:
        names = [str(column[0]) if column[0] is not None else "" for column in cursor.description]
        first: tuple | None = None
        total = 0
        while True:
            batch = cursor.fetchmany(_COUNT_BATCH)
            if not batch:
                break
            if first is None:
                first = batch[0]
            total += len(batch)
        append_log(path, f"{verb} returned {_rows_noun(total)}", level="INFO")
        return (names, first) if keep_first else None
    count = cursor.rowcount
    if verb in _DML and isinstance(count, int) and count >= 0:
        append_log(path, f"{verb} affected {_rows_noun(count)}", level="INFO")
        return None
    append_log(path, f"{verb} completed", level="INFO")
    return None


def _publish_fetch(
    path: Path,
    fetch_mode: str,
    result: tuple[list[str], tuple | None] | None,
) -> None:
    """Publish the last result set, or log why there is nothing to publish."""
    if result is None:
        append_log(
            path,
            f"fetch_mode {fetch_mode}: no result set; no xcom published",
            level="WARN",
        )
        return
    names, row = result
    if row is None:
        append_log(
            path,
            f"fetch_mode {fetch_mode}: query returned no rows; no xcom published",
            level="WARN",
        )
        return
    if fetch_mode == "scalar":
        value = _scalar_value(row[0])
        if value is None:
            append_log(
                path,
                "fetch_mode scalar: first column is null; no xcom published",
                level="WARN",
            )
            return
        payload: dict[str, object] = {"scalar": value}
    else:
        payload = {
            "first_row": json.dumps(
                dict(zip(names, row, strict=True)),
                default=str,
                ensure_ascii=False,
                separators=(",", ":"),
            )
        }
    try:
        append_log(path, xcom_line(payload), level="INFO")
    except XcomError as exc:
        append_log(path, f"fetch_mode {fetch_mode}: xcom skipped: {exc.reason}", level="WARN")


def _scalar_value(value: object) -> object | None:
    """A scalar XCom value, or None when the cell has no scalar form."""
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return value if value == value and value not in (float("inf"), float("-inf")) else str(value)
    if isinstance(value, Decimal):
        if not value.is_finite():
            return str(value)
        if value == value.to_integral_value():
            return int(value)
        return float(value)
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, str):
        return value
    return str(value)


def _fail(
    log_path: Path,
    reason: str,
    outcome: str,
    *,
    retryable: bool = True,
) -> OperatorOutcome:
    append_log(log_path, failed_message("sql_execute", reason), level="ERROR")
    return OperatorOutcome("failed", outcome, retryable=retryable)


def _cancel(log_path: Path) -> OperatorOutcome:
    append_log(log_path, cancelled_message("sql_execute"), level="WARN")
    return OperatorOutcome("cancelled", "sql interrupted")


def _rows_noun(count: int) -> str:
    noun = "row" if count == 1 else "rows"
    return f"{count} {noun}"


class SqlExecuteRejected(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def _fetch_mode(config: dict) -> str:
    value = config.get("fetch_mode", "none")
    if value is None:
        return "none"
    if value not in _FETCH_MODES:
        raise SqlExecuteRejected("fetch_mode must be none, scalar, or first_row")
    return value


def _bool_option(config: dict, key: str) -> bool:
    value = config.get(key, False)
    if value is None:
        return False
    if not isinstance(value, bool):
        raise SqlExecuteRejected(f"{key} must be a boolean")
    return value


def _options(config: dict) -> tuple[str, bool, bool]:
    """Validated advanced options: fetch mode, multi-statement, autocommit.

    Autocommit and multi-statement are mutually exclusive: the former commits
    each statement, so the latter's one-transaction rollback guarantee cannot
    hold. Rejecting the pair keeps that guarantee unambiguous.
    """
    fetch_mode = _fetch_mode(config)
    allow_multi_statement = _bool_option(config, "allow_multi_statement")
    autocommit = _bool_option(config, "autocommit")
    if allow_multi_statement and autocommit:
        raise SqlExecuteRejected(
            "allow_multi_statement and autocommit cannot both be enabled"
        )
    return fetch_mode, allow_multi_statement, autocommit


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    ref = ctx.config.get("data_source")
    if isinstance(ref, bool) or not isinstance(ref, (str, int)):
        return refused(ctx.log_path, "sql_execute", "data_source is required")
    try:
        fetch_mode, allow_multi_statement, autocommit = _options(ctx.config)
    except SqlExecuteRejected as exc:
        return refused(ctx.log_path, "sql_execute", exc.reason)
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
            fetch_mode=fetch_mode,
            allow_multi_statement=allow_multi_statement,
            autocommit=autocommit,
        )
    finally:
        connection.close()


def check(config: dict, _env: CheckEnv) -> str | None:
    try:
        allow_multi_statement = _options(config)[1]
    except SqlExecuteRejected as exc:
        return f"sql_execute: {exc.reason}"
    problem = _sql_connection(config)
    if problem:
        return problem
    sql = config.get("sql")
    if not isinstance(sql, str) or not sql.strip():
        return "sql_execute: sql is required"
    try:
        parsed = split_statements(sql)
    except SqlStatementError as exc:
        return f"sql_execute: {exc.reason}"
    if not parsed:
        return "sql_execute: sql is required"
    if len(parsed) > 1 and not allow_multi_statement:
        return "sql_execute accepts a single statement"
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
