"""Task definition (Dag).

Locked constraints:
- ``concurrency`` is the maximum number of simultaneous formal runs (queued or running).
  It is an integer >= 1 and defaults to 1. A user or API trigger locks inside the
  transaction (app.services.trigger). When that many formal runs already exist, the API
  returns 409 with occupancy (run_id, status, triggered_by) and appends a trigger_rejected
  audit. Debug, try-run, and dry-run do not count. This is not the worker claim lock.
  The worker only claims queued runs that were already accepted.
- pass_output_to_downstream defaults to false.
  When false, XCom is not published. The node-level switch lives in DagVersion.definition.
  When the DAG-level or node-level switch is true, a successful node may publish key/value pairs.
"""

from __future__ import annotations

from sqlalchemy import Boolean, CheckConstraint, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin

# Locked: do not pass output downstream by default.
DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM = False
# New tasks allow one formal run at a time. There is no unlimited value.
DEFAULT_CONCURRENCY = 1


class Dag(Base, TimestampMixin):
    __tablename__ = "dags"
    __table_args__ = (
        CheckConstraint("concurrency >= 1", name="ck_dags_concurrency_min"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    concurrency: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=DEFAULT_CONCURRENCY,
        server_default="1",
    )
    pass_output_to_downstream: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM,
        server_default="0",
    )
