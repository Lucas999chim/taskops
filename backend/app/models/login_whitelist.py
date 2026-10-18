"""LDAP usernames allowed to sign in.

Login reads this table after a successful LDAP bind and before role mapping.
An empty table means no LDAP user can sign in. The local emergency admin
returns earlier in ``authenticate`` and never reaches this check.

``username`` is stored and compared exactly as sent: no trimming and no case
folding. SQLite compares TEXT with BINARY collation, so the unique index and
the login lookup are both exact and case-sensitive. "Alice" and "alice" are
two entries.
"""

from __future__ import annotations

from sqlalchemy import String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin


class LoginWhitelistEntry(Base, TimestampMixin):
    __tablename__ = "login_whitelist"

    id: Mapped[int] = mapped_column(primary_key=True)
    # The unique index serves the per-login point lookup and rejects duplicates.
    username: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
