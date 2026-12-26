"""Read and write server-wide switches stored in ``system_settings``.

The API reads the value on each request, so a change applies to every replica
on its next request with no restart. Missing rows mean the documented default.
"""

from __future__ import annotations

import re
from datetime import datetime, timezone

from sqlalchemy.orm import Session

from app.models.system_setting import SystemSetting

SHOW_BUILTIN_EXAMPLES = "show_builtin_examples"
DEFAULT_SHOW_BUILTIN_EXAMPLES = True

SCHEDULER_MAINTENANCE = "scheduler_maintenance"
SCHEDULER_REASON_MAX_CHARS = 240

APPEARANCE_SETTINGS = "appearance_settings"
DEFAULT_WORKSPACE_NAME = "TaskOps"
DEFAULT_WORKSPACE_TAGLINE = "Task control plane"
WORKSPACE_NAME_MAX_CHARS = 40
WORKSPACE_TAGLINE_MAX_CHARS = 80
_CONTROL_AND_SPACE_RE = re.compile(r"[\u0000-\u001f\u007f\s]+")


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
    return {
        "paused": False,
        "reason": "",
        "paused_by": None,
        "paused_at": None,
        "block_manual_triggers": False,
    }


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
        "block_manual_triggers": value.get("block_manual_triggers") is True,
    }


def scheduler_maintenance_banner(session: Session) -> dict:
    """Compact switch read by every signed-in user for the shell banner."""
    state = scheduler_maintenance(session)
    return {
        "paused": state["paused"],
        "reason": state["reason"],
        "paused_at": state["paused_at"],
        "block_manual_triggers": state["block_manual_triggers"],
    }


def sanitize_workspace_text(value: str) -> str:
    """Strip control characters and collapse whitespace into clean plain text."""
    return _CONTROL_AND_SPACE_RE.sub(" ", value).strip()


def default_appearance_settings() -> dict[str, str]:
    return {
        "workspace_name": DEFAULT_WORKSPACE_NAME,
        "workspace_tagline": DEFAULT_WORKSPACE_TAGLINE,
    }


def appearance_settings(session: Session) -> dict[str, str]:
    """Read public workspace identity metadata from ``system_settings``."""
    raw = get_setting(session, APPEARANCE_SETTINGS, None)
    defaults = default_appearance_settings()
    if not isinstance(raw, dict):
        return defaults
    name_raw = raw.get("workspace_name")
    if isinstance(name_raw, str):
        cleaned_name = sanitize_workspace_text(name_raw)[:WORKSPACE_NAME_MAX_CHARS].strip()
        name = cleaned_name or DEFAULT_WORKSPACE_NAME
    else:
        name = DEFAULT_WORKSPACE_NAME
    if "workspace_tagline" in raw and isinstance(raw.get("workspace_tagline"), str):
        tagline = sanitize_workspace_text(raw["workspace_tagline"])[
            :WORKSPACE_TAGLINE_MAX_CHARS
        ].strip()
    else:
        tagline = DEFAULT_WORKSPACE_TAGLINE
    return {"workspace_name": name, "workspace_tagline": tagline}


def save_appearance_settings(
    session: Session,
    *,
    workspace_name: str | None = None,
    workspace_tagline: str | None = None,
) -> dict[str, str]:
    """Validate, sanitize, and persist workspace identity settings."""
    current = appearance_settings(session)
    next_name = current["workspace_name"]
    next_tagline = current["workspace_tagline"]

    if workspace_name is not None:
        cleaned = sanitize_workspace_text(workspace_name)
        if not cleaned:
            raise ValueError("workspace name is required")
        if len(cleaned) > WORKSPACE_NAME_MAX_CHARS:
            raise ValueError(
                f"workspace name must be {WORKSPACE_NAME_MAX_CHARS} characters or fewer"
            )
        next_name = cleaned

    if workspace_tagline is not None:
        cleaned = sanitize_workspace_text(workspace_tagline)
        if len(cleaned) > WORKSPACE_TAGLINE_MAX_CHARS:
            raise ValueError(
                f"workspace tagline must be {WORKSPACE_TAGLINE_MAX_CHARS} characters or fewer"
            )
        next_tagline = cleaned

    payload = {
        "workspace_name": next_name,
        "workspace_tagline": next_tagline,
    }
    set_setting(session, APPEARANCE_SETTINGS, payload)
    return payload
