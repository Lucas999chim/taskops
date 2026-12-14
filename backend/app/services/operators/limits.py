"""Admission validation for the shared node timeout.

``timeout_seconds`` is part of every node definition, but it is not
operator-specific. This module holds the one rule applied when a definition is
saved, published, debugged, try-run, or dry-run:

* absent, ``null``, a blank string and ``0`` mean no deadline;
* a positive, finite number up to the configured maximum is a deadline;
* a bool, a non-blank string, ``NaN``, an infinity, a negative number, or a
  value above the maximum is refused with one English sentence.

Execution keeps its defensive behaviour: an old snapshot may still carry a bad
value, and ``effective_timeout`` falls back or clamps without raising. Nothing
here starts work or touches a credential.
"""

from __future__ import annotations

import math
from collections.abc import Mapping

from app.config import get_settings

# The editor ceiling and the largest value the setting accepts.
MAX_TIMEOUT_SECONDS = 86_400


def timeout_error(config: Mapping[str, object] | None) -> str | None:
    """Return the English timeout problem, or ``None`` when the value is valid."""
    if not isinstance(config, Mapping) or "timeout_seconds" not in config:
        return None
    raw = config.get("timeout_seconds")
    if raw is None:
        return None
    if isinstance(raw, str) and raw.strip() == "":
        return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return _message()
    try:
        value = float(raw)
    except (OverflowError, ValueError):
        return _message()
    maximum = _maximum()
    if not math.isfinite(value) or value < 0 or value > maximum:
        return _message()
    return None


def timeout_maximum() -> float:
    """The current admission ceiling, from ``OPERATOR_TIMEOUT_MAX_SECONDS``."""
    return _maximum()


def _maximum() -> float:
    value = float(get_settings().operator_timeout_max_seconds)
    return max(0.1, min(value, float(MAX_TIMEOUT_SECONDS)))


def _message() -> str:
    return f"timeout_seconds must be a finite number between 0 and {_shown(_maximum())}"


def _shown(value: float) -> str:
    return str(int(value)) if value.is_integer() else f"{value:g}"


__all__ = ["MAX_TIMEOUT_SECONDS", "timeout_error", "timeout_maximum"]
