"""One direct dependency edge of a node, snapshotted for one run.

Rows are materialized once per run from ``DagVersion.definition.edges`` when
the run's first attempts are created, and Clear reuses them because the graph
snapshot is immutable. A node with no parents has no rows and is a root.

``edge_label`` is set only when the parent is a branch control node. The
readiness query ignores a parent that has no current attempt, so a Clear that
re-runs only a downstream subset is not blocked by an old branch decision.
"""

from __future__ import annotations

from sqlalchemy import BigInteger, Boolean, ForeignKey, Index, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class RunNodeDep(Base):
    __tablename__ = "run_node_deps"
    __table_args__ = (
        UniqueConstraint(
            "run_id",
            "node_id",
            "parent_node_id",
            name="uq_run_node_deps_run_node_parent",
        ),
        Index("ix_run_node_deps_run_node", "run_id", "node_id"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    run_id: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("runs.id", name="fk_run_node_deps_run"),
        nullable=False,
    )
    node_id: Mapped[str] = mapped_column(String(255), nullable=False)
    parent_node_id: Mapped[str] = mapped_column(String(255), nullable=False)
    # "true" or "false" for a branch parent, otherwise NULL.
    edge_label: Mapped[str | None] = mapped_column(String(16), nullable=True)
    parent_is_branch: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default="0",
    )
    # The child node's Airflow-style rule, snapshotted with the graph. Old runs
    # default to all_success, which is the pre-trigger-rule engine behaviour.
    trigger_rule: Mapped[str] = mapped_column(
        String(32),
        nullable=False,
        default="all_success",
        server_default="all_success",
    )
