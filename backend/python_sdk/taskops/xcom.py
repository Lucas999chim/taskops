"""XCom helpers compatible with the existing node protocol.

A node publishes by printing ``XCOM {"key": "value"}``. The existing parser
reads the last occurrence of each key. ``get_xcom`` reads only direct parents'
values from ``TASKOPS_XCOM_JSON``, so a script cannot see a sibling that is not
upstream of it.
"""

from __future__ import annotations

import json
import os
import re

from .errors import XcomLookupError

_KEY = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def _values() -> dict[str, dict[str, object]]:
    raw = os.environ.get("TASKOPS_XCOM_JSON", "").strip()
    if raw == "":
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    if not isinstance(parsed, dict):
        return {}
    return {
        str(node): dict(values)
        for node, values in parsed.items()
        if isinstance(values, dict)
    }


def get_xcom(
    node_id: str | None = None,
    key: str | None = None,
    default: object = None,
) -> object:
    """Read one parent value, one parent's values, or every parent's values.

    * ``get_xcom()`` returns ``{node_id: {key: value}}`` for every direct parent.
    * ``get_xcom("up")`` returns that parent's values.
    * ``get_xcom("up", "token")`` returns one value.
    * ``get_xcom(key="token")`` searches parents and fails if two publish it.
    """
    values = _values()
    if node_id is None:
        if key is None:
            return values
        found = [node for node, items in values.items() if key in items]
        if not found:
            return _fallback(default, node_id, key)
        if len(found) > 1:
            raise XcomLookupError(
                f"xcom key {key!r} is published by more than one parent: {', '.join(sorted(found))}"
            )
        return values[found[0]][key]
    if node_id not in values:
        return _fallback(default, node_id, key)
    items = values[node_id]
    if key is None:
        return items
    if key not in items:
        return _fallback(default, node_id, key)
    return items[key]


def _fallback(default: object, node_id: str | None, key: str | None) -> object:
    return default


def push_xcom(**kwargs: object) -> None:
    """Publish scalar values through the existing ``XCOM`` stdout protocol."""
    payload: dict[str, object] = {}
    for key, value in kwargs.items():
        if _KEY.fullmatch(key) is None:
            raise ValueError(f"xcom key is invalid: {key!r}")
        if not isinstance(value, (str, int, float, bool)):
            raise TypeError(f"xcom value must be a string, number, or boolean: {key}")
        if isinstance(value, float) and (value != value or value in (float("inf"), float("-inf"))):
            raise ValueError(f"xcom value is not finite: {key}")
        payload[key] = value
    if not payload:
        return
    print("XCOM " + json.dumps(payload, separators=(",", ":"), ensure_ascii=False), flush=True)
