"""Read and write server-wide switches stored in ``system_settings``.

The API reads the value on each request, so a change applies to every replica
on its next request with no restart. Missing rows mean the documented default.
"""

from __future__ import annotations

from sqlalchemy.orm import Session

from app.models.system_setting import SystemSetting

SHOW_BUILTIN_EXAMPLES = "show_builtin_examples"
DEFAULT_SHOW_BUILTIN_EXAMPLES = True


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
