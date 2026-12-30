"""Revocable login session. The raw token is never stored."""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, DateTime, Index, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class AuthSession(Base):
    __tablename__ = "auth_sessions"
    __table_args__ = (
        Index("ix_auth_sessions_expires_at", "expires_at"),
        Index("ix_auth_sessions_last_used_at", "last_used_at"),
        Index("ix_auth_sessions_revoked_at", "revoked_at"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    username: Mapped[str] = mapped_column(String(255), nullable=False)
    role: Mapped[str] = mapped_column(String(32), nullable=False)
    auth_source: Mapped[str] = mapped_column(String(16), nullable=False)
    # Identity claim captured at LDAP login. Authorization is not stored in the
    # session: every request resolves `user_identities.is_global_admin`, the LDAP
    # allowlist, and Teams plus Folder/Task ACLs. Only the immutable group list
    # is kept here as the claim returned by the directory.
    ldap_groups: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime,
        server_default=func.now(),
        nullable=False,
    )
    # Absolute expiry, fixed when the session is issued. NULL marks a row
    # created before session lifetimes existed; those rows are rejected.
    expires_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    # Last accepted request. Updated at most once per minute. NULL marks a
    # legacy row and is rejected for the same reason as a NULL expires_at.
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
