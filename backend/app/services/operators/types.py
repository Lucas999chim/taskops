"""Operator results. No credentials."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Literal

OperatorStatus = Literal["success", "failed", "cancelled", "reschedule", "skipped"]


@dataclass(frozen=True)
class OperatorOutcome:
    status: OperatorStatus
    message: str
    # Set when a branch comparison succeeds. "true" or "false" is the edge to walk.
    selected_edge: str | None = None
    # Set when a python_branch succeeds. Direct downstream node ids to keep;
    # an empty tuple skips every direct child.
    selected_downstream: tuple[str, ...] | None = None
    # Phase 5 node retries: a failed executable operator may be retried when
    # the failure is transient. Deterministic validation, template, timeout,
    # cancel, and refused-operator outcomes set this false.
    retryable: bool = True
    # Reschedule outcome. ``wake_at`` is an aware datetime. ``sensor_state``
    # is operator-owned state that survives the wake; the engine bounds it.
    wake_at: datetime | None = None
    sensor_state: dict = field(default_factory=dict)
    # One short human line for the attempt log, shown only when it changes.
    summary: str | None = None
    # Timeout handling for a rescheduled operator: true lands on skipped.
    soft_fail: bool = False
