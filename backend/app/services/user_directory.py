"""Unified local + LDAP user directory and enabled-account checks."""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.user_identity import UserIdentity
from app.services.lifecycle import utcnow


def identity(session: Session, username: str) -> UserIdentity | None:
    return session.scalar(
        select(UserIdentity).where(UserIdentity.username == username)
    )


def is_active(session: Session, username: str) -> bool:
    """An unknown username is allowed to continue so old data never locks out."""
    row = identity(session, username)
    return row is None or bool(row.is_active)


def is_user_global_admin(session: Session, username: str) -> bool:
    """Read the global admin flag from the unified user directory."""
    row = identity(session, username)
    return bool(row is not None and row.is_global_admin)


def touch_login(
    session: Session,
    username: str,
    auth_source: str,
    *,
    now: datetime | None = None,
    is_global_admin: bool | None = None,
) -> UserIdentity:
    """Insert or update the directory row after a successful sign-in."""
    moment = now or utcnow()
    row = identity(session, username)
    if row is None:
        row = UserIdentity(
            username=username,
            auth_source=auth_source,
            is_active=True,
            is_global_admin=bool(is_global_admin) if is_global_admin is not None else False,
            first_login_at=moment,
            last_login_at=moment,
        )
        session.add(row)
    else:
        row.auth_source = auth_source
        if is_global_admin is True and not row.is_global_admin:
            row.is_global_admin = True
        if row.first_login_at is None:
            row.first_login_at = moment
        row.last_login_at = moment
    session.flush()
    return row


def ensure_identity(
    session: Session,
    username: str,
    auth_source: str = "local",
    *,
    is_global_admin: bool | None = None,
) -> UserIdentity:
    """Create a directory row without recording a login."""
    row = identity(session, username)
    if row is None:
        row = UserIdentity(
            username=username,
            auth_source=auth_source,
            is_active=True,
            is_global_admin=bool(is_global_admin) if is_global_admin is not None else False,
        )
        session.add(row)
        session.flush()
    elif is_global_admin is not None:
        row.is_global_admin = bool(is_global_admin)
        session.flush()
    return row


def set_active(session: Session, row: UserIdentity, enabled: bool) -> None:
    row.is_active = enabled
    session.flush()
