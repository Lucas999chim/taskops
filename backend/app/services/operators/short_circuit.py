"""Airflow-style ShortCircuitOperator: evaluate one condition, then skip downstream.

Three condition modes are supported:

- ``xcom`` (inline control lane, no child process): compare one field from a
  direct upstream node's shared XCom with a typed value using the same safe
  comparison rules as ``branch``.
- ``template`` (inline control lane, no child process): compare a rendered
  template value such as ``{{ var.run_enabled }}`` or ``{{ input.flag }}``.
- ``sql`` (executable node): run one read-only statement through the
  ``sql_check`` / ``sql_export`` guard. Truthy first row (``truthy``) or at
  least one row (``row_exists``) continues; a falsy result or zero rows
  short-circuits instead of failing.

When the condition is true every direct downstream node stays selected. When it
is false the node still succeeds and publishes ``selected_nodes = []``; the
branch-skip propagation marks downstream nodes ``skipped`` (not cancelled and
not failed) and downstream trigger rules decide joins and ``all_done`` tails.
On success the node writes an XCom line ``{"proceed": true | false}``; it is
stored when Share output is on.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass

from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.branch import BranchError, compare
from app.services.operators.log_text import (
    cancelled_message,
    failed_message,
    refused,
    running_message,
    started_message,
)
from app.services.operators.sql_check import CHECK_MODES as SQL_CHECK_MODES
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

OPERATOR = "short_circuit"
MODES = ("xcom", "template", "sql")
XCOM_COMPARATORS = (
    "truthy",
    "equals",
    "not_equals",
    "gt",
    "gte",
    "lt",
    "lte",
    "contains",
)
TEMPLATE_COMPARATORS = ("truthy", "equals", "not_equals", "non_empty")
# Contract order shared by the backend catalog and the frontend select.
COMPARATORS = (
    "truthy",
    "equals",
    "not_equals",
    "gt",
    "gte",
    "lt",
    "lte",
    "contains",
    "non_empty",
)
_OPS = {
    "equals": "==",
    "not_equals": "!=",
    "gt": ">",
    "gte": ">=",
    "lt": "<",
    "lte": "<=",
}
_FIELD = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_INTEGER = re.compile(r"[+-]?\d+")
_TRUE_TEXT = frozenset({"true", "1", "yes", "y", "on", "t"})
_FALSE_TEXT = frozenset({"false", "0", "no", "n", "off", "f"})
_TEMPLATE_FALSE = frozenset(
    {"", "0", "false", "no", "off", "n", "f", "null", "none"}
)


class ShortCircuitRejected(Exception):
    """The condition cannot be evaluated safely or the config is invalid."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class Condition:
    mode: str
    comparator: str
    upstream_node_id: str = ""
    key: str = ""
    template: str = ""
    value: str = ""


@dataclass(frozen=True)
class SqlRequest:
    data_source: str
    sql: str
    shown_sql: str
    check_mode: str


def condition_mode(config: dict) -> str:
    mode = config.get("mode", "xcom")
    if mode not in MODES:
        raise ShortCircuitRejected("mode must be xcom, template, or sql")
    return mode


def parse_condition(
    config: dict,
    *,
    parents: set[str] | None = None,
) -> Condition:
    """Validate and normalize an inline (xcom or template) condition."""
    mode = condition_mode(config)
    if mode == "sql":
        raise ShortCircuitRejected("sql mode runs as an executable node")
    if mode == "xcom":
        upstream = _required_text(config, "upstream_node_id")
        if parents is not None and upstream not in parents:
            raise ShortCircuitRejected(
                f"upstream node is not a direct parent: {upstream}"
            )
        key = _required_text(config, "key")
        if _FIELD.fullmatch(key) is None:
            raise ShortCircuitRejected("key is invalid")
        comparator = _comparator(config, XCOM_COMPARATORS)
        return Condition(
            mode="xcom",
            comparator=comparator,
            upstream_node_id=upstream,
            key=key,
            value=_expected_text(config),
        )
    raw_template = config.get("template")
    if not isinstance(raw_template, str) or raw_template.strip() == "":
        raise ShortCircuitRejected("template is required")
    comparator = _comparator(config, TEMPLATE_COMPARATORS)
    return Condition(
        mode="template",
        comparator=comparator,
        template=raw_template,
        value=_expected_text(config),
    )


