"""一次 Dag 运行。

锁定约束：
- 生命周期：queued → running → success | failed | cancelled。
  成功和失败只能从 running 进入。queued 也可以进入 cancelled，用来放开尚未被
  worker 认领的 single_run 占用。转移由 app.services.lifecycle.transition_run
  执行，并在同一事务里同步 Attempt.status。
- single_run 冲突由 API 触发锁返回 409 及占用信息（run_id、status、triggered_by）。
  该锁在 app.services.trigger，不是 worker 的认领锁。
- Clear 在 status 为 queued 或 running 时拒绝。
- Clear 对话框默认级联下游，但级联是可选项，调用方可以关掉。
- Clear 的确认文案必须等于 CLEAR_CONFIRM_TEXT，否则拒绝。
- Clear 执行在 app.services.clear：同一个 run_id 重新进入 queued，
  旧 Attempt 只读，新 Attempt 追加。下游遍历失败则整单拒绝并写审计。
  transition_run 仍然不能从终态走回 queued。
"""

from __future__ import annotations

import enum
from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, enum_column

# 锁定：Clear 确认文案，必须完全一致。
CLEAR_CONFIRM_TEXT = "我知晓无自动回滚，确认"
# 对话框默认勾选级联；调用方可以传 False 关掉。
CLEAR_CASCADE_DEFAULT = True


class RunStatus(str, enum.Enum):
    QUEUED = "queued"
    RUNNING = "running"
    SUCCESS = "success"
    FAILED = "failed"
    CANCELLED = "cancelled"


# Clear 在排队或运行中都拒绝，不只是 running。
CLEAR_BLOCKED_STATUSES = frozenset({RunStatus.QUEUED, RunStatus.RUNNING})


class Run(Base):
    __tablename__ = "runs"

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
    # 占用信息的一部分。single_run 冲突的 409 会带回 run_id、status、triggered_by。
    triggered_by: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # Debug runs stay out of formal history and do not hold single_run.
    # A dry-run also sets this so it cannot occupy single_run.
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
    created_at: Mapped[datetime] = mapped_column(
        DateTime,
        server_default=func.now(),
        nullable=False,
    )
    started_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
