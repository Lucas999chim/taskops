"""Operator results. No credentials."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

OperatorStatus = Literal["success", "failed", "cancelled"]


@dataclass(frozen=True)
class OperatorOutcome:
    status: OperatorStatus
    message: str
    # Set when a branch comparison succeeds. "true" or "false" is the edge to walk.
    selected_edge: str | None = None
