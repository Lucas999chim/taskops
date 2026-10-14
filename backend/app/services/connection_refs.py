"""Tasks that still name a data source or host.

A non-archived version can still be selected for a formal, debug, try, or
dry run, so it blocks delete. Archived versions cannot be selected.
Name and id resolution matches ``app.services.credentials``.
"""

from __future__ import annotations

from typing import Literal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.services.credentials import find_data_source, find_host

ConnectionKind = Literal["data_source", "host"]


def referencing_tasks(
    session: Session,
    *,
    kind: ConnectionKind,
    row_id: int,
) -> list[dict[str, int | str]]:
    """Task id and name for each dag that still references this connection."""
    versions = session.scalars(
        select(DagVersion)
        .where(DagVersion.archived.is_(False))
        .order_by(DagVersion.id.asc())
    ).all()
    dag_ids: set[int] = set()
    for version in versions:
        if version.dag_id in dag_ids:
            continue
        if _definition_references(session, version.definition, kind, row_id):
            dag_ids.add(version.dag_id)
    if not dag_ids:
        return []
    dags = session.scalars(select(Dag).where(Dag.id.in_(dag_ids)).order_by(Dag.id.asc())).all()
    return [{"id": dag.id, "name": dag.name} for dag in dags]


def _definition_references(
    session: Session,
    definition: object,
    kind: ConnectionKind,
    row_id: int,
) -> bool:
    if not isinstance(definition, dict):
        return False
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return False
    operator, key = _operator_field(kind)
    for node in nodes:
        if not isinstance(node, dict) or node.get("operator") != operator:
            continue
        config = node.get("config")
        if not isinstance(config, dict) or key not in config:
            continue
        if _points_at(session, kind, row_id, config[key]):
            return True
    return False


def _operator_field(kind: ConnectionKind) -> tuple[str, str]:
    match kind:
        case "data_source":
            return "sql_execute", "data_source"
        case "host":
            return "ssh", "host"
        case _ as unexpected:
            raise AssertionError(unexpected)


def _points_at(session: Session, kind: ConnectionKind, row_id: int, ref: object) -> bool:
    if isinstance(ref, bool) or not isinstance(ref, (str, int)):
        return False
    match kind:
        case "data_source":
            found = find_data_source(session, ref)
        case "host":
            found = find_host(session, ref)
        case _ as unexpected:
            raise AssertionError(unexpected)
    return found is not None and found.id == row_id
