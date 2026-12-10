"""Airflow-style BranchSQLOperator with a direct-downstream extension.

``boolean`` (the default) matches the comparison ``branch`` contract: the query
must return at least one row, its first column is parsed as an Airflow-style
boolean, and the matching outgoing edge labeled ``true`` or ``false`` is
walked.

``node_id`` matches ``python_branch``: every returned first-column value must
be a string that names a direct downstream node. Duplicates keep their first
position, no rows skip every child, and an unknown id fails the attempt.

Both modes run one read-only statement through the same guard as
``sql_export``. A malformed result is deterministic, so it ends the attempt
with ``retryable=False``; a driver or SQL error keeps the normal retry policy.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from decimal import Decimal

from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    cancelled_message,
    failed_message,
    refused,
    running_message,
    started_message,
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

OPERATOR = "sql_branch"
_MODES = ("boolean", "node_id")
_BATCH = 256
_TRUE = frozenset({"1", "true", "t", "yes", "y", "on"})
_FALSE = frozenset({"0", "false", "f", "no", "n", "off"})


@dataclass(frozen=True)
class BranchRequest:
    data_source: str
    sql: str
    shown_sql: str
    mode: str


def parse_branch(config: dict, visible: dict | None = None) -> BranchRequest:
    source = require_data_source(config)
    sql = require_readonly_statement(config.get("sql"), noun="a SQL branch")
    mode = config.get("mode", "boolean")
    if mode not in _MODES:
        raise ReadonlySqlRejected("mode must be boolean or node_id")
    shown = sql
    if isinstance(visible, dict) and isinstance(visible.get("sql"), str):
        masked = visible["sql"].strip()
        if masked:
            shown = masked
    return BranchRequest(data_source=source, sql=sql, shown_sql=shown, mode=mode)


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        request = parse_branch(ctx.config, ctx.visible)
    except ReadonlySqlRejected as exc:
        return refused(ctx.log_path, OPERATOR, exc.reason)
    if request.mode == "boolean" and not _two_labels(ctx.outgoing):
        return refused(
            ctx.log_path,
            OPERATOR,
            "outgoing edges must be labeled true and false",
        )
    try:
        connection = open_data_source(request.data_source)
    except ReadonlySqlRejected as exc:
        return refused(ctx.log_path, OPERATOR, exc.reason)
    append_log(ctx.log_path, started_message(OPERATOR), level="INFO")
    ctx.cancel.bind_sql(connection)
    try:
        if request.mode == "boolean":
            return _run_boolean(connection, request, ctx)
        return _run_node_ids(connection, request, ctx)
    finally:
        _rollback(connection)
        _close(connection)


def _run_boolean(connection: object, request: BranchRequest, ctx: AttemptCtx) -> OperatorOutcome:
    cursor = connection.cursor()
    try:
        if not _arm(connection, cursor, ctx):
            return _cancel(ctx)
        append_log(ctx.log_path, running_message(OPERATOR, request.shown_sql), level="INFO")
        cursor.execute(request.sql)
        if ctx.cancel.cancelled:
            return _cancel(ctx)
        if cursor.description is None:
            return _fail(ctx, "query did not return a result set")
        row = cursor.fetchone()
        if row is None:
            return _fail(ctx, "query returned no rows")
        try:
            selected = _as_bool(row[0])
        except ValueError:
            return _fail(ctx, f"cannot parse {row[0]!r} as boolean")
        taken = "true" if selected else "false"
        append_log(ctx.log_path, f"{OPERATOR} selected {taken}", level="INFO")
        return OperatorOutcome("success", f"selected {taken}", selected_edge=taken)
    except Exception as exc:
        if ctx.cancel.cancelled:
            return _cancel(ctx)
        return _sql_failure(ctx, exc)
    finally:
        _close(cursor)


def _run_node_ids(connection: object, request: BranchRequest, ctx: AttemptCtx) -> OperatorOutcome:
    cursor = connection.cursor()
    try:
        if not _arm(connection, cursor, ctx):
            return _cancel(ctx)
        append_log(ctx.log_path, running_message(OPERATOR, request.shown_sql), level="INFO")
        cursor.execute(request.sql)
        if ctx.cancel.cancelled:
            return _cancel(ctx)
        if cursor.description is None:
            return _fail(ctx, "query did not return a result set")
        allowed = set(ctx.downstream)
        selected: list[str] = []
        while True:
            if ctx.cancel.cancelled:
                return _cancel(ctx)
            batch = cursor.fetchmany(_BATCH)
            if not batch:
                break
            for row in batch:
                value = row[0]
                if not isinstance(value, str):
                    return _fail(ctx, f"node id must be text: {value!r}")
                if value not in allowed:
                    return _fail(ctx, f"unknown downstream node id: {value}")
                if value not in selected:
                    selected.append(value)
        append_log(
            ctx.log_path,
            f"{OPERATOR} selected {json.dumps(selected, ensure_ascii=False)}",
            level="INFO",
        )
        return OperatorOutcome(
            "success",
            "selected " + (",".join(selected) if selected else "none"),
            selected_downstream=tuple(selected),
        )
    except Exception as exc:
        if ctx.cancel.cancelled:
            return _cancel(ctx)
        return _sql_failure(ctx, exc)
    finally:
        _close(cursor)


def _arm(connection: object, cursor: object, ctx: AttemptCtx) -> bool:
    if not apply_statement_timeout(connection, cursor, ctx.timeout_seconds):
        append_log(
            ctx.log_path,
            f"{OPERATOR} continued without a statement timeout",
            level="WARN",
        )
    return not ctx.cancel.cancelled


def _as_bool(value: object) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        if value in (0, 1):
            return bool(value)
        raise ValueError("not a boolean")
    if isinstance(value, Decimal):
        if value == Decimal(0):
            return False
        if value == Decimal(1):
            return True
        raise ValueError("not a boolean")
    if isinstance(value, float):
        if value == 0.0:
            return False
        if value == 1.0:
            return True
        raise ValueError("not a boolean")
    if isinstance(value, str):
        text = value.strip().casefold()
        if text in _TRUE:
            return True
        if text in _FALSE:
            return False
    raise ValueError("not a boolean")


def _fail(ctx: AttemptCtx, reason: str) -> OperatorOutcome:
    append_log(ctx.log_path, failed_message(OPERATOR, reason), level="ERROR")
    return OperatorOutcome("failed", reason, retryable=False)


def _sql_failure(ctx: AttemptCtx, exc: Exception) -> OperatorOutcome:
    reason = str(exc).splitlines()[0].strip() if str(exc).strip() else "sql failed"
    append_log(ctx.log_path, failed_message(OPERATOR, reason), level="ERROR")
    return OperatorOutcome("failed", reason)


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


def check(config: dict, env: CheckEnv) -> str | None:
    try:
        request = parse_branch(config)
    except ReadonlySqlRejected as exc:
        return f"{OPERATOR}: {exc.reason}"
    if request.mode == "boolean" and not _two_labels(env.outgoing):
        return f"{OPERATOR}: outgoing edges must be labeled true and false"
    problem = check_data_source(request.data_source)
    if problem:
        return f"{OPERATOR}: {problem}"
    return None


def _two_labels(outgoing: tuple[object, ...]) -> bool:
    if len(outgoing) != 2:
        return False
    first, second = outgoing
    return first in ("true", "false") and second in ("true", "false") and first != second
