"""Immutable version of a Dag. definition stores JSON.

Clear reads only nodes[].id and edges source/target to walk downstream topology.
Clear does not execute operators and does not read pass_output_to_downstream.

Locked constraints:
- A node operator can only be sql_execute, ssh, bash, timedelta, python, branch,
  sql_export, http, sftp, or sftp_sensor. The worker executes those ids.
- pass_output_to_downstream on a node defaults to false.
  When the DAG-level or node-level switch is true and the node succeeds, JSON objects
  in the log that start with XCOM become key/value pairs for this run. Direct downstream
  nodes read them in command, code, and sql with {{ xcom.<node id>.<key> }}.
  false does not publish. Clear does not read this switch.
- display_name is required on save. A missing or blank name is refused.
  Execution, edges, and XCom still use id. display_name is only the label.
- description is optional text on the same node. Blank is the same as omitted.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, Integer, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

# Locked: only these operators are allowed.
OPERATORS = (
    "sql_execute",
    "ssh",
    "bash",
    "timedelta",
    "python",
    "branch",
    "sql_export",
    "http",
    "sftp",
    "sftp_sensor",
)


class DagVersion(Base):
    __tablename__ = "dag_versions"
    __table_args__ = (UniqueConstraint("dag_id", "version", name="uq_dag_versions_dag_id_version"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    dag_id: Mapped[int] = mapped_column(ForeignKey("dags.id"), nullable=False, index=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    # Expected shape (not validated here):
    # {
    #   "nodes": [{
    #     "id": "n1",
    #     "display_name": "required canvas label; not an id",
    #     "description": "optional note",
    #     "operator": "sql_execute | ssh | bash | timedelta | python | branch | sql_export | http | sftp | sftp_sensor",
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
    # Archived versions stay in the version list, read-only. They are not
    # selectable for formal, debug, try-run, or dry-run. Archive is one-way;
    # there is no unarchive.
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
