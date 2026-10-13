"""Clear admission rules. This does not cascade or delete runs.

Clear is refused while status is queued or running. The dialog defaults to
cascading downstream, and the caller may turn that off. The confirm text must
match ``CLEAR_CONFIRM_TEXT`` exactly. Executing the cascade is out of scope.
"""

from __future__ import annotations

from dataclasses import dataclass

from app.models.run import (
    CLEAR_BLOCKED_STATUSES,
    CLEAR_CASCADE_DEFAULT,
    CLEAR_CONFIRM_TEXT,
    RunStatus,
)


@dataclass(frozen=True)
class ClearDecision:
    allowed: bool
    reason: str | None
    cascade: bool
    confirm_text: str


def evaluate_clear(
    *,
    status: RunStatus,
    confirm_text: str,
    cascade: bool = CLEAR_CASCADE_DEFAULT,
) -> ClearDecision:
    if status in CLEAR_BLOCKED_STATUSES:
        return ClearDecision(
            allowed=False,
            reason="clear_refused_while_queued_or_running",
            cascade=cascade,
            confirm_text=confirm_text,
        )
    if confirm_text != CLEAR_CONFIRM_TEXT:
        return ClearDecision(
            allowed=False,
            reason="confirm_text_mismatch",
            cascade=cascade,
            confirm_text=confirm_text,
        )
    return ClearDecision(
        allowed=True,
        reason=None,
        cascade=cascade,
        confirm_text=confirm_text,
    )
