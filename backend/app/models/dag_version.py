"""Dag 的不可变版本。definition 存 JSON。

Clear 只读取 nodes[].id 和 edges 的 source/target，用来做下游拓扑。
Clear 不执行算子，也不读取 pass_output_to_downstream。

锁定约束：
- 节点算子只能是 sql_execute、ssh、bash、timedelta、python。
  worker 执行 bash、sql_execute、ssh、python、timedelta。
- 节点上的 pass_output_to_downstream 默认 false。
  DAG 级或节点级为 true 且该节点成功时，日志中以 XCOM 开头的 JSON 对象
  成为本次 run 的 key/value。直接下游在 command、code、sql 里用
  {{ xcom.<节点id>.<键> }} 读取。false 不发布。Clear 不读取该开关。
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, Integer, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

# 锁定：只允许这五种算子。
OPERATORS = ("sql_execute", "ssh", "bash", "timedelta", "python")


class DagVersion(Base):
    __tablename__ = "dag_versions"
    __table_args__ = (UniqueConstraint("dag_id", "version", name="uq_dag_versions_dag_id_version"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    dag_id: Mapped[int] = mapped_column(ForeignKey("dags.id"), nullable=False, index=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    # 期望形状（未校验）：
    # {
    #   "nodes": [{
    #     "id": "n1",
    #     "operator": "sql_execute | ssh | bash | timedelta | python",
    #     "pass_output_to_downstream": false,
    #     "config": {}
    #   }],
    #   "edges": [{"source": "n1", "target": "n2"}]
    # }
    definition: Mapped[dict] = mapped_column(JSON, nullable=False)
    # False marks a debug snapshot. Formal trigger reads published rows only.
    published: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=True,
        server_default="1",
    )
    # Archived versions stay stored and are not selectable for formal, debug,
    # try-run, or dry-run. This slice does not add an archive action.
    archived: Mapped[bool] = mapped_column(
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
