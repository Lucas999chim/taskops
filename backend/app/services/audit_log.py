"""Append-only audit writes.

Updates and deletes are rejected by ORM events and by PostgreSQL triggers created
in ``init_db``. This module only inserts.
"""

from __future__ import annotations

from sqlalchemy.orm import Session

from app.models.audit import Audit

TRIGGER = "trigger"
TRIGGER_REJECTED = "trigger_rejected"
SCHEDULE_UPDATED = "schedule_updated"
CLEAR = "clear"
CLEAR_REJECTED = "clear_rejected"
EXECUTE = "execute"
STALE_FAILED = "stale_failed"
RETENTION_SWEEP = "retention_sweep"
MARK_SUCCESS = "mark_success"
DEBUG_PRUNE = "debug_prune"
VERSION_ACTIVATED = "version_activated"
TASK_DISABLED = "task_disabled"
TASK_ENABLED = "task_enabled"
TASK_IMPORTED = "task_imported"
TASK_CLONED = "task_cloned"
FAILURE_ALERTS_UPDATED = "failure_alerts_updated"
ALERT_SENT = "alert_sent"
ALERT_FAILED = "alert_failed"
SLA_ALERT_SENT = "sla_alert_sent"
SLA_ALERT_FAILED = "sla_alert_failed"
SCHEDULER_PAUSED = "scheduler_paused"
SCHEDULER_RESUMED = "scheduler_resumed"
BRAND_ICON_UPDATED = "brand_icon_updated"
BRAND_ICON_RESET = "brand_icon_reset"
APPEARANCE_UPDATED = "appearance_updated"


def append_audit(
    session: Session,
    *,
    actor: str,
    action: str,
    resource_type: str,
    resource_id: str | None,
    detail: dict | None = None,
) -> Audit:
    row = Audit(
        actor=actor,
        action=action,
        resource_type=resource_type,
        resource_id=resource_id,
        detail=detail,
    )
    session.add(row)
    session.flush()
    return row
