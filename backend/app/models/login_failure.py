"""Login failure counters shared by every API worker.

A row is one ``(scope, key)`` counter for a fixed window: ``scope=username``
or ``scope=ip``. The counter resets in place when the window expires, and
expired rows are deleted lazily when the next failure is recorded.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class LoginFailure(Base):
    __tablename__ = "login_failures"
    __table_args__ = (
        CheckConstraint(
            "scope IN ('username', 'ip')",
            name="ck_login_failures_scope",
        ),
    )

    scope: Mapped[str] = mapped_column(String(16), primary_key=True)
    key: Mapped[str] = mapped_column(String(255), primary_key=True)
    window_start: Mapped[datetime] = mapped_column(DateTime, nullable=False, index=True)
    count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
