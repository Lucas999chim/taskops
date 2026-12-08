from __future__ import annotations

from datetime import datetime

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

SLOT_WAITING = "waiting"
SLOT_HELD = "held"


class ConnectionSlot(Base):
    __tablename__ = "connection_slots"
    __table_args__ = (
        CheckConstraint("state IN ('waiting', 'held')", name="ck_connection_slots_state"),
        CheckConstraint(
            "connection_kind IN ('data_source', 'host', 'http_connection', 'smtp_connection')",
            name="ck_connection_slots_kind",
        ),
        Index("ix_connection_slots_run_state", "run_id", "state"),
        Index("ix_connection_slots_target", "connection_kind", "connection_id", "state"),
        # A custom operator may hold several connections at once. One attempt
        # still cannot duplicate the same target.
        UniqueConstraint(
            "attempt_id",
            "connection_kind",
            "connection_id",
            name="uq_connection_slots_attempt_target",
        ),
    )

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=True)
    attempt_id: Mapped[int] = mapped_column(
        ForeignKey("attempts.id"), nullable=False, index=True
    )
    run_id: Mapped[int] = mapped_column(ForeignKey("runs.id"), nullable=False, index=True)
    worker_id: Mapped[str] = mapped_column(String(255), nullable=False)
    connection_kind: Mapped[str] = mapped_column(String(16), nullable=False)
    connection_id: Mapped[int] = mapped_column(Integer, nullable=False)
    state: Mapped[str] = mapped_column(String(8), nullable=False)
    polled_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now(), nullable=False)
