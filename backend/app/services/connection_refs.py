"""Tasks that still name a data source, host, or HTTP connection.

Any non-archived version can still be selected for a formal, debug, try, or
dry run, so it blocks delete. An unpublished debug snapshot is not archived
and still blocks. Archived versions cannot be selected and do not block.

A data source is named by ``data_source``. A host is named by ``host``.
An HTTP connection is named by ``http_connection``. The operator does not
matter, and the field may be nested inside config. Name and id resolution
matches ``app.services.credentials``.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, Never

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.services.credentials import find_data_source, find_host, find_http_connection

ConnectionKind = Literal["data_source", "host", "http_connection"]


@dataclass(frozen=True)
class GateTarget:
    kind: ConnectionKind
    connection_id: int
    name: str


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
    for node in nodes:
        if not isinstance(node, dict):
            continue
        if _config_references(session, node.get("config"), kind, row_id):
            return True
    return False


def _config_references(
    session: Session,
    config: object,
    kind: ConnectionKind,
    row_id: int,
) -> bool:
    if isinstance(config, dict):
        keys = _reference_keys(kind)
        for key, item in config.items():
            if key in keys and _points_at(session, kind, row_id, item):
                return True
            if _config_references(session, item, kind, row_id):
                return True
        return False
    if isinstance(config, list):
        return any(_config_references(session, item, kind, row_id) for item in config)
    return False


def _reference_keys(kind: ConnectionKind) -> frozenset[str]:
    match kind:
        case "data_source":
            return frozenset({"data_source"})
        case "host":
            return frozenset({"host"})
        case "http_connection":
            return frozenset({"http_connection"})
        case _ as unexpected:
            _never: Never = unexpected
            raise AssertionError(_never)


def _points_at(session: Session, kind: ConnectionKind, row_id: int, ref: object) -> bool:
    if isinstance(ref, bool) or not isinstance(ref, (str, int)):
        return False
    match kind:
        case "data_source":
            found = find_data_source(session, ref)
        case "host":
            found = find_host(session, ref)
        case "http_connection":
            found = find_http_connection(session, ref)
        case _ as unexpected:
            _never: Never = unexpected
            raise AssertionError(_never)
    return found is not None and found.id == row_id
