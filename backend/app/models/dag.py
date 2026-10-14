"""任务定义（Dag）。

锁定约束：
- single_run 为真时，用户/API 触发必须在事务内加锁（app.services.trigger）。
  若已有 queued 或 running 的 Run，接口返回 409，并带上占用信息
  （run_id、status、triggered_by），同时追加审计 trigger_rejected。
  这不是 worker 认领锁；worker 只领取已经被接受的 queued Run。
- pass_output_to_downstream 默认 false。
  为 false 时不发布 XCom。节点级开关在 DagVersion.definition 里，
  DAG 级或节点级为 true 时，成功节点可以发布 key/value。
"""

from __future__ import annotations

from sqlalchemy import Boolean, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin

# 锁定：默认不把输出传给下游。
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
