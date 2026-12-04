"""Single-row global counter for running executable nodes.

The counter is an optimization for the global cap check, not the source of
truth for whether a node is running; the attempts table is. Phase 2 only
defines and seeds the row; claims reconcile it in later phases.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, Integer, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

RUNTIME_COUNTER_ID = 1


class RuntimeCounter(Base):
    __tablename__ = "runtime_counters"
    __table_args__ = (
        CheckConstraint("id = 1", name="ck_runtime_counters_single_row"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=RUNTIME_COUNTER_ID)
    running_nodes: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=0,
        server_default="0",
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
    )
