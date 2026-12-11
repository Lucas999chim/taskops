"""Shared limits for operators that poke once per worker wake.

A sensor returns ``reschedule`` instead of holding a worker slot. The engine
owns the deadline, the bound on ``sensor_state``, the log throttle, and the
``soft_fail`` timeout target; these helpers only validate the two engine keys
and compute how much of the original deadline one poke may use.
"""

from __future__ import annotations

import json
import math
from datetime import datetime, timezone
from pathlib import Path

from app.services.operators.binding import AttemptCtx
from app.services.reschedule import remaining_timeout
from app.services.timeouts import effective_timeout

DEFAULT_POKE_INTERVAL_SECONDS = 30
MIN_POKE_INTERVAL_SECONDS = 5
MAX_POKE_INTERVAL_SECONDS = 86_400
RESULT_FILE_NAME = ".taskops-sensor-result.json"


class SensorConfigRejected(Exception):
    """The sensor controls cannot run a safe, bounded wait."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def bounded_interval(raw: object) -> float:
    """Return one poke interval in seconds, or refuse it.

    ``None`` means the default. A bool is rejected because Python treats it as
    an int. Non-finite floats and anything outside 5..86400 are refused.
    """
    if raw is None:
        return DEFAULT_POKE_INTERVAL_SECONDS
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise SensorConfigRejected(
            "poke_interval_seconds must be a number between 5 and 86400"
        )
    value = float(raw)
    if (
        not math.isfinite(value)
        or value < MIN_POKE_INTERVAL_SECONDS
        or value > MAX_POKE_INTERVAL_SECONDS
    ):
        raise SensorConfigRejected(
            "poke_interval_seconds must be a number between 5 and 86400"
        )
    return value


def soft_fail_flag(raw: object) -> bool:
    if raw is None:
        return False
    if not isinstance(raw, bool):
        raise SensorConfigRejected("soft_fail must be true or false")
    return raw


def first_round(sensor_state: dict | None) -> bool:
    """True until the engine has parked this attempt at least once."""
    if not isinstance(sensor_state, dict):
        return True
    return sensor_state.get("__round__") in (None, 0, "0")


def poke_timeout(ctx: AttemptCtx) -> float | None:
    """The deadline one poke may use.

    The node executor passes ``timeout_seconds=None`` because the slot owns the
    only clock. In that mode the remaining part of the node's configured
    deadline becomes the per-poke cap. The sequential executor already has the
    effective timeout on the context.
    """
    if not ctx.node_mode:
        return ctx.timeout_seconds
    timeout = effective_timeout(ctx.config)
    started = ctx.first_started_at or datetime.now(timezone.utc)
    return remaining_timeout(started, timeout)


def result_path(workdir: str) -> Path:
    """Per-attempt result carrier for one sensor poke.

    The child process writes this file and the parent reads it, so the value
    never has to pass through stdout and never appears in the attempt log.
    """
    return Path(workdir) / RESULT_FILE_NAME


def read_result(path: Path) -> dict | None:
    """Read one sensor result file, or ``None`` when it is absent or invalid."""
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    return payload


__all__ = [
    "DEFAULT_POKE_INTERVAL_SECONDS",
    "MAX_POKE_INTERVAL_SECONDS",
    "MIN_POKE_INTERVAL_SECONDS",
    "RESULT_FILE_NAME",
    "SensorConfigRejected",
    "bounded_interval",
    "first_round",
    "poke_timeout",
    "read_result",
    "result_path",
    "soft_fail_flag",
]
