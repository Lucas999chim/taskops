"""Dag 的不可变版本。definition 存 JSON。

Clear 只读取 nodes[].id 和 edges 的 source/target，用来做下游拓扑。
Clear 不执行算子，也不读取 pass_output_to_downstream。

锁定约束：
- 节点算子只能是 sql_execute、ssh、bash、timedelta、python。
  worker 执行 bash 和 sql_execute。ssh、timedelta、python 不执行。
- 节点上的 pass_output_to_downstream 默认 false。
  为 true 时本切片也不把输出传给下游。
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, DateTime, ForeignKey, Integer, UniqueConstraint, func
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
    created_at: Mapped[datetime] = mapped_column(
        DateTime,
        server_default=func.now(),
        nullable=False,
    )
