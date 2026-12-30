"""One Dag run.

Locked constraints:
- Lifecycle: queued → running → success | failed | cancelled.
  Success and failure can be entered only from running. Cancel is allowed only from queued
  or running, and that transition lands on cancelled in one step. cancelling,
  cancel_requested, try_cancel, and cancel_failed are not statuses. Cancel from queued
  releases a concurrency slot the worker has not claimed yet. Transitions are performed by
  app.services.lifecycle.transition_run, which syncs Attempt.status in the same transaction.
- A concurrency conflict is returned by the API trigger lock as 409 plus occupancy (run_id, status, triggered_by).
  That lock lives in app.services.trigger, not in the worker claim lock.
- Clear is refused when status is queued or running.
- The Clear dialog cascades downstream by default, but cascade is optional and the caller can turn it off.
- Clear confirmation text must equal CLEAR_CONFIRM_TEXT, or the request is refused.
- Clear runs in app.services.clear: the same run_id returns to queued,
  old attempts become read-only, and a new attempt is appended for each node
  in the plan. node_ids limits that plan to the confirmed subset; other nodes
  get no new attempt. If downstream traversal fails, the whole request is refused and audited.
  transition_run still cannot move from a terminal status back to queued.
- Claim stores worker_id and heartbeat_at. A running run whose heartbeat is
  older than the configured timeout is marked failed. There is no automatic
  requeue; Clear reopens the run for the nodes the caller picks.
"""

from __future__ import annotations

import enum
from datetime import datetime
from typing import Literal, Never

from sqlalchemy import (
    JSON,
    Boolean,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
    and_,
    func,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy.sql.elements import ColumnElement

from app.models.base import Base, enum_column

# Locked: Clear confirmation text. It must match exactly.
CLEAR_CONFIRM_TEXT = "I understand there is no automatic rollback, and I confirm."
# The dialog checks cascade by default. The caller can pass False to turn it off.
CLEAR_CASCADE_DEFAULT = True


class RunStatus(str, enum.Enum):
    QUEUED = "queued"
    RUNNING = "running"
    SUCCESS = "success"
    FAILED = "failed"
    CANCELLED = "cancelled"


# Clear is refused while queued or running, not only while running.
CLEAR_BLOCKED_STATUSES = frozenset({RunStatus.QUEUED, RunStatus.RUNNING})

DisplayKind = Literal["formal", "debug", "try", "dry"]
ListKind = Literal["formal", "debug", "dry"]


def list_kind_of(kind: DisplayKind) -> ListKind:
    match kind:
        case "try" | "debug":
            return "debug"
        case "formal":
            return "formal"
        case "dry":
            return "dry"
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


class Run(Base):
    __tablename__ = "runs"
    __table_args__ = (
        UniqueConstraint("schedule_fire_key", name="uq_runs_schedule_fire_key"),
        Index("ix_runs_node_mode", "status", "node_mode"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    dag_id: Mapped[int] = mapped_column(ForeignKey("dags.id"), nullable=False, index=True)
    dag_version_id: Mapped[int] = mapped_column(
        ForeignKey("dag_versions.id"),
        nullable=False,
        index=True,
    )
    status: Mapped[RunStatus] = mapped_column(
        enum_column(RunStatus),
        nullable=False,
        default=RunStatus.QUEUED,
    )
    # Part of occupancy. A concurrency 409 includes run_id, status, and triggered_by.
    triggered_by: Mapped[str | None] = mapped_column(
        String(255), nullable=True, index=True
    )
    # Debug runs stay out of formal history and do not count toward concurrency.
    # A dry-run also sets this so it cannot occupy a concurrency slot.
    debug: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default="0",
    )
    # Set for a single-node try-run. The run stays on the debug path.
    try_node_id: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # Developer dry-run: graph, config, and connection checks only.
    # Listed on its own, not with formal runs, debug runs, or try-runs.
    dry_run: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default="0",
    )
    # Formal run queued by the scheduler. Debug and dry-run leave this false.
    scheduled: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default="0",
    )
    # One key per schedule fire. A second tick for that fire cannot insert again.
    schedule_fire_key: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # Fire time copied from the schedule. Null for manual runs.
    scheduled_for: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime,
        server_default=func.now(),
        nullable=False,
        index=True,
    )
    started_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    # Set once when the worker claims this run for its duration SLA warning.
    # The atomic claim guarantees at-most-once alerting across worker replicas.
    sla_alerted_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    # Set when a worker claims the run. Cleared when Clear reopens the run.
    worker_id: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # Last proof the claiming worker was still executing this run.
    heartbeat_at: Mapped[datetime | None] = mapped_column(
        DateTime, nullable=True, index=True
    )
    # Retained for old databases only: stale runs are always failed now, so
    # recovery no longer increments it. Clear resets it.
    requeue_count: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=0,
        server_default="0",
    )
    inputs: Mapped[dict] = mapped_column(
        JSON,
        nullable=False,
        default=dict,
        server_default=text("'{}'"),
    )
    # Node-mode snapshot. Set when a formal/scheduled run is queued; debug,
    # try-run, and dry-run stay false. The column defaults to false, and the
    # trigger decides from NODE_LEVEL_CONCURRENCY (default 1) at queue time.
    node_mode: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default="0",
    )
    # Snapshot of NODE_MAX_PARALLEL_PER_RUN at activation.
    node_max_parallel: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Cross-task trigger lineage. parent_run_id points at the run whose
    # trigger_task node queued this child; trigger_depth counts hops from the
    # original run (a root run has depth 0) and is capped by MAX_TRIGGER_DEPTH.
    parent_run_id: Mapped[int | None] = mapped_column(
        ForeignKey("runs.id", ondelete="SET NULL"), nullable=True, index=True
    )
    trigger_depth: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=0,
        server_default="0",
    )
    # Claim/completion progress for the node-mode stall guard.
    last_progress_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    # Manual Mark Run Success metadata. Null means the run was not marked at
    # the run level; node-level marks live on the latest Attempt per node.
    marked_success_by: Mapped[str | None] = mapped_column(String(255), nullable=True)
    marked_success_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )

    @property
    def kind(self) -> DisplayKind:
        if self.dry_run:
            return "dry"
        if not self.debug:
            return "formal"
        if self.try_node_id:
            return "try"
        return "debug"

    @classmethod
    def listed_as(cls, kind: ListKind) -> ColumnElement[bool]:
        match kind:
            case "formal":
                return and_(cls.debug.is_(False), cls.dry_run.is_(False))
            case "debug":
                return and_(cls.debug.is_(True), cls.dry_run.is_(False))
            case "dry":
                return cls.dry_run.is_(True)
            case _ as unreachable:
                _never: Never = unreachable
                raise AssertionError(_never)
