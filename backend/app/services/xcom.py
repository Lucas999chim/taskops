"""Per-run values substituted into the strings a caller lists.

XCom lives only while that run is executing. A node pushes by printing
``XCOM {"key": "value"}``. A direct downstream node reads one key with
``{{ xcom.<node_id>.<key> }}``. ``{{ var.name }}`` and ``{{ input.name }}``
use the same pass. Stdout is not copied into env or stdin.

``sites`` chooses which strings expand. ``command``, ``code``, and ``sql``
keep their quoting. ``plain`` inserts the text with no added quotes.
"""

from __future__ import annotations

import copy
import json
import math
import re
import shlex
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Literal, NamedTuple, Never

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

Quote = Literal["command", "code", "sql", "plain"]
# Source editor languages. plain is a quote class, not an editor field.
_FIELDS = ("command", "code", "sql")


class TemplateError(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


class XcomError(TemplateError):
    pass


InputType = Literal["string", "number", "boolean", "file", "string[]", "number[]"]
_MASK = "***"


@dataclass(frozen=True)
class ExpandSite:
    """One allow-listed string. A path step of ``*`` means each list element."""

    path: tuple[str, ...]
    quote: Quote


@dataclass(frozen=True)
class BoundInput:
    type: InputType
    value: object | None
    sensitive: bool
    empty: bool
    masked: bool = False


@dataclass(frozen=True)
class TemplateScope:
    variables: Mapping[str, str]
    inputs: Mapping[str, BoundInput]

    def for_log(self) -> TemplateScope:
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


def xcom_line(payload: dict[str, object]) -> str:
    """Return one ``XCOM {...}`` line, or raise before a file is renamed.

    Values are scalars. Nested objects and arrays are rejected so the
    existing parser can read the line.
    """
    if len(payload) > _MAX_KEYS:
        raise XcomError("xcom has too many keys")
    for key, value in payload.items():
        if not isinstance(key, str) or _KEY.fullmatch(key) is None:
            raise XcomError("xcom key is invalid")
        if isinstance(value, (dict, list, tuple)):
            raise XcomError(f"xcom value must be a string: {key}")
        if isinstance(value, float) and not math.isfinite(value):
            raise XcomError(f"xcom value is not finite: {key}")
        rendered = _value(value)
        if rendered is None:
            raise XcomError(f"xcom value must be a string: {key}")
        if len(rendered) > _MAX_VALUE:
            raise XcomError(f"xcom value is too large: {key}")
    return "XCOM " + json.dumps(payload, separators=(",", ":"), ensure_ascii=False)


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


class PlaceholderSpan(NamedTuple):
    start: int
    end: int


def placeholder_spans(source: str) -> tuple[PlaceholderSpan, ...]:
    return tuple(PlaceholderSpan(match.start(), match.end()) for match in _PLACEHOLDER.finditer(source))


def check_templates(
    config: dict,
    *,
    sites: tuple[ExpandSite, ...],
    parents: set[str],
    scope: TemplateScope,
) -> None:
    for site in sites:
        _walk(config, site.path, lambda value: _check_value(value, parents=parents, scope=scope))


def render_templates(
    config: dict,
    *,
    sites: tuple[ExpandSite, ...],
    parents: set[str],
    xcom: dict[str, dict[str, str]],
    scope: TemplateScope,
) -> dict:
    """Return a deep copy with the listed strings rendered once.

    Inserted text is not scanned again. A site whose path is absent is skipped.
    The input dict and its nested lists are not mutated.
    """
    rendered = copy.deepcopy(config)
    for site in sites:
        _walk(
            rendered,
            site.path,
            partial(
                _render_site_value,
                site.quote,
                parents=parents,
                xcom=xcom,
                scope=scope,
            ),
        )
    return rendered


def _walk(node: object, path: tuple[str, ...], visit: Callable[[str], str | None]) -> None:
    if not path:
        return
    step, rest = path[0], path[1:]
    if step == "*":
        if isinstance(node, list):
            for item in node:
                _walk(item, rest, visit)
        return
    if not isinstance(node, dict) or step not in node:
        return
    if rest:
        _walk(node[step], rest, visit)
        return
    value = node[step]
    if not isinstance(value, str):
        return
    replacement = visit(value)
    if replacement is not None:
        node[step] = replacement


def _render_site_value(
    quote: Quote,
    value: str,
    *,
    parents: set[str],
    xcom: dict[str, dict[str, str]],
    scope: TemplateScope,
) -> str | None:
    if "{{" not in value:
        return None
    return _render_field(quote, value, parents=parents, xcom=xcom, scope=scope)


def _check_value(value: str, *, parents: set[str], scope: TemplateScope) -> None:
    for match in _PLACEHOLDER.finditer(value):
        _check_match(match, parents=parents, scope=scope)


def _render_field(
    field: Quote,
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


def _quote_input(field: Quote, name: str, bound: BoundInput) -> str:
    match field:
        case "command":
            return _quote_command(bound)
        case "code":
            return _quote_code(bound)
        case "sql":
            return _quote_sql(name, bound)
        case "plain":
            return _quote_plain(bound)
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


def _quote_plain(bound: BoundInput) -> str:
    if bound.masked:
        return _MASK
    match bound.type:
        case "string" | "file":
            return _text(bound)
        case "number":
            if bound.empty:
                return ""
            return _number_text(bound.value)
        case "boolean":
            if bound.empty:
                return ""
            return "true" if bound.value is True else "false"
        case "string[]":
            return ", ".join(_string_items(bound))
        case "number[]":
            return ", ".join(_number_text(item) for item in _number_items(bound))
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
