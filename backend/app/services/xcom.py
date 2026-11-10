"""Per-run XCom, task variables, and run inputs inside command, code, and sql.

XCom values live only while that run is executing. A node pushes by printing
``XCOM {"key": "value"}``. A direct downstream node reads one key with
``{{ xcom.<node_id>.<key> }}``. ``{{ var.name }}`` and ``{{ input.name }}``
read the pinned version. Stdout is not copied into env or stdin. Attempt logs
prefix each line; parsing uses the message after that prefix.
"""

from __future__ import annotations

import json
import math
import re
import shlex
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Never

from app.services.logs import log_message

_KEY = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_NAME = r"[A-Za-z_][A-Za-z0-9_]*"
_PLACEHOLDER = re.compile(
    r"\{\{\s*(?:"
    rf"xcom\.(?P<node>[A-Za-z0-9_-]+)\.(?P<key>{_NAME})"
    rf"|var\.(?P<var>{_NAME})"
    rf"|input\.(?P<input>{_NAME})"
    r")\s*\}\}"
)
_SQL_UNSAFE = re.compile(r"[\\;\x00]")
_MAX_KEYS = 32
_MAX_VALUE = 4096
_FIELDS = ("command", "code", "sql")


class TemplateError(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


class XcomError(TemplateError):
    """XCom placeholder failures. Log parsers still match this name."""


InputType = Literal["string", "number", "boolean", "file", "string[]", "number[]"]
_TemplateField = Literal["command", "code", "sql"]
_MASK = "***"


@dataclass(frozen=True)
class BoundInput:
    """One pinned input. ``masked`` is the log copy, already replaced with ``***``."""

    type: InputType
    value: object | None
    sensitive: bool
    empty: bool
    masked: bool = False


@dataclass(frozen=True)
class TemplateScope:
    variables: Mapping[str, str]
    inputs: Mapping[str, BoundInput]

    def masked(self) -> TemplateScope:
        """Same names. Sensitive values are ``***`` so the running line can be quoted."""
        hidden: dict[str, BoundInput] = {}
        for name, bound in self.inputs.items():
            if bound.sensitive and not bound.empty:
                hidden[name] = BoundInput(bound.type, None, True, False, masked=True)
            else:
                hidden[name] = bound
        return TemplateScope(self.variables, hidden)


def parse_xcom_log(text: str) -> dict[str, str]:
    """Collect XCOM object lines as strings. Other lines are ignored."""
    rendered: dict[str, str] = {}
    for key, value in _collect_xcom(text).items():
        text_value = _value(value)
        if text_value is None:
            raise XcomError(f"xcom value must be a string: {key}")
        rendered[key] = text_value
    return rendered


def parse_xcom_typed(text: str) -> dict[str, object]:
    """Same lines as ``parse_xcom_log``, keeping JSON bool, number, and string.

    Template substitution still uses the string form. Branch comparison uses
    this form so ``true`` stays a bool and ``1`` stays a number.
    """
    return _collect_xcom(text)


def read_xcom(path: Path) -> dict[str, object]:
    if path.is_file():
        text = path.read_text(encoding="utf-8", errors="replace")
    else:
        text = ""
    try:
        values = parse_xcom_typed(text)
    except XcomError as exc:
        return {"status": "invalid", "reason": exc.reason}
    for key, value in values.items():
        if isinstance(value, float) and not math.isfinite(value):
            return {"status": "invalid", "reason": f"xcom value is not finite: {key}"}
    return {"status": "ok", "values": values}


def _collect_xcom(text: str) -> dict[str, object]:
    pushed: dict[str, object] = {}
    for raw in text.splitlines():
        line = log_message(raw.strip()).strip()
        if not line.startswith("XCOM "):
            continue
        payload = line[len("XCOM ") :].strip()
        try:
            body = json.loads(payload)
        except json.JSONDecodeError as exc:
            raise XcomError("xcom json is invalid") from exc
        if not isinstance(body, dict):
            raise XcomError("xcom json must be an object")
        for key, value in body.items():
            if not isinstance(key, str) or _KEY.fullmatch(key) is None:
                raise XcomError("xcom key is invalid")
            rendered = _value(value)
            if rendered is None:
                raise XcomError(f"xcom value must be a string: {key}")
            if len(rendered) > _MAX_VALUE:
                raise XcomError(f"xcom value is too large: {key}")
            pushed[key] = value
            if len(pushed) > _MAX_KEYS:
                raise XcomError("xcom has too many keys")
    return pushed


def check_templates(config: dict, *, parents: set[str], scope: TemplateScope) -> None:
    """Reject a placeholder that cannot resolve.

    Dry-run does not execute upstream, so a missing xcom value is not an error.
    A node that is not a direct parent still fails. Variable and input names
    must already be on this run.
    """
    for field in _FIELDS:
        value = config.get(field)
        if not isinstance(value, str):
            continue
        for match in _PLACEHOLDER.finditer(value):
            _check_match(match, parents=parents, scope=scope)


def render_templates(
    config: dict,
    *,
    parents: set[str],
    xcom: dict[str, dict[str, str]],
    scope: TemplateScope,
) -> dict:
    """Replace placeholders in command, code, and sql. One pass. No rescan.

    ``{{ var.name }}`` and xcom are copied as stored. ``{{ input.name }}`` is
    quoted for the field being rewritten. Other config keys stay put.
    """
    rendered = dict(config)
    for field in _FIELDS:
        value = rendered.get(field)
        if not isinstance(value, str) or "{{" not in value:
            continue
        rendered[field] = _render_field(field, value, parents=parents, xcom=xcom, scope=scope)
    return rendered


def _render_field(
    field: _TemplateField,
    value: str,
    *,
    parents: set[str],
    xcom: dict[str, dict[str, str]],
    scope: TemplateScope,
) -> str:
    def replace(match: re.Match[str]) -> str:
        node_id = match.group("node")
        if node_id is not None:
            key = match.group("key") or ""
            if node_id not in parents:
                raise XcomError(f"xcom upstream is not a direct parent: {node_id}")
            values = xcom.get(node_id)
            if values is None or key not in values:
                raise XcomError(f"xcom missing: {node_id}.{key}")
            return values[key]
        var_name = match.group("var")
        if var_name is not None:
            if var_name not in scope.variables:
                raise TemplateError(f"variable missing: {var_name}")
            return scope.variables[var_name]
        input_name = match.group("input") or ""
        bound = scope.inputs.get(input_name)
        if bound is None:
            raise TemplateError(f"input missing: {input_name}")
        return _quote_input(field, input_name, bound)

    return _PLACEHOLDER.sub(replace, value)


def _check_match(match: re.Match[str], *, parents: set[str], scope: TemplateScope) -> None:
    node_id = match.group("node")
    if node_id is not None:
        if node_id not in parents:
            raise XcomError(f"xcom upstream is not a direct parent: {node_id}")
        return
    var_name = match.group("var")
    if var_name is not None:
        if var_name not in scope.variables:
            raise TemplateError(f"variable missing: {var_name}")
        return
    input_name = match.group("input")
    if input_name is not None and input_name not in scope.inputs:
        raise TemplateError(f"input missing: {input_name}")


def _quote_input(field: _TemplateField, name: str, bound: BoundInput) -> str:
    match field:
        case "command":
            return _quote_command(bound)
        case "code":
            return _quote_code(bound)
        case "sql":
            return _quote_sql(name, bound)
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


def _quote_command(bound: BoundInput) -> str:
    if bound.masked:
        match bound.type:
            case "string" | "file" | "string[]":
                return shlex.quote(_MASK)
            case "number" | "boolean" | "number[]":
                return _MASK
            case _ as unreachable:
                _never: Never = unreachable
                raise AssertionError(_never)
    match bound.type:
        case "string" | "file":
            return shlex.quote(_text(bound))
        case "string[]":
            return " ".join(shlex.quote(item) for item in _string_items(bound))
        case "number":
            if bound.empty:
                return shlex.quote("")
            return _number_text(bound.value)
        case "boolean":
            if bound.empty:
                return shlex.quote("")
            return "true" if bound.value is True else "false"
        case "number[]":
            return " ".join(_number_text(item) for item in _number_items(bound))
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


def _quote_code(bound: BoundInput) -> str:
    if bound.masked:
        match bound.type:
            case "string" | "file" | "string[]":
                return repr(_MASK)
            case "number" | "boolean" | "number[]":
                return _MASK
            case _ as unreachable:
                _never: Never = unreachable
                raise AssertionError(_never)
    match bound.type:
        case "string" | "file":
            return repr(_text(bound))
        case "number":
            if bound.empty:
                return "None"
            return repr(_number_value(bound.value))
        case "boolean":
            if bound.empty:
                return "None"
            return "True" if bound.value is True else "False"
        case "string[]":
            return repr(_string_items(bound))
        case "number[]":
            return repr(_number_items(bound))
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


def _quote_sql(name: str, bound: BoundInput) -> str:
    if bound.masked:
        match bound.type:
            case "string" | "file" | "string[]":
                return "'" + _MASK + "'"
            case "number" | "boolean" | "number[]":
                return _MASK
            case _ as unreachable:
                _never: Never = unreachable
                raise AssertionError(_never)
    match bound.type:
        case "string" | "file":
            return _sql_literal(name, _text(bound))
        case "number":
            if bound.empty:
                return "NULL"
            return _number_text(bound.value)
        case "boolean":
            if bound.empty:
                return "NULL"
            return "TRUE" if bound.value is True else "FALSE"
        case "string[]":
            items = _string_items(bound)
            if not items:
                return "NULL"
            return ", ".join(_sql_literal(name, item) for item in items)
        case "number[]":
            items = _number_items(bound)
            if not items:
                return "NULL"
            return ", ".join(_number_text(item) for item in items)
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


def _text(bound: BoundInput) -> str:
    if bound.empty or not isinstance(bound.value, str):
        return ""
    return bound.value


def _string_items(bound: BoundInput) -> list[str]:
    if bound.empty or not isinstance(bound.value, list | tuple):
        return []
    return [item for item in bound.value if isinstance(item, str)]


def _number_items(bound: BoundInput) -> list[int | float]:
    if bound.empty or not isinstance(bound.value, list | tuple):
        return []
    return [_number_value(item) for item in bound.value]


def _number_value(value: object) -> int | float:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return 0
    return value


def _number_text(value: object) -> str:
    return str(_number_value(value))


def _sql_literal(name: str, text: str) -> str:
    if _SQL_UNSAFE.search(text):
        raise TemplateError(f"input cannot be used in sql: {name}")
    return "'" + text.replace("'", "''") + "'"


def _value(value: object) -> str | None:
    if isinstance(value, str):
        return value
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float) and value == value:
        return str(value)
    return None
