"""某个 Run 下的一次尝试。

锁定约束：
- status 与所属 Run 同步，取值与 Run 生命周期相同：
  queued → running → success | failed | cancelled。
- 日志路径固定为 logs/{dag_id}/{run_id}/{attempt_id}.log。
  骨架不创建、不写入该文件。
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Integer, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, enum_column
from app.models.run import RunStatus

# 锁定：日志相对路径模板。dag_id / run_id / attempt_id 来自对应行。
LOG_PATH_TEMPLATE = "logs/{dag_id}/{run_id}/{attempt_id}.log"


class Attempt(Base):
    __tablename__ = "attempts"

    id: Mapped[int] = mapped_column(primary_key=True)
    run_id: Mapped[int] = mapped_column(ForeignKey("runs.id"), nullable=False, index=True)
    # 图节点 id，对应 DagVersion.definition.nodes[].id。可空是因为认领逻辑未实现。
    node_id: Mapped[str | None] = mapped_column(String(255), nullable=True)
    attempt_number: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    status: Mapped[RunStatus] = mapped_column(
        enum_column(RunStatus),
        nullable=False,
        default=RunStatus.QUEUED,
    )
    log_path: Mapped[str | None] = mapped_column(String(512), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime,
        server_default=func.now(),
        nullable=False,
    )
