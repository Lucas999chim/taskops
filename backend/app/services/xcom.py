"""Per-run XCom: a key/value dict pushed by an upstream node.

This is not a variable store. Values live only while that run is executing.
A node pushes by printing ``XCOM {"key": "value"}``. A direct downstream node
reads one key with ``{{ xcom.<node_id>.<key> }}`` inside ``command``, ``code``,
or ``sql``. Stdout is not copied into env or stdin. Attempt logs prefix each
line with a timestamp and level; parsing uses the message after that prefix.
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path

from app.services.logs import log_message

_KEY = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_PLACEHOLDER = re.compile(
    r"\{\{\s*xcom\.([A-Za-z0-9_-]+)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}"
)
_MAX_KEYS = 32
_MAX_VALUE = 4096
_FIELDS = ("command", "code", "sql")


class XcomError(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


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


def check_template_parents(config: dict, *, parents: set[str]) -> None:
    """Reject a placeholder whose node is not a direct parent.

    Dry-run does not execute upstream, so a missing value is not an error.
    A reference that could never resolve still fails.
    """
    for field in _FIELDS:
        value = config.get(field)
        if not isinstance(value, str):
            continue
        for match in _PLACEHOLDER.finditer(value):
            node_id = match.group(1)
            if node_id not in parents:
                raise XcomError(f"xcom upstream is not a direct parent: {node_id}")


def render_templates(
    config: dict,
    *,
    parents: set[str],
    xcom: dict[str, dict[str, str]],
) -> dict:
    """Replace placeholders in command, code, and sql. Other fields stay put."""
    rendered = dict(config)

    def replace(match: re.Match[str]) -> str:
        node_id, key = match.group(1), match.group(2)
        if node_id not in parents:
            raise XcomError(f"xcom upstream is not a direct parent: {node_id}")
        values = xcom.get(node_id)
        if values is None or key not in values:
            raise XcomError(f"xcom missing: {node_id}.{key}")
        return values[key]

    for field in _FIELDS:
        value = rendered.get(field)
        if not isinstance(value, str) or "{{" not in value:
            continue
        rendered[field] = _PLACEHOLDER.sub(replace, value)
    return rendered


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
