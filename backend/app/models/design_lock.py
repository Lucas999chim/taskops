"""Soft edit lease on one Dag's Design draft.

One row per Dag, created on the first claim. A missing row is free. Lapsed is
derived (``expires_at <= now``) and never stored. A lapsed row still names its
last holder so that tab can resume without a reload when nobody came between.
Only the sha256 of the tab's lease key is stored.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class DesignLock(Base):
    __tablename__ = "design_locks"
    __table_args__ = (
        CheckConstraint(
            "(holder_key_hash IS NULL AND holder_username IS NULL"
            " AND expires_at IS NULL AND acquired_at IS NULL)"
            " OR (holder_key_hash IS NOT NULL AND holder_username IS NOT NULL"
            " AND expires_at IS NOT NULL AND acquired_at IS NOT NULL)",
            name="ck_design_locks_holder_complete",
        ),
    )

    dag_id: Mapped[int] = mapped_column(ForeignKey("dags.id"), primary_key=True)
    holder_key_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # The shown name. There is no separate display-name field.
    holder_username: Mapped[str | None] = mapped_column(String(255), nullable=True)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    acquired_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
