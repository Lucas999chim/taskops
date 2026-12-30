"""Wait node: duration, schedule-relative, or an absolute target time.

The operator never starts a ``sleep`` child. A short cancel-aware loop keeps
the sequential executor compatible, while node mode evaluates the target in the
lightweight control lane and parks the attempt as ``rescheduled`` until then.
A debug or try-run pokes once and reports the would-be wake instead of waiting.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    failed_message,
    running_message,
    started_message,
    truncate_log_text,
)
from app.services.operators.types import OperatorOutcome
from app.services.reschedule import aware

OPERATOR = "timedelta"
WAIT_MODES = ("duration", "relative_schedule", "target_time")
DEFAULT_MODE = "duration"
# A year is already far beyond any useful wait and keeps datetime arithmetic
# comfortably inside the datetime range.
MAX_WAIT_SECONDS = 31_536_000


class WaitRejected(Exception):
    """A configuration the Wait node cannot evaluate."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class WaitSpec:
    mode: str
    target: datetime
    detail: str
    summary: str


def _seconds(raw: object) -> float | None:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    value = float(raw)
    if value < 0 or value != value or value in (float("inf"), float("-inf")):
        return None
    return value


def _bounded_seconds(raw: object, field: str) -> float:
    value = _seconds(raw)
    if value is None:
        raise WaitRejected(f"{field} must be a number >= 0")
    if value > MAX_WAIT_SECONDS:
        raise WaitRejected(f"{field} must not exceed {MAX_WAIT_SECONDS} seconds")
    return value


def _format_seconds(value: float) -> str:
    text = f"{value:.6f}".rstrip("0").rstrip(".")
    return text or "0"


def resolve_wait(
    config: dict,
    *,
    first_started_at: datetime | None,
    run_scheduled_for: datetime | None,
    run_created_at: datetime | None,
    now: datetime | None = None,
    mask_target: bool = False,
) -> WaitSpec:
    """Resolve a Wait configuration into one aware UTC target time.

    ``mask_target`` hides the displayed ``target_time`` in ``detail`` and
    ``summary`` as ``***``. Callers set it when the target came from a secret
    Variable or sensitive input, so reformatting the timestamp to UTC cannot
    leak the resolved value through logs or persisted summaries.
    """
    moment = aware(now) or datetime.now(timezone.utc)
    mode = config.get("mode", DEFAULT_MODE)
    if mode not in WAIT_MODES:
        raise WaitRejected("mode must be duration, relative_schedule, or target_time")
    if mode == "duration":
        seconds = _bounded_seconds(config.get("seconds"), "seconds")
        base = aware(first_started_at) or moment
        try:
            target = base + timedelta(seconds=seconds)
        except (OverflowError, ValueError):
            raise WaitRejected("seconds is outside the supported datetime range") from None
        label = _format_seconds(seconds)
        return WaitSpec(
            mode=mode,
            target=target,
            detail=f"wait {label}s",
            summary=f"wait {label}s from first start",
        )
    if mode == "relative_schedule":
        offset = _bounded_seconds(config.get("offset_seconds"), "offset_seconds")
        base = aware(run_scheduled_for) or aware(run_created_at) or moment
        try:
            target = base + timedelta(seconds=offset)
        except (OverflowError, ValueError):
            raise WaitRejected(
                "offset_seconds is outside the supported datetime range"
            ) from None
        label = _format_seconds(offset)
        return WaitSpec(
            mode=mode,
            target=target,
            detail=f"wait {label}s after the schedule time",
            summary=f"wait until schedule + {label}s",
        )
    raw = config.get("target_time")
    if not isinstance(raw, str) or raw.strip() == "":
        raise WaitRejected("target_time is required")
    zone_name = config.get("timezone", "UTC")
    if not isinstance(zone_name, str) or zone_name.strip() == "":
        zone_name = "UTC"
    zone_name = zone_name.strip()
    try:
        zone = ZoneInfo(zone_name)
    except (ZoneInfoNotFoundError, ValueError):
        raise WaitRejected("timezone is not a known IANA zone") from None
    try:
        parsed = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    except ValueError:
        raise WaitRejected("target_time must be an ISO-8601 datetime") from None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=zone)
    try:
        target = parsed.astimezone(timezone.utc)
    except (OverflowError, ValueError):
        raise WaitRejected("target_time is outside the supported datetime range") from None
    shown = "***" if mask_target else target.isoformat()
    return WaitSpec(
        mode=mode,
        target=target,
        detail=f"wait until {shown}",
        summary=f"wait until {shown}",
    )


