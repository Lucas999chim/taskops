"""某个 Run 下的一次尝试。

锁定约束：
- 尚未被 Clear 替换的 Attempt，status 与所属 Run 同步，取值与 Run 生命周期相同：
  queued → running → success | failed | cancelled。
  同步发生在 app.services.lifecycle.transition_run，只更新 read_only 为假的行。
- Clear 把已有 Attempt 标成 read_only。这些行保持原 status，禁止再 UPDATE。
  新的 Attempt 追加在同一个 run_id 下，从 queued 开始。
- 日志路径固定为 logs/{dag_id}/{run_id}/{attempt_id}.log。
  worker 执行该 Attempt 时创建并写入这个文件。
- node_id 可空：空图的运行没有节点，worker 不执行算子，运行保持 running。
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, event, func, inspect
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, enum_column
from app.models.run import RunStatus

# 锁定：日志相对路径模板。dag_id / run_id / attempt_id 来自对应行。
LOG_PATH_TEMPLATE = "logs/{dag_id}/{run_id}/{attempt_id}.log"


class AttemptReadOnlyError(RuntimeError):
    """Raised when code tries to update an attempt Clear already closed."""


class Attempt(Base):
    __tablename__ = "attempts"

    id: Mapped[int] = mapped_column(primary_key=True)
    run_id: Mapped[int] = mapped_column(ForeignKey("runs.id"), nullable=False, index=True)
    # 图节点 id，对应 DagVersion.definition.nodes[].id。空图的尝试没有节点。
    node_id: Mapped[str | None] = mapped_column(String(255), nullable=True)
    attempt_number: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    status: Mapped[RunStatus] = mapped_column(
        enum_column(RunStatus),
        nullable=False,
        default=RunStatus.QUEUED,
    )
    log_path: Mapped[str | None] = mapped_column(String(512), nullable=True)
    # Clear 之后的历史尝试。为真时 ORM 和 SQLite 触发器都拒绝 UPDATE。
    read_only: Mapped[bool] = mapped_column(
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


@event.listens_for(Attempt, "before_update")
def _reject_readonly_attempt_update(_mapper, _connection, target: Attempt) -> None:
    history = inspect(target).attrs.read_only.history
    was_readonly = history.deleted[0] if history.deleted else target.read_only
    if was_readonly:
        raise AttemptReadOnlyError("attempt is read-only")
