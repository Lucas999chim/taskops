"""SQL sensor: poll one read-only query until it passes.

Node mode pokes once per wake, opens one short database connection, checks the
query, and closes the connection before parking the attempt as ``rescheduled``.
The sequential executor keeps its blocking loop for compatibility. A debug or
try-run pokes once and reports the would-be wake instead of waiting.

The single-statement read-only guard is the same one used by ``sql_check``,
``sql_branch``, and ``sql_export``: no mutation keyword and no top-level
``SELECT ... INTO``. ``truthy`` (the default) requires one row whose first
column is truthy; ``row_exists`` accepts any result with at least one row.
``fail_on_empty`` turns a zero-row result into a permanent failure instead of a
wake.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    failed_message,
    refused,
    running_message,
    skipped_message,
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
from app.services.reschedule import remaining_timeout
from app.services.sql_driver import apply_statement_timeout
from app.services.xcom import XcomError, xcom_line

OPERATOR = "sql_sensor"
SENSOR_POLL_SECONDS = 5
DEFAULT_POKE_INTERVAL_SECONDS = 30
MIN_POKE_INTERVAL_SECONDS = 5
MAX_POKE_INTERVAL_SECONDS = 86_400
SUCCESS_CONDITIONS = ("truthy", "row_exists")


class SqlSensorRejected(Exception):
    """The config cannot run a safe, bounded SQL sensor."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class Spec:
    data_source: str
    sql: str
    shown_sql: str
    poke_interval_seconds: float
    soft_fail: bool
    fail_on_empty: bool
    success_condition: str


@dataclass(frozen=True)
class PokeResult:
    """One query result. ``empty`` is a zero-row result set."""

    empty: bool
    matched: bool
    first_row: dict[str, object] | None


def parse_spec(config: dict, visible: dict | None = None) -> Spec:
    source = require_data_source(config)
    sql = require_readonly_statement(config.get("sql"), noun="a SQL sensor")
    interval = _bounded_interval(config.get("poke_interval_seconds"))
    soft_fail = config.get("soft_fail", False)
    if not isinstance(soft_fail, bool):
        raise SqlSensorRejected("soft_fail must be true or false")
    fail_on_empty = config.get("fail_on_empty", False)
    if not isinstance(fail_on_empty, bool):
        raise SqlSensorRejected("fail_on_empty must be true or false")
    condition = config.get("success_condition", "truthy")
    if condition not in SUCCESS_CONDITIONS:
        raise SqlSensorRejected("success_condition must be truthy or row_exists")
    shown = sql
    if isinstance(visible, dict) and isinstance(visible.get("sql"), str):
        masked = visible["sql"].strip()
        if masked:
            shown = masked
    return Spec(
        data_source=source,
        sql=sql,
        shown_sql=shown,
        poke_interval_seconds=interval,
        soft_fail=soft_fail,
        fail_on_empty=fail_on_empty,
        success_condition=condition,
    )


def _bounded_interval(raw: object) -> float:
    if raw is None:
        return DEFAULT_POKE_INTERVAL_SECONDS
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise SqlSensorRejected(
            "poke_interval_seconds must be a number between 5 and 86400"
        )
    value = float(raw)
    if (
        not math.isfinite(value)
        or value < MIN_POKE_INTERVAL_SECONDS
        or value > MAX_POKE_INTERVAL_SECONDS
    ):
        raise SqlSensorRejected(
            "poke_interval_seconds must be a number between 5 and 86400"
        )
    return value


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        spec = parse_spec(ctx.config, ctx.visible)
    except (ReadonlySqlRejected, SqlSensorRejected) as exc:
        return refused(ctx.log_path, OPERATOR, exc.reason)
    first_log = ctx.sensor_state.get("__round__") in (None, 0, "0")
    if ctx.node_mode or ctx.preview:
        outcome = _poke_once(ctx, spec, first_log=first_log)
    else:
        outcome = _blocking_poll(ctx, spec)
    return outcome


