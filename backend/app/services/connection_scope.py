"""Team scope for connection references in saved drafts and published versions.

A non-admin editor may only add or change a connection reference when the
target connection is Global (``team_id IS NULL``) or scoped to a team the
editor belongs to. A reference that already existed on the same node and
config field before this save may stay unchanged, so losing a team membership
does not lock the editor out of the rest of the task.

References are resolved with the same key rules as delete protection: the four
built-in config keys plus every connection parameter a custom operator
declares. Denial messages never repeat a hidden connection name.
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.services.access import is_global_admin, visible_connection_team_ids
from app.services.connection_refs import (
    CONNECTION_KINDS,
    ConnectionKind,
    reference_keys_for,
)
from app.services.credentials import (
    find_data_source,
    find_host,
    find_http_connection,
    find_smtp_connection,
)
from app.services.rbac import Actor

KIND_LABELS: dict[ConnectionKind, str] = {
    "data_source": "data source",
    "host": "host",
    "http_connection": "HTTP connection",
    "smtp_connection": "SMTP connection",
}

@dataclass(frozen=True)
class ScopeReference:
    node_id: str
    path: tuple[str, ...]
    kind: ConnectionKind
    row_id: int
    team_id: int | None


def _find_connection(
    session: Session, kind: ConnectionKind, ref: object
) -> object | None:
    if isinstance(ref, bool) or not isinstance(ref, (str, int)):
        return None
    match kind:
        case "data_source":
            return find_data_source(session, ref)
        case "host":
            return find_host(session, ref)
        case "http_connection":
            return find_http_connection(session, ref)
        case "smtp_connection":
            return find_smtp_connection(session, ref)
        case _:
            return None


def _definition_refs(session: Session, definition: object) -> list[ScopeReference]:
    if not isinstance(definition, dict):
        return []
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return []
    found: list[ScopeReference] = []
    for node in nodes:
        if not isinstance(node, dict):
            continue
        raw_id = node.get("id")
        node_id = raw_id if isinstance(raw_id, str) else ""
        operator = node.get("operator")
        keys_by_kind = {
            kind: reference_keys_for(operator, kind) for kind in CONNECTION_KINDS
        }
        _walk_config(session, node.get("config"), (), node_id, keys_by_kind, found)
    return found


def _walk_config(
    session: Session,
    value: object,
    path: tuple[str, ...],
    node_id: str,
    keys_by_kind: dict[ConnectionKind, frozenset[str]],
    found: list[ScopeReference],
) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            child_path = path + (str(key),)
            if isinstance(key, str):
                for kind in CONNECTION_KINDS:
                    if key not in keys_by_kind[kind]:
                        continue
                    if isinstance(item, bool) or not isinstance(item, (str, int)):
                        continue
                    row = _find_connection(session, kind, item)
                    if row is None:
                        continue
                    found.append(
                        ScopeReference(
                            node_id=node_id,
                            path=child_path,
                            kind=kind,
                            row_id=int(getattr(row, "id")),
                            team_id=getattr(row, "team_id"),
                        )
                    )
            _walk_config(session, item, child_path, node_id, keys_by_kind, found)
        return
    if isinstance(value, list):
        for index, item in enumerate(value):
            _walk_config(
                session, item, path + (str(index),), node_id, keys_by_kind, found
            )


def _baseline_bindings(
    session: Session, dag_id: int
) -> set[tuple[str, tuple[str, ...], str, int]]:
    """References already saved on this task before the current request.

    Both the saved canvas draft and the latest published, non-archived version
    count as pre-existing so an editor can keep an unchanged binding while
    editing another node, whether they go through Save draft or Publish.
    """
    definitions: list[object] = []
    dag = session.get(Dag, dag_id)
    if dag is not None and isinstance(dag.draft_definition, dict):
        definitions.append(dag.draft_definition)
    latest = session.scalars(
        select(DagVersion)
        .where(
            DagVersion.dag_id == dag_id,
            DagVersion.published.is_(True),
            DagVersion.archived.is_(False),
        )
        .order_by(DagVersion.version.desc())
        .limit(1)
    ).first()
    if latest is not None and isinstance(latest.definition, dict):
        definitions.append(latest.definition)
    bindings: set[tuple[str, tuple[str, ...], str, int]] = set()
    for definition in definitions:
        for ref in _definition_refs(session, definition):
            bindings.add((ref.node_id, ref.path, ref.kind, ref.row_id))
    return bindings


def connection_scope_error(
    session: Session,
    actor: Actor,
    dag_id: int,
    definition: object,
) -> str | None:
    """One readable reason the definition may not reference a connection.

    Global admins and legacy developers are unrestricted. Everyone else may
    only add or change references to Global connections or connections scoped
    to one of their teams. Returns ``None`` when the definition is allowed.
    """
    if is_global_admin(actor) or actor.role == "developer":
        return None
    allowed = visible_connection_team_ids(session, actor)
    if allowed is None:
        return None
    baseline: set[tuple[str, tuple[str, ...], str, int]] | None = None
    for ref in _definition_refs(session, definition):
        if ref.team_id is None or ref.team_id in allowed:
            continue
        if baseline is None:
            baseline = _baseline_bindings(session, dag_id)
        if (ref.node_id, ref.path, ref.kind, ref.row_id) in baseline:
            continue
        label = KIND_LABELS[ref.kind]
        node = ref.node_id or "node"
        return f"{node}: {label} is not available to your team"
    return None


def team_connection_bindings(session: Session, team_id: int) -> list[dict]:
    """Connections across all four kinds that are still scoped to ``team_id``."""
    # Imported here so model imports stay local to this helper's callers.
    from app.models.data_source import DataSource
    from app.models.host import Host
    from app.models.http_connection import HttpConnection
    from app.models.smtp_connection import SmtpConnection

    sources: tuple[tuple[ConnectionKind, object], ...] = (
        ("data_source", DataSource),
        ("host", Host),
        ("http_connection", HttpConnection),
        ("smtp_connection", SmtpConnection),
    )
    bindings: list[dict] = []
    for kind, model in sources:
        rows = session.scalars(
            select(model).where(model.team_id == team_id).order_by(model.id.asc())
        ).all()
        for row in rows:
            bindings.append(
                {"kind": kind, "id": int(getattr(row, "id")), "name": getattr(row, "name")}
            )
    return bindings
