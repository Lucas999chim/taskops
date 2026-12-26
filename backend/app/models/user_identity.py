from __future__ import annotations

from datetime import datetime

from sqlalchemy import Boolean, DateTime, String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin


class UserIdentity(Base, TimestampMixin):
    """One directory row for every person who can sign in.

    Local accounts exist before first login. LDAP identities are inserted on
    their first successful login. The enabled flag is the single switch for
    both sources; auth checks read it on every request.
    """

    __tablename__ = "user_identities"

    id: Mapped[int] = mapped_column(primary_key=True)
    username: Mapped[str] = mapped_column(String(255), unique=True, nullable=False, index=True)
    auth_source: Mapped[str] = mapped_column(String(16), nullable=False, default="local")
    is_active: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="true"
    )
    is_global_admin: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="false"
    )
    first_login_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
