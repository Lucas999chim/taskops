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


def touch_login(
    session: Session,
    username: str,
    auth_source: str,
    *,
    now: datetime | None = None,
) -> UserIdentity:
    """Insert or update the directory row after a successful sign-in."""
    moment = now or utcnow()
    row = identity(session, username)
    if row is None:
        row = UserIdentity(
            username=username,
            auth_source=auth_source,
            is_active=True,
            first_login_at=moment,
            last_login_at=moment,
        )
        session.add(row)
    else:
        row.auth_source = auth_source
        if row.first_login_at is None:
            row.first_login_at = moment
        row.last_login_at = moment
    session.flush()
    return row


def ensure_identity(
    session: Session,
    username: str,
    auth_source: str = "local",
) -> UserIdentity:
    """Create a local directory row without recording a login."""
    row = identity(session, username)
    if row is None:
        row = UserIdentity(
            username=username,
            auth_source=auth_source,
            is_active=True,
        )
        session.add(row)
        session.flush()
    return row


def set_active(session: Session, row: UserIdentity, enabled: bool) -> None:
    row.is_active = enabled
    session.flush()