def _poke_once(ctx: AttemptCtx, spec: Spec, *, first_log: bool) -> OperatorOutcome:
    if first_log:
        append_log(ctx.log_path, started_message(OPERATOR), level="INFO")
        append_log(
            ctx.log_path,
            running_message(OPERATOR, spec.shown_sql),
            level="INFO",
        )
    try:
        result = poke(
            spec,
            timeout_seconds=ctx.timeout_seconds,
            cancel=ctx.cancel,
        )
    except ReadonlySqlRejected as exc:
        return refused(ctx.log_path, OPERATOR, exc.reason)
    except Exception as exc:
        if ctx.cancel.cancelled:
            append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")
        return _runtime_failure(ctx, exc)
    if result.matched:
        return _success(ctx, spec, result)
    if result.empty and spec.fail_on_empty:
        append_log(
            ctx.log_path,
            failed_message(OPERATOR, "query returned no rows"),
            level="ERROR",
        )
        return OperatorOutcome("failed", "query returned no rows", retryable=False)
    interval = spec.poke_interval_seconds or DEFAULT_POKE_INTERVAL_SECONDS
    wake_at = datetime.now(timezone.utc) + timedelta(seconds=interval)
    summary = (
        f"{spec.shown_sql}; no rows yet"
        if result.empty
        else f"{spec.shown_sql}; condition not met yet"
    )
    return OperatorOutcome(
        "reschedule",
        summary,
        wake_at=wake_at,
        sensor_state={},
        summary=summary,
        soft_fail=spec.soft_fail,
        retryable=False,
    )


