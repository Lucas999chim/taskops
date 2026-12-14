"""Deadline resolution shared by the sequential and node executors.

The ADR makes a deadline opt-in in every mode:

* ``config.timeout_seconds`` wins when the key is present; ``null``, a blank
  string, and ``0`` all mean no deadline and never fall back to a default;
* otherwise ``NODE_DEFAULT_TIMEOUT_SECONDS``;
* otherwise ``OPERATOR_TIMEOUT_SECONDS``;
* otherwise there is no deadline.

Both environment defaults are ``0`` by default. A value of ``0`` means no
deadline, not "fall back to the next source". Any non-zero value is clamped to
``OPERATOR_TIMEOUT_MAX_SECONDS``. ``None`` is the only unbounded marker, so
``Budget.start(0)`` can never mark a node as already expired.
"""

from __future__ import annotations

import math
from collections.abc import Mapping

from app.config import get_settings


def effective_timeout(config: Mapping[str, object] | None) -> float | None:
    """Return the wall-clock deadline in seconds, or ``None`` for unbounded."""
    settings = get_settings()
    raw: object
    if config is not None and "timeout_seconds" in config:
        raw = config.get("timeout_seconds")
    elif settings.node_default_timeout_seconds:
        raw = settings.node_default_timeout_seconds
    elif settings.operator_timeout_seconds:
        raw = settings.operator_timeout_seconds
    else:
        return None
    value = _number(raw)
    if value is None or value <= 0:
        return None
    return min(value, float(settings.operator_timeout_max_seconds))


def _number(raw: object) -> float | None:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    try:
        value = float(raw)
    except (OverflowError, ValueError):
        # JSON can carry an integer too large for a float. The operators reject
        # it with an English reason; the engine must not crash computing a
        # deadline first.
        return None
    if not math.isfinite(value):
        return None
    return value
