"""One attempt under a run.

Locked constraints:
- An attempt that Clear has not replaced keeps its status in sync with its run, using the same lifecycle:
  queued → running → success | failed | cancelled, while a skipped node may end
  queued/running → skipped.
  A reschedule-aware operator may instead move running → rescheduled and later
  rescheduled → queued for one more poke. Run.status keeps its five values.
  Sync happens in app.services.lifecycle.transition_run and updates only rows whose read_only is false.
- Clear marks existing attempts read_only. Those rows keep their status and must not be updated.
  A new attempt is appended under the same run_id and starts at queued.
- The log path is logs/{dag_id}/{run_id}/{attempt_id}.log.
  The worker creates and writes that file while executing the attempt.
- node_id may be null: a run of an empty graph has no node, the worker does not execute an operator, and the run stays running.
"""

from __future__ import annotations

import enum
from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, Index, Integer, String, event, func, inspect
from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy.types import TypeDecorator

from app.models.base import Base
from app.models.run import RunStatus

# Locked: relative log path template. dag_id / run_id / attempt_id come from the corresponding rows.
LOG_PATH_TEMPLATE = "logs/{dag_id}/{run_id}/{attempt_id}.log"


class AttemptStatus(str, enum.Enum):
    """Attempt lifecycle. Only runs have the five-value status set."""

    QUEUED = "queued"
    RUNNING = "running"
    SUCCESS = "success"
    FAILED = "failed"
    CANCELLED = "cancelled"
    # Waiting for a future wake. No process, lease, or executable slot is held.
    RESCHEDULED = "rescheduled"
    # The node was deliberately skipped (branch exclusion, trigger rule, soft_fail
    # timeout, or TaskSkipException). Runs never take this status.
    SKIPPED = "skipped"


TERMINAL_ATTEMPT_STATUSES = frozenset(
    {
        AttemptStatus.SUCCESS,
        AttemptStatus.FAILED,
        AttemptStatus.CANCELLED,
        AttemptStatus.SKIPPED,
    }
)
ACTIVE_ATTEMPT_STATUSES = frozenset(
    {AttemptStatus.QUEUED, AttemptStatus.RUNNING, AttemptStatus.RESCHEDULED}
)


class AttemptStatusType(TypeDecorator):
    """VARCHAR attempt status that keeps the five run states as ``RunStatus``.

    Reading a queued/running/success/failed/cancelled row returns the exact
    ``RunStatus`` member, so existing callers and tests keep identity
    comparisons. Only the attempt-only ``rescheduled`` and ``skipped`` values
    return ``AttemptStatus``.
    """

    impl = String(32)
    cache_ok = True

    def process_bind_param(self, value, dialect):
        if value is None:
            return None
        if isinstance(value, (RunStatus, AttemptStatus)):
            return value.value
        return str(value)

    def process_result_value(self, value, dialect):
        if value is None:
            return None
        if value == AttemptStatus.RESCHEDULED.value:
            return AttemptStatus.RESCHEDULED
        if value == AttemptStatus.SKIPPED.value:
            return AttemptStatus.SKIPPED
        return RunStatus(value)


class AttemptReadOnlyError(RuntimeError):
    """Raised when code tries to update an attempt Clear already closed."""


class Attempt(Base):
    __tablename__ = "attempts"

    id: Mapped[int] = mapped_column(primary_key=True)
    run_id: Mapped[int] = mapped_column(ForeignKey("runs.id"), nullable=False, index=True)
    # Graph node id, matching DagVersion.definition.nodes[].id. An attempt on an empty graph has no node.
    node_id: Mapped[str | None] = mapped_column(String(255), nullable=True)
    attempt_number: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    status: Mapped[RunStatus | AttemptStatus] = mapped_column(
        AttemptStatusType(),
        nullable=False,
        default=RunStatus.QUEUED,
    )
    log_path: Mapped[str | None] = mapped_column(String(512), nullable=True)
    # First time this attempt entered running. Timeout always counts from here,
    # so a reschedule wake never restarts the deadline.
    first_started_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    # Next wake for a rescheduled attempt. Null for every other status.
    reschedule_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    # Wall-clock first start and terminal finish, persisted so the read paths
    # never have to open the attempt log for a row that has already finished.
    # Old rows stay null and readers fall back to the log file.
    started_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    finished_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    # One-line failure summary, bounded to the same 240 characters the log
    # reader produces. Old rows stay null and readers fall back to the log.
    error_summary: Mapped[str | None] = mapped_column(String(256), nullable=True)
    # Operator-owned state that survives a reschedule wake (for example the
    # sftp_sensor file-size snapshot). Engine bookkeeping keys use "__" and the
    # engine enforces a 4 KiB bound.
    sensor_state: Mapped[dict | None] = mapped_column(JSON, nullable=True)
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
    # Manual Mark Node Success metadata. Only the newest attempt per node
    # counts; legacy rows stay null and are treated as unmarked.
    marked_success_by: Mapped[str | None] = mapped_column(String(255), nullable=True)
    marked_success_at: Mapped[datetime | None] = mapped_column(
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
        Index("ix_attempts_reschedule", "status", "reschedule_at"),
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
