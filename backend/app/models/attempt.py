"""One attempt under a run.

Locked constraints:
- An attempt that Clear has not replaced keeps its status in sync with its run, using the same lifecycle:
  queued → running → success | failed | cancelled.
  Sync happens in app.services.lifecycle.transition_run and updates only rows whose read_only is false.
- Clear marks existing attempts read_only. Those rows keep their status and must not be updated.
  A new attempt is appended under the same run_id and starts at queued.
- The log path is logs/{dag_id}/{run_id}/{attempt_id}.log.
  The worker creates and writes that file while executing the attempt.
- node_id may be null: a run of an empty graph has no node, the worker does not execute an operator, and the run stays running.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, Index, Integer, String, event, func, inspect
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, enum_column
from app.models.run import RunStatus

# Locked: relative log path template. dag_id / run_id / attempt_id come from the corresponding rows.
LOG_PATH_TEMPLATE = "logs/{dag_id}/{run_id}/{attempt_id}.log"


class AttemptReadOnlyError(RuntimeError):
    """Raised when code tries to update an attempt Clear already closed."""


class Attempt(Base):
    __tablename__ = "attempts"

    id: Mapped[int] = mapped_column(primary_key=True)
    run_id: Mapped[int] = mapped_column(ForeignKey("runs.id"), nullable=False, index=True)
    # Graph node id, matching DagVersion.definition.nodes[].id. An attempt on an empty graph has no node.
    node_id: Mapped[str | None] = mapped_column(String(255), nullable=True)
    attempt_number: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    status: Mapped[RunStatus] = mapped_column(
        enum_column(RunStatus),
        nullable=False,
        default=RunStatus.QUEUED,
    )
    log_path: Mapped[str | None] = mapped_column(String(512), nullable=True)
    # Historical attempt after Clear. When true, both the ORM and the PostgreSQL trigger reject UPDATE.
    read_only: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default="0",
    )
    # Node-mode lease. Nullable: sequential attempts never hold one.
    lease_owner: Mapped[str | None] = mapped_column(String(255), nullable=True)
    lease_expires_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    heartbeat_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    # Node retries. attempt_number stays the Clear generation.
    retry_index: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=0,
        server_default="0",
    )
    # Branch decision written by a branch control node: "true" or "false".
    selected_edge: Mapped[str | None] = mapped_column(String(16), nullable=True)
    # Python Branch decision: the list of direct downstream node ids to keep.
    # An empty list is a valid decision that skips every child.
    selected_nodes: Mapped[list | None] = mapped_column(JSON, nullable=True)
    # operator_failed, timeout, cancelled, stale_lease, ...
    failure_cause: Mapped[str | None] = mapped_column(String(64), nullable=True)
    cancel_requested_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime,
        server_default=func.now(),
        nullable=False,
    )

    __table_args__ = (
        Index("ix_attempts_ready", "run_id", "status", "read_only"),
        Index("ix_attempts_lease", "status", "lease_expires_at"),
        Index("ix_attempts_owner", "lease_owner", "status"),
        Index(
            "ix_attempts_current",
            "run_id",
            "node_id",
            "read_only",
            "attempt_number",
            "retry_index",
        ),
    )


@event.listens_for(Attempt, "before_update")
def _reject_readonly_attempt_update(_mapper, _connection, target: Attempt) -> None:
    history = inspect(target).attrs.read_only.history
    was_readonly = history.deleted[0] if history.deleted else target.read_only
    if was_readonly:
        raise AttemptReadOnlyError("attempt is read-only")
