"""Small server-wide settings that must be shared by every API replica.

Only values with an operator-facing switch belong here. Runtime configuration
(secrets, database URLs, limits) stays in environment settings; this table is
for decisions a global admin changes from the Admin page and every process must
read on its next request.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, DateTime, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class SystemSetting(Base):
    __tablename__ = "system_settings"

    # Stable dotted key, for example ``show_builtin_examples``.
    key: Mapped[str] = mapped_column(String(128), primary_key=True)
    # JSON so a future setting can be a list or object without a migration.
    value: Mapped[object] = mapped_column(JSON, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime,
        server_default=func.now(),
        onupdate=func.now(),
        nullable=False,
    )