def _blocking_poll(ctx: AttemptCtx, spec: Spec) -> OperatorOutcome:
    append_log(ctx.log_path, started_message(OPERATOR), level="INFO")
    append_log(
        ctx.log_path,
        running_message(OPERATOR, spec.shown_sql),
        level="INFO",
    )
    started = ctx.first_started_at or datetime.now(timezone.utc)
    last_summary: str | None = None
    while True:
        if ctx.cancel.cancelled:
            append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")
        remaining = remaining_timeout(
            started,
            ctx.timeout_seconds,
            now=datetime.now(timezone.utc),
        )
        if remaining is not None and remaining <= 0:
            return _timeout(ctx, spec)
        try:
            result = poke(
                spec,
                timeout_seconds=remaining,
                cancel=ctx.cancel,
            )
        except ReadonlySqlRejected as exc:
            return refused(ctx.log_path, OPERATOR, exc.reason)
        except Exception as exc:
            if ctx.cancel.cancelled:
                append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
                return OperatorOutcome("cancelled", "cancelled")
            return _runtime_failure(ctx, exc)
        if result.matched:
            return _success(ctx, spec, result)
        if result.empty and spec.fail_on_empty:
            append_log(
                ctx.log_path,
                failed_message(OPERATOR, "query returned no rows"),
                level="ERROR",
            )
            return OperatorOutcome("failed", "query returned no rows", retryable=False)
        remaining = remaining_timeout(
            started,
            ctx.timeout_seconds,
            now=datetime.now(timezone.utc),
        )
        if remaining is not None and remaining <= 0:
            return _timeout(ctx, spec)
        summary = (
            f"{spec.shown_sql}; no rows yet"
            if result.empty
            else f"{spec.shown_sql}; condition not met yet"
        )
        if summary != last_summary and last_summary is not None:
            append_log(ctx.log_path, f"{OPERATOR}: {truncate_log_text(summary)}", level="INFO")
        last_summary = summary
        wait_for = min(
            spec.poke_interval_seconds or SENSOR_POLL_SECONDS,
            remaining if remaining is not None else SENSOR_POLL_SECONDS,
        )
        if ctx.cancel.wait(max(0.0, wait_for)):
            append_log(ctx.log_path, cancelled_message(OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")


def poke(spec: Spec, *, timeout_seconds: float | None, cancel: object) -> PokeResult:
    """Open one short connection, run the query once, and close everything."""
    connection = open_data_source(spec.data_source)
    bind = getattr(cancel, "bind_sql", None)
    if callable(bind):
        bind(connection)
    cursor = None
    try:
        cursor = connection.cursor()
        if timeout_seconds is not None and timeout_seconds > 0:
            apply_statement_timeout(connection, cursor, timeout_seconds)
        cursor.execute(spec.sql)
        description = cursor.description
        if description is None:
            raise ReadonlySqlRejected("query did not return a result set")
        names = [
            str(column[0]) if column[0] is not None else "" for column in description
        ]
        row = cursor.fetchone()
        if row is None:
            return PokeResult(empty=True, matched=False, first_row=None)
        first_row = dict(zip(names, row, strict=True))
        matched = spec.success_condition == "row_exists" or bool(row[0])
        return PokeResult(empty=False, matched=matched, first_row=first_row)
    finally:
        _close(cursor)
        _rollback(connection)
        _close(connection)


def _success(ctx: AttemptCtx, spec: Spec, result: PokeResult) -> OperatorOutcome:
    appended = False
    if result.first_row is not None:
        try:
            payload = {
                "first_row": json.dumps(
                    result.first_row,
                    default=str,
                    ensure_ascii=False,
                    separators=(",", ":"),
                ),
                "success_condition": spec.success_condition,
            }
            append_log(ctx.log_path, xcom_line(payload), level="INFO")
            appended = True
        except XcomError as exc:
            append_log(
                ctx.log_path,
                f"{OPERATOR} xcom skipped: {truncate_log_text(exc.reason)}",
                level="WARN",
            )
    if not appended:
        append_log(
            ctx.log_path,
            f"{OPERATOR}: condition met ({spec.success_condition})",
            level="INFO",
        )
    append_log(
        ctx.log_path,
        exited_message(OPERATOR, 0, spec.shown_sql),
        level="INFO",
    )
    return OperatorOutcome("success", "completed")


def _timeout(ctx: AttemptCtx, spec: Spec) -> OperatorOutcome:
    if spec.soft_fail:
        append_log(ctx.log_path, skipped_message("timeout; soft_fail"), level="INFO")
        return OperatorOutcome("skipped", "timeout", retryable=False)
    append_log(ctx.log_path, exited_message(OPERATOR, 1, "timeout"), level="ERROR")
    return OperatorOutcome("failed", "timeout", retryable=False)


def _runtime_failure(ctx: AttemptCtx, exc: Exception) -> OperatorOutcome:
    reason = str(exc).splitlines()[0].strip() if str(exc).strip() else "sql failed"
    append_log(
        ctx.log_path,
        failed_message(OPERATOR, truncate_log_text(reason)),
        level="ERROR",
    )
    return OperatorOutcome("failed", reason)


def check(config: dict, _env: CheckEnv) -> str | None:
    try:
        spec = parse_spec(config)
    except (ReadonlySqlRejected, SqlSensorRejected) as exc:
        return f"{OPERATOR}: {truncate_log_text(exc.reason)}"
    problem = check_data_source(spec.data_source)
    if problem:
        return f"{OPERATOR}: {truncate_log_text(problem)}"
    return None


def _rollback(connection: object) -> None:
    rollback = getattr(connection, "rollback", None)
    if callable(rollback):
        try:
            rollback()
        except Exception:
            return


def _close(resource: object) -> None:
    if resource is None:
        return
    close = getattr(resource, "close", None)
    if callable(close):
        try:
            close()
        except Exception:
            return


__all__ = [
    "DEFAULT_POKE_INTERVAL_SECONDS",
    "MAX_POKE_INTERVAL_SECONDS",
    "MIN_POKE_INTERVAL_SECONDS",
    "OPERATOR",
    "SUCCESS_CONDITIONS",
    "PokeResult",
    "Spec",
    "SqlSensorRejected",
    "check",
    "execute",
    "parse_spec",
    "poke",
]