def parse_sql(config: dict, visible: dict | None = None) -> SqlRequest:
    source = require_data_source(config)
    sql = require_readonly_statement(config.get("sql"), noun="a short-circuit")
    mode = config.get("check_mode", "truthy")
    if mode not in SQL_CHECK_MODES:
        raise ReadonlySqlRejected("check_mode must be truthy or row_exists")
    shown = sql
    if isinstance(visible, dict) and isinstance(visible.get("sql"), str):
        masked = visible["sql"].strip()
        if masked:
            shown = masked
    return SqlRequest(
        data_source=source,
        sql=sql,
        shown_sql=shown,
        check_mode=mode,
    )


def evaluate_condition(
    config: dict,
    *,
    parents: set[str],
    typed: dict[str, dict[str, object]],
) -> tuple[bool, Condition]:
    condition = parse_condition(config, parents=parents)
    if condition.mode == "xcom":
        return _evaluate_xcom(condition, typed), condition
    return _evaluate_template(condition), condition


def evaluate_inline(
    *,
    config: dict,
    parents: set[str],
    typed: dict[str, dict[str, object]],
    log_path,
    downstream: tuple[str, ...],
) -> tuple[OperatorOutcome, bool | None]:
    """Run one inline (xcom/template) condition, log, and publish its outcome.

    Returns ``(outcome, proceed)``; ``proceed`` is None on failure so callers
    can distinguish a real false decision from an empty downstream tuple.
    """
    append_log(log_path, started_message(OPERATOR), level="INFO")
    try:
        proceed, condition = evaluate_condition(
            config, parents=parents, typed=typed
        )
    except ShortCircuitRejected as exc:
        append_log(log_path, failed_message(OPERATOR, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=False), None
    return _decision_outcome(
        log_path,
        proceed=proceed,
        downstream=downstream,
        detail=f"{condition.mode} {condition.comparator}",
    ), proceed


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        mode = condition_mode(ctx.config)
    except ShortCircuitRejected as exc:
        return refused(ctx.log_path, OPERATOR, exc.reason)
    if mode == "sql":
        return _execute_sql(ctx)
    outcome, _proceed = evaluate_inline(
        config=ctx.config,
        parents=ctx.parents,
        typed=ctx.typed,
        log_path=ctx.log_path,
        downstream=ctx.downstream,
    )
    return outcome


def check(config: dict, env: CheckEnv) -> str | None:
    try:
        mode = condition_mode(config)
        if mode in ("xcom", "template"):
            parse_condition(config, parents=env.parents)
        else:
            request = parse_sql(config)
            problem = check_data_source(request.data_source)
            if problem:
                return f"{OPERATOR}: {problem}"
    except (ShortCircuitRejected, ReadonlySqlRejected) as exc:
        return f"{OPERATOR}: {exc.reason}"
    return None


def _evaluate_xcom(
    condition: Condition,
    typed: dict[str, dict[str, object]],
) -> bool:
    bucket = typed.get(condition.upstream_node_id)
    if bucket is None or condition.key not in bucket:
        raise ShortCircuitRejected(
            f"xcom key is missing: {condition.upstream_node_id}.{condition.key}"
        )
    left = bucket[condition.key]
    if left is None:
        raise ShortCircuitRejected(
            f"xcom key is null: {condition.upstream_node_id}.{condition.key}"
        )
    if condition.comparator == "truthy":
        return _typed_truthy(left)
    if condition.comparator == "contains":
        if not isinstance(left, str):
            raise ShortCircuitRejected("contains requires a string value")
        return condition.value in left
    right = _coerce_expected(left, condition.value)
    try:
        return compare(left, _OPS[condition.comparator], right)
    except BranchError as exc:
        raise ShortCircuitRejected(exc.reason) from None


def _evaluate_template(condition: Condition) -> bool:
    text = condition.template
    if condition.comparator == "equals":
        return text == condition.value
    if condition.comparator == "not_equals":
        return text != condition.value
    if condition.comparator == "non_empty":
        return text.strip() != ""
    if condition.comparator == "truthy":
        return text.strip().casefold() not in _TEMPLATE_FALSE
    raise ShortCircuitRejected("comparator is invalid")


def _typed_truthy(value: object) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value != ""
    if isinstance(value, (list, tuple, dict)):
        return len(value) > 0
    return bool(value)


def _coerce_expected(left: object, raw: str) -> object:
    if isinstance(left, bool):
        text = raw.strip().casefold()
        if text in _TRUE_TEXT:
            return True
        if text in _FALSE_TEXT:
            return False
        raise ShortCircuitRejected("value must be true or false")
    if isinstance(left, (int, float)) and not isinstance(left, bool):
        text = raw.strip()
        if _INTEGER.fullmatch(text):
            return int(text)
        try:
            number = float(text)
        except ValueError:
            raise ShortCircuitRejected("value must be a number") from None
        if not math.isfinite(number):
            raise ShortCircuitRejected("value must be a finite number")
        return number
    if isinstance(left, str):
        return raw
    raise ShortCircuitRejected("unsupported xcom value type")


def _execute_sql(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        request = parse_sql(ctx.config, ctx.visible)
    except ReadonlySqlRejected as exc:
        return refused(ctx.log_path, OPERATOR, exc.reason)
    try:
        connection = open_data_source(request.data_source)
    except ReadonlySqlRejected as exc:
        return refused(ctx.log_path, OPERATOR, exc.reason)
    append_log(ctx.log_path, started_message(OPERATOR), level="INFO")
    ctx.cancel.bind_sql(connection)
    try:
        return _run_sql(connection, request, ctx)
    finally:
        _rollback(connection)
        _close(connection)


def _run_sql(connection: object, request: SqlRequest, ctx: AttemptCtx) -> OperatorOutcome:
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
        if cursor.description is None:
            return _fail(ctx, "query did not return a result set")
        row = cursor.fetchone()
        if request.check_mode == "row_exists":
            proceed = row is not None
        else:
            proceed = row is not None and all(bool(value) for value in row)
        return _decision_outcome(
            ctx.log_path,
            proceed=proceed,
            downstream=tuple(ctx.downstream),
            detail=f"sql {request.check_mode}",
        )
    except Exception as exc:
        if ctx.cancel.cancelled:
            return _cancel(ctx)
        return _sql_failure(ctx, exc)
    finally:
        _close(cursor)


def _decision_outcome(
    log_path,
    *,
    proceed: bool,
    downstream: tuple[str, ...],
    detail: str,
) -> OperatorOutcome:
    selected = tuple(downstream) if proceed else ()
    word = "true" if proceed else "false"
    tail = "continue downstream" if proceed else "skip downstream"
    append_log(
        log_path,
        f"{OPERATOR} {detail} condition {word}: {tail}",
        level="INFO",
    )
    if proceed:
        append_log(
            log_path,
            f"{OPERATOR} selected {len(selected)} downstream node(s)",
            level="INFO",
        )
    else:
        append_log(log_path, f"{OPERATOR} skipped all downstream nodes", level="INFO")
    try:
        append_log(log_path, xcom_line({"proceed": proceed}), level="INFO")
    except XcomError as exc:
        append_log(log_path, f"{OPERATOR} xcom skipped: {exc.reason}", level="WARN")
    return OperatorOutcome(
        "success",
        f"condition {word}",
        selected_downstream=selected,
    )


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


def _required_text(config: dict, name: str) -> str:
    raw = config.get(name)
    if not isinstance(raw, str) or raw.strip() == "":
        raise ShortCircuitRejected(f"{name} is required")
    return raw.strip()


def _comparator(config: dict, allowed: tuple[str, ...]) -> str:
    raw = config.get("comparator", "truthy")
    if raw in (None, ""):
        raw = "truthy"
    if raw not in allowed:
        choices = ", ".join(allowed[:-1]) + f", or {allowed[-1]}"
        raise ShortCircuitRejected(f"comparator must be {choices}")
    return str(raw)


def _expected_text(config: dict) -> str:
    raw = config.get("value", "")
    if raw is None:
        return ""
    if isinstance(raw, bool):
        return "true" if raw else "false"
    if isinstance(raw, (int, float)):
        if isinstance(raw, float) and not math.isfinite(raw):
            raise ShortCircuitRejected("value must be a finite number")
        return str(raw)
    if isinstance(raw, str):
        return raw
    raise ShortCircuitRejected("value must be a string")