def run_timedelta(
    *,
    config: dict,
    log_path,
    cancel,
    timeout_seconds: float | None,
    preview: bool = False,
    first_started_at: datetime | None = None,
    run_scheduled_for: datetime | None = None,
    run_created_at: datetime | None = None,
    visible: dict | None = None,
) -> OperatorOutcome:
    append_log(log_path, started_message(OPERATOR), level="INFO")
    # A Wait whose rendered config differs once secret values are masked has a
    # secret-derived target: hide the displayed time in logs and summaries.
    mask_target = visible is not None and visible != config
    try:
        spec = resolve_wait(
            config,
            first_started_at=first_started_at,
            run_scheduled_for=run_scheduled_for,
            run_created_at=run_created_at,
            mask_target=mask_target,
        )
    except WaitRejected as exc:
        append_log(log_path, failed_message(OPERATOR, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=False)
    append_log(log_path, running_message(OPERATOR, spec.detail), level="INFO")
    if preview:
        shown = "***" if mask_target else spec.target.isoformat()
        append_log(
            log_path,
            f"preview: would reschedule until {shown}; "
            "debug/try run does not wait",
            level="INFO",
        )
        return OperatorOutcome(
            "reschedule",
            spec.summary,
            wake_at=spec.target,
            sensor_state={"summary": spec.summary},
            summary=spec.summary,
            retryable=False,
        )
    started = time.monotonic()
    while True:
        if cancel.cancelled:
            append_log(log_path, cancelled_message(OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")
        if timeout_seconds is not None and time.monotonic() - started >= timeout_seconds:
            if config.get("soft_fail") is True:
                append_log(log_path, skipped_message("timeout; soft_fail"), level="INFO")
                return OperatorOutcome("skipped", "timeout", retryable=False)
            append_log(
                log_path,
                failed_message(OPERATOR, "timeout; process group killed"),
                level="ERROR",
            )
            return OperatorOutcome("failed", "timeout", retryable=False)
        remaining = (spec.target - datetime.now(timezone.utc)).total_seconds()
        if remaining <= 0:
            break
        pause = min(remaining, 0.2)
        if timeout_seconds is not None:
            pause = min(pause, max(0.0, timeout_seconds - (time.monotonic() - started)))
        if pause <= 0:
            continue
        if cancel.wait(pause):
            append_log(log_path, cancelled_message(OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")
    append_log(log_path, exited_message(OPERATOR, 0, spec.detail), level="INFO")
    return OperatorOutcome("success", "completed")


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    return run_timedelta(
        config=dict(ctx.config),
        log_path=ctx.log_path,
        cancel=ctx.cancel,
        timeout_seconds=ctx.timeout_seconds,
        preview=ctx.preview,
        first_started_at=ctx.first_started_at,
        run_scheduled_for=ctx.run_scheduled_for,
        run_created_at=ctx.run_created_at,
        visible=dict(ctx.visible) if isinstance(ctx.visible, dict) else None,
    )


def check(config: dict, _env: CheckEnv) -> str | None:
    target = config.get("target_time")
    if isinstance(target, str) and "{{" in target:
        # Dry-run checks the template separately; its value is not available.
        return None
    try:
        resolve_wait(
            config,
            first_started_at=None,
            run_scheduled_for=None,
            run_created_at=None,
        )
    except WaitRejected as exc:
        return f"timedelta: {truncate_log_text(exc.reason)}"
    return None
