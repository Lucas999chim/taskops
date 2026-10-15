"""Task definition (Dag).

Locked constraints:
- When single_run is true, a user or API trigger must lock inside the transaction (app.services.trigger).
  If a queued or running run already exists, the API returns 409 with occupancy
  (run_id, status, triggered_by) and appends a trigger_rejected audit.
  This is not the worker claim lock. The worker only claims queued runs that were already accepted.
- pass_output_to_downstream defaults to false.
  When false, XCom is not published. The node-level switch lives in DagVersion.definition.
  When the DAG-level or node-level switch is true, a successful node may publish key/value pairs.
"""

from __future__ import annotations

from sqlalchemy import Boolean, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin

# Locked: do not pass output downstream by default.
DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM = False


class Dag(Base, TimestampMixin):
    __tablename__ = "dags"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    single_run: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default="0",
    )
    pass_output_to_downstream: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM,
        server_default="0",
    )
