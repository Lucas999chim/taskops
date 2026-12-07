"""XCom values one node published, kept with its run.

A successful node stores its ``XCOM`` keys here when pass_output_to_downstream
is on. The row survives the execution that wrote it, so a Clear that re-runs
only downstream nodes can still read an upstream value. Clear deletes the rows
of every node it re-plans; the next publish replaces them.

- Unique per (run_id, node_id, key). A node re-run overwrites its old keys.
- ``value`` is the string form templates substitute. ``typed_json`` keeps the
  JSON bool, number, or string the branch operator compares. It is nullable for
  rows written before typed values were stored.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, String, Text, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class AttemptXcom(Base):
    __tablename__ = "attempt_xcom"
    __table_args__ = (
        UniqueConstraint(
            "run_id",
            "node_id",
            "key",
            name="uq_attempt_xcom_run_node_key",
        ),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    run_id: Mapped[int] = mapped_column(ForeignKey("runs.id"), nullable=False, index=True)
    node_id: Mapped[str] = mapped_column(String(255), nullable=False)
    key: Mapped[str] = mapped_column(String(255), nullable=False)
    value: Mapped[str] = mapped_column(Text, nullable=False)
    typed_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    attempt_id: Mapped[int] = mapped_column(ForeignKey("attempts.id"), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime,
        server_default=func.now(),
        nullable=False,
        index=True,
    )
