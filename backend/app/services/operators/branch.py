"""Compare one upstream pass_output field with a literal and pick an edge.

Left is a direct parent's published XCom value, kept as JSON bool, number, or
string. The comparison is ``Left Op Right``. The boolean result is the label
of the single outgoing edge to walk. A missing field, null, or a different
JSON type fails the attempt. This module does not read host or data-source
credentials and does not start a process.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import failed_message, started_message, truncate_log_text
from app.services.operators.types import OperatorOutcome

OPERATOR = "branch"
OPS = ("==", "!=", ">", ">=", "<", "<=")
_FIELD = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_SHOW_LIMIT = 48


class BranchError(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def branch_static_problem(
    config: dict,
    *,
    parents: set[str],
    outgoing: list[object],
) -> str | None:
    """Config and edge shape. Does not read an upstream value."""
    try:
        _ready(config, parents=parents, outgoing=outgoing)
    except BranchError as exc:
        return exc.reason
    return None


def run_branch(
    *,
    config: dict,
    parents: set[str],
    values: dict[str, dict[str, object]],
    outgoing: list[object],
    log_path: Path,
) -> OperatorOutcome:
    append_log(log_path, started_message(OPERATOR), level="INFO")
    try:
        left_node, field, op, right = _ready(config, parents=parents, outgoing=outgoing)
        left = _lookup(values, left_node, field)
        taken = "true" if _compare(left, op, right) else "false"
    except BranchError as exc:
        append_log(log_path, failed_message(OPERATOR, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason)
    append_log(
        log_path,
        truncate_log_text(f"eval {_show(left)} {op} {_show(right)} → {taken}"),
        level="INFO",
    )
    append_log(log_path, f"branch selected {taken}", level="INFO")
    return OperatorOutcome("success", f"selected {taken}", selected_edge=taken)


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    return run_branch(
        config=ctx.config,
        parents=ctx.parents,
        values=ctx.typed,
        outgoing=list(ctx.outgoing),
        log_path=ctx.log_path,
    )


def check(config: dict, env: CheckEnv) -> str | None:
    reason = branch_static_problem(config, parents=env.parents, outgoing=list(env.outgoing))
    if reason:
        return f"branch: {reason}"
    return None


def _ready(
    config: dict,
    *,
    parents: set[str],
    outgoing: list[object],
) -> tuple[str, str, str, object]:
    left_node = config.get("left_node")
    if not isinstance(left_node, str) or left_node.strip() == "":
        raise BranchError("left node is required")
    left_node = left_node.strip()
    field = config.get("left_field")
    if not isinstance(field, str) or field.strip() == "":
        raise BranchError("left field is required")
    field = field.strip()
    if _FIELD.fullmatch(field) is None:
        raise BranchError("left field is invalid")
    op = config.get("op")
    if op not in OPS:
        raise BranchError("op must be ==, !=, >, >=, <, or <=")
    right = _literal(config.get("right"))
    if left_node not in parents:
        raise BranchError(f"upstream is not a direct parent: {left_node}")
    if not _two_labels(outgoing):
        raise BranchError("outgoing edges must be labeled true and false")
    return left_node, field, op, right


def _two_labels(outgoing: list[object]) -> bool:
    if len(outgoing) != 2:
        return False
    first, second = outgoing
    return first in ("true", "false") and second in ("true", "false") and first != second


def _literal(raw: object) -> object:
    if isinstance(raw, bool) or isinstance(raw, str):
        return raw
    if isinstance(raw, int):
        return raw
    if isinstance(raw, float) and raw == raw and raw not in (float("inf"), float("-inf")):
        return raw
    raise BranchError("right must be a number, string, or bool")


def _lookup(values: dict[str, dict[str, object]], node_id: str, field: str) -> object:
    bucket = values.get(node_id)
    if bucket is None or field not in bucket:
        raise BranchError(f"field {field} is missing")
    value = bucket[field]
    if value is None:
        raise BranchError(f"field {field} is null")
    return value


def compare(left: object, op: str, right: object) -> bool:
    """Typed comparison shared by branch-like operators.

    ``Left op Right`` follows the branch contract: both sides must have the
    same JSON kind (bool, number, or string), and bool supports only == / !=.
    """
    return _compare(left, op, right)


def _compare(left: object, op: str, right: object) -> bool:
    left_kind = _kind(left)
    right_kind = _kind(right)
    if left_kind != right_kind:
        raise BranchError(f"type mismatch: {left_kind} {op} {right_kind}")
    if left_kind == "bool" and op not in ("==", "!="):
        raise BranchError(f"bool does not support {op}")
    return _apply(op, left, right)


def _apply(op: str, left: Any, right: Any) -> bool:
    if op == "==":
        return bool(left == right)
    if op == "!=":
        return bool(left != right)
    if op == ">":
        return bool(left > right)
    if op == ">=":
        return bool(left >= right)
    if op == "<":
        return bool(left < right)
    if op == "<=":
        return bool(left <= right)
    raise BranchError("op must be ==, !=, >, >=, <, or <=")


def _kind(value: object) -> str:
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    raise BranchError("type mismatch")


def _show(value: object) -> str:
    if isinstance(value, bool):
        text = "true" if value else "false"
    elif isinstance(value, str):
        text = json.dumps(value, ensure_ascii=False)
    elif isinstance(value, float):
        text = format(value, ".12g")
    elif isinstance(value, int):
        text = str(value)
    else:
        text = "null"
    if len(text) <= _SHOW_LIMIT:
        return text
    return text[: _SHOW_LIMIT - 3] + "..."
