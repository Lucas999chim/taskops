"""Airflow-style SQLCheckOperator: one read-only query must pass.

``truthy`` (the default) requires a first row and every value in that row to be
truthy. ``row_exists`` requires at least one row. A query that fails the check
ends the attempt with ``retryable=False`` because re-running the same data
returns the same answer.

The first-row summary is always logged, before the pass/fail decision, so an
attempt log explains a failed check without a second query. On success an
``XCOM`` line carries ``passed``, ``check_mode``, and ``first_row`` (JSON) for
auditing; it is stored only when the node or DAG enables output.
"""

from __future__ import annotations

import json
from dataclasses import dataclass

from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    cancelled_message,
    failed_message,
    refused,
    running_message,
    started_message,
    truncate_log_text,
)
from app.services.operators.sql_readonly import (
    ReadonlySqlRejected,
    check_data_source,
    open_data_source,
    require_data_source,
    require_readonly_statement,
)
from app.services.operators.types import OperatorOutcome
from app.services.sql_driver import apply_statement_timeout
from app.services.xcom import XcomError, xcom_line

OPERATOR = "sql_check"
_CHECK_MODES = ("truthy", "row_exists")
CHECK_MODES = _CHECK_MODES


@dataclass(frozen=True)
class CheckRequest:
    data_source: str
    sql: str
    shown_sql: str
    check_mode: str


def parse_check(config: dict, visible: dict | None = None) -> CheckRequest:
    source = require_data_source(config)
    sql = require_readonly_statement(config.get("sql"), noun="a SQL check")
    mode = config.get("check_mode", "truthy")
    if mode not in _CHECK_MODES:
        raise ReadonlySqlRejected("check_mode must be truthy or row_exists")
    shown = sql
    if isinstance(visible, dict) and isinstance(visible.get("sql"), str):
        masked = visible["sql"].strip()
        if masked:
            shown = masked
    return CheckRequest(data_source=source, sql=sql, shown_sql=shown, check_mode=mode)


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        request = parse_check(ctx.config, ctx.visible)
    except ReadonlySqlRejected as exc:
        return refused(ctx.log_path, OPERATOR, exc.reason)
    try:
        connection = open_data_source(request.data_source)
    except ReadonlySqlRejected as exc:
        return refused(ctx.log_path, OPERATOR, exc.reason)
    append_log(ctx.log_path, started_message(OPERATOR), level="INFO")
    ctx.cancel.bind_sql(connection)
    try:
        return _run_check(connection, request, ctx)
    finally:
        _rollback(connection)
        _close(connection)


def _run_check(connection: object, request: CheckRequest, ctx: AttemptCtx) -> OperatorOutcome:
    cursor = connection.cursor()
    try:
        if not apply_statement_timeout(connection, cursor, ctx.timeout_seconds):
            append_log(
                ctx.log_path,
                f"{OPERATOR} continued without a statement timeout",
                level="WARN",
            )
        if ctx.cancel.cancelled:
            return _cancel(ctx)
        append_log(
            ctx.log_path,
            running_message(OPERATOR, request.shown_sql),
            level="INFO",
        )
        cursor.execute(request.sql)
        if ctx.cancel.cancelled:
            return _cancel(ctx)
        description = cursor.description
        if description is None:
            return _fail(ctx, "query did not return a result set")
        names = [str(column[0]) if column[0] is not None else "" for column in description]
        row = cursor.fetchone()
        if row is None:
            return _fail(ctx, "query returned no rows")
        append_log(ctx.log_path, f"{OPERATOR} first row: {_row_summary(names, row)}", level="INFO")
        if request.check_mode == "truthy":
            false_columns = [
                name or f"column {index}"
                for index, (name, value) in enumerate(zip(names, row, strict=True), start=1)
                if not value
            ]
            if false_columns:
                return _fail(ctx, "false values in: " + ", ".join(false_columns))
        _publish_xcom(ctx, request, names, row)
        append_log(ctx.log_path, f"{OPERATOR} check passed: {request.check_mode}", level="INFO")
        return OperatorOutcome("success", "completed")
    except Exception as exc:
        if ctx.cancel.cancelled:
            return _cancel(ctx)
        reason = str(exc).splitlines()[0].strip() if str(exc).strip() else "sql failed"
        append_log(ctx.log_path, failed_message(OPERATOR, reason), level="ERROR")
        return OperatorOutcome("failed", reason)
    finally:
        _close(cursor)


def _publish_xcom(
    ctx: AttemptCtx,
    request: CheckRequest,
    names: list[str],
    row: tuple,
) -> None:
    payload = {
        "passed": True,
        "check_mode": request.check_mode,
        "first_row": json.dumps(
            dict(zip(names, row, strict=True)),
            default=str,
            ensure_ascii=False,
            separators=(",", ":"),
        ),
    }
    try:
        append_log(ctx.log_path, xcom_line(payload), level="INFO")
    except XcomError as exc:
        append_log(ctx.log_path, f"{OPERATOR} xcom skipped: {exc.reason}", level="WARN")


def _row_summary(names: list[str], row: tuple) -> str:
    values = []
    for name, value in zip(names, row, strict=True):
        values.append(f"{name}={value!r}")
    return truncate_log_text(", ".join(values))


def _fail(ctx: AttemptCtx, reason: str) -> OperatorOutcome:
    append_log(ctx.log_path, failed_message(OPERATOR, reason), level="ERROR")
    return OperatorOutcome("failed", reason, retryable=False)


def _cancel(ctx: AttemptCtx) -> OperatorOutcome:
    append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
    return OperatorOutcome("cancelled", "sql interrupted")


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


def check(config: dict, _env: CheckEnv) -> str | None:
    try:
        request = parse_check(config)
    except ReadonlySqlRejected as exc:
        return f"{OPERATOR}: {exc.reason}"
    problem = check_data_source(request.data_source)
    if problem:
        return f"{OPERATOR}: {problem}"
    return None
