"""一次 Dag 运行骨架。

锁定约束：
- 生命周期只能是 queued → running → success | failed | cancelled。
- Attempt.status 必须与所属 Run 保持同步。
- single_run 冲突由 API 返回 409 及占用信息（run_id、status、triggered_by）。
  本表提供这些字段，不实现事务锁。
- status 为 running 时不允许 Clear。
- Clear 默认级联到下游。
- Clear 的确认文案必须等于 CLEAR_CONFIRM_TEXT，否则拒绝。
"""

from __future__ import annotations

import enum
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, enum_column

# 锁定：Clear 确认文案，必须完全一致。
CLEAR_CONFIRM_TEXT = "我知晓无自动回滚，确认"


class RunStatus(str, enum.Enum):
    QUEUED = "queued"
    RUNNING = "running"
    SUCCESS = "success"
    FAILED = "failed"
    CANCELLED = "cancelled"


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
    # 占用信息的一部分，供 single_run 冲突时拼 409 响应。接口未实现。
    triggered_by: Mapped[str | None] = mapped_column(String(255), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime,
        server_default=func.now(),
        nullable=False,
    )
    started_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
