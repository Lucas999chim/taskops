"""Read and write server-wide switches stored in ``system_settings``.

The API reads the value on each request, so a change applies to every replica
on its next request with no restart. Missing rows mean the documented default.
"""

from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy.orm import Session

from app.models.system_setting import SystemSetting

SHOW_BUILTIN_EXAMPLES = "show_builtin_examples"
DEFAULT_SHOW_BUILTIN_EXAMPLES = True

SCHEDULER_MAINTENANCE = "scheduler_maintenance"
SCHEDULER_REASON_MAX_CHARS = 240


def get_setting(session: Session, key: str, default: object = None) -> object:
    row = session.get(SystemSetting, key)
    return default if row is None or row.value is None else row.value


def ensure_setting(session: Session, key: str, default: object) -> SystemSetting:
    """Insert the documented default once; an existing row is never touched."""
    row = session.get(SystemSetting, key)
    if row is None:
        row = SystemSetting(key=key, value=default)
        session.add(row)
        session.flush()
    return row


def set_setting(session: Session, key: str, value: object) -> SystemSetting:
    row = session.get(SystemSetting, key)
    if row is None:
        row = SystemSetting(key=key, value=value)
        session.add(row)
    else:
        row.value = value
    session.flush()
    return row


def show_builtin_examples(session: Session) -> bool:
    """Whether the seeded Examples folder and tasks appear in task lists."""
    value = get_setting(session, SHOW_BUILTIN_EXAMPLES, DEFAULT_SHOW_BUILTIN_EXAMPLES)
    # Only a real boolean switches visibility off; a malformed value keeps the
    # safe, documented default instead of hiding tasks by accident.
    return value if isinstance(value, bool) else DEFAULT_SHOW_BUILTIN_EXAMPLES


def default_scheduler_maintenance() -> dict:
    return {"paused": False, "reason": "", "paused_by": None, "paused_at": None}


def iso_utc_timestamp(value: datetime) -> str:
    """Serialize an instant as timezone-aware UTC ISO-8601."""
    aware = (
        value.replace(tzinfo=timezone.utc)
        if value.tzinfo is None
        else value.astimezone(timezone.utc)
    )
    return aware.isoformat()


def _aware_utc_timestamp(value: object) -> str | None:
    """Normalize a stored ISO timestamp, treating legacy naive values as UTC."""
    if not isinstance(value, str):
        return None
    raw = value.strip()
    if raw == "":
        return None
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    return iso_utc_timestamp(parsed)


def bounded_scheduler_reason(value: object) -> str:
    """Strip and bound a maintenance reason so the banner and audit stay small."""
    if not isinstance(value, str):
        return ""
    return value.strip()[:SCHEDULER_REASON_MAX_CHARS]


def scheduler_maintenance(session: Session) -> dict:
    """Current scheduler maintenance switch.

    Only a stored ``paused: true`` pauses the scheduler; a missing row or a
    malformed value means not paused so a bad write can never stop schedules.
    """
    value = get_setting(session, SCHEDULER_MAINTENANCE, None)
    if not isinstance(value, dict) or value.get("paused") is not True:
        return default_scheduler_maintenance()
    paused_by = value.get("paused_by")
    return {
        "paused": True,
        "reason": bounded_scheduler_reason(value.get("reason")),
        "paused_by": paused_by if isinstance(paused_by, str) else None,
        "paused_at": _aware_utc_timestamp(value.get("paused_at")),
    }


def scheduler_maintenance_banner(session: Session) -> dict:
    """Compact switch read by every signed-in user for the shell banner."""
    state = scheduler_maintenance(session)
    return {
        "paused": state["paused"],
        "reason": state["reason"],
        "paused_at": state["paused_at"],
    }
