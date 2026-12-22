"""Tasks that still name a data source, host, HTTP connection, or SMTP connection.

Any non-archived version can still be selected for a formal, debug, try, or
dry run, so it blocks delete. An unpublished debug snapshot is not archived
and still blocks. Archived versions cannot be selected and do not block.

The shared ``data_source`` key covers every database operator, including
``file_import`` and ``sql_export``, so Team Scope, delete 409 protection, and
task export/import/clone apply without an operator-specific allowlist.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, Never

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.services.credentials import (
    find_data_source,
    find_host,
    find_http_connection,
    find_smtp_connection,
)

ConnectionKind = Literal["data_source", "host", "http_connection", "smtp_connection"]
CONNECTION_KINDS: tuple[ConnectionKind, ...] = (
    "data_source",
    "host",
    "http_connection",
    "smtp_connection",
)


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
    """Task id and name for each dag that still references this connection.

    Both live versions (published and unpublished debug snapshots) and the
    saved canvas draft block a delete. A draft that is not published can still
    be published later, so it must not silently lose a connection.
    """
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
    drafts = session.scalars(
        select(Dag)
        .where(Dag.draft_definition.is_not(None))
        .order_by(Dag.id.asc())
    ).all()
    for dag in drafts:
        if dag.id in dag_ids:
            continue
        if _definition_references(session, dag.draft_definition, kind, row_id):
            dag_ids.add(dag.id)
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
    keys_by_operator: dict[tuple[str, str], frozenset[str]] = {}
    for node in nodes:
        if not isinstance(node, dict):
            continue
        operator = node.get("operator")
        config = node.get("config")
        mode = ""
        if isinstance(config, dict):
            raw_mode = config.get("mode")
            if isinstance(raw_mode, str):
                mode = raw_mode
        operator_key = (operator if isinstance(operator, str) else "", mode)
        keys = keys_by_operator.get(operator_key)
        if keys is None:
            keys = reference_keys_for(operator, kind, config)
            keys_by_operator[operator_key] = keys
        if _config_references(session, config, kind, row_id, keys):
            return True
    return False


def _config_references(
    session: Session,
    config: object,
    kind: ConnectionKind,
    row_id: int,
    keys: frozenset[str],
) -> bool:
    if isinstance(config, dict):
        for key, item in config.items():
            if key in keys and _points_at(session, kind, row_id, item):
                return True
            if _config_references(session, item, kind, row_id, keys):
                return True
        return False
    if isinstance(config, list):
        return any(
            _config_references(session, item, kind, row_id, keys) for item in config
        )
    return False


def _plugin_reference_keys(operator: object, kind: ConnectionKind) -> frozenset[str]:
    """Config keys that a custom operator declares as this connection kind."""
    if not isinstance(operator, str) or operator == "":
        return frozenset()
    # Imported lazily: the registry itself reads connection kinds from this
    # module, so a module-level import would be a cycle.
    from app.services.operators.registry import registry

    return frozenset(
        param.name
        for param in registry.connection_params(operator)
        if param.connection_kind in (None, kind)
    )


def reference_keys_for(
    operator: object,
    kind: ConnectionKind,
    config: object = None,
) -> frozenset[str]:
    """Config keys that reference ``kind`` for one operator.

    Built-in key names apply to every node, plus every connection parameter a
    custom operator declares for this connection kind. ``short_circuit`` only
    references a data source in ``mode == "sql"``; its inline xcom/template
    modes do not resolve a connection.
    """
    keys = _reference_keys(kind) | _plugin_reference_keys(operator, kind)
    if operator == "short_circuit" and kind == "data_source":
        mode = config.get("mode") if isinstance(config, dict) else None
        if mode != "sql":
            keys = keys - {"data_source"}
    return keys


def _reference_keys(kind: ConnectionKind) -> frozenset[str]:
    match kind:
        case "data_source":
            # Shared by sql_execute, sql_check, sql_branch, sql_export,
            # sql_sensor, file_import, and other data_source-backed nodes.
            return frozenset({"data_source"})
        case "host":
            return frozenset({"host"})
        case "http_connection":
            # Shared by the http and http_sensor operators (and alert webhooks):
            # any node config key named http_connection blocks delete, resolves
            # team scope, and round-trips through export/import/clone.
            return frozenset({"http_connection"})
        case "smtp_connection":
            return frozenset({"smtp_connection"})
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
        case "smtp_connection":
            found = find_smtp_connection(session, ref)
        case _ as unexpected:
            _never: Never = unexpected
            raise AssertionError(_never)
    return found is not None and found.id == row_id
