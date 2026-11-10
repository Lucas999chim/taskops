"""One node attempt's seat, held or awaited, on a Data Source or Host.

Occupancy is counted, not stored. A row is live while its run is running under
the row's worker, and its attempt is writable and still queued or running.
Finish, cancel, Clear, and stale recovery make a row non-live without touching
this table. ``app.services.connection_gate`` deletes non-live rows later. That
module is the only writer, and it never writes ``runs``.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, Index, Integer, String, func, text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

SLOT_WAITING = "waiting"
SLOT_HELD = "held"


class ConnectionSlot(Base):
    __tablename__ = "connection_slots"
    __table_args__ = (
        CheckConstraint("state IN ('waiting', 'held')", name="ck_connection_slots_state"),
        CheckConstraint(
            "connection_kind IN ('data_source', 'host')",
            name="ck_connection_slots_kind",
        ),
        # A run executes one node at a time, so it never holds one seat while waiting on another.
        Index(
            "uq_connection_slots_one_held_per_run",
            "run_id",
            unique=True,
            sqlite_where=text("state = 'held'"),
        ),
        Index("ix_connection_slots_target", "connection_kind", "connection_id", "state"),
    )

    # Also the queue order among waiters.
    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=True)
    attempt_id: Mapped[int] = mapped_column(ForeignKey("attempts.id"), unique=True, nullable=False)
    run_id: Mapped[int] = mapped_column(ForeignKey("runs.id"), nullable=False, index=True)
    # The claiming worker. An empty string matches a run whose worker_id is NULL.
    worker_id: Mapped[str] = mapped_column(String(255), nullable=False)
    connection_kind: Mapped[str] = mapped_column(String(16), nullable=False)
    connection_id: Mapped[int] = mapped_column(Integer, nullable=False)
    state: Mapped[str] = mapped_column(String(8), nullable=False)
    # Last try_take for this row. A waiter that stops polling stops counting as ahead.
    polled_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now(), nullable=False)
