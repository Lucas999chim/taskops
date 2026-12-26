"""Team scope for connection references in drafts, versions, and execution.

Write and admission rules: a non-admin editor may only add or change a
connection reference when the target connection is Global (``team_id IS NULL``)
or scoped to a team the editor belongs to. A reference that already existed on
the same node and config field before this save may stay unchanged, so losing a
team membership does not lock the editor out of the rest of the task.

Execution rules: before a node resolves and uses a connection, the final
resolved row is checked again against the run's triggering identity, with team
membership resolved live. That holds for request definitions, stored published
versions, and dynamic sources such as the Python SDK broker.

Connection fields must name a real connection by fixed name or id. A
template-looking value that resolves to no connection row is rejected
everywhere so an editor cannot hide a connection id behind ``{{ var.* }}`` /
``{{ input.* }}``; a connection genuinely named with braces stays literal and
is checked by its own team scope.

References are resolved with the same key rules as delete protection: the four
built-in config keys plus every connection parameter a custom operator
declares. Denial messages never repeat a hidden connection name.
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models.access import LocalUser
from app.models.auth_session import AuthSession
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.service_account import ServiceAccount
from app.services.access import (
    is_global_admin,
    visible_connection_team_ids,
)
from app.services.user_directory import identity as user_identity, is_user_global_admin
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


@dataclass(frozen=True)
class ScopeViolation:
    """A connection field that is not a fixed name or id."""

    node_id: str
    path: tuple[str, ...]
    kind: ConnectionKind


def _has_template_placeholder(value: object) -> bool:
    return isinstance(value, str) and ("{{" in value or "}}" in value)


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


def _scan_definition(
    session: Session, definition: object
) -> tuple[list[ScopeReference], list[ScopeViolation]]:
    found: list[ScopeReference] = []
    violations: list[ScopeViolation] = []
    if not isinstance(definition, dict):
        return found, violations
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return found, violations
    for node in nodes:
        if not isinstance(node, dict):
            continue
        raw_id = node.get("id")
        node_id = raw_id if isinstance(raw_id, str) else ""
        operator = node.get("operator")
        config = node.get("config")
        keys_by_kind = {
            kind: reference_keys_for(operator, kind, config)
            for kind in CONNECTION_KINDS
        }
        _walk_config(
            session,
            config,
            (),
            node_id,
            keys_by_kind,
            found,
            violations,
        )
    return found, violations


def _definition_refs(session: Session, definition: object) -> list[ScopeReference]:
    found, _violations = _scan_definition(session, definition)
    return found


def _walk_config(
    session: Session,
    value: object,
    path: tuple[str, ...],
    node_id: str,
    keys_by_kind: dict[ConnectionKind, frozenset[str]],
    found: list[ScopeReference],
    violations: list[ScopeViolation],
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
                        # A connection field holds a fixed name or id. A value
                        # with template syntax that matches no real connection
                        # row is a hidden placeholder, not a literal name.
                        # (A connection genuinely named "api-{{ input.x }}" is
                        # resolved above and scope-checked by its real team.)
                        if _has_template_placeholder(item):
                            violations.append(
                                ScopeViolation(
                                    node_id=node_id,
                                    path=child_path,
                                    kind=kind,
                                )
                            )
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
            _walk_config(
                session, item, child_path, node_id, keys_by_kind, found, violations
            )
        return
    if isinstance(value, list):
        for index, item in enumerate(value):
            _walk_config(
                session,
                item,
                path + (str(index),),
                node_id,
                keys_by_kind,
                found,
                violations,
            )


def _violation_message(violation: ScopeViolation) -> str:
    label = KIND_LABELS[violation.kind]
    node = violation.node_id or "node"
    return f"{node}: {label} must be a fixed connection reference"


def _denied_message(ref: ScopeReference) -> str:
    label = KIND_LABELS[ref.kind]
    node = ref.node_id or "node"
    return f"{node}: {label} is not available to your team"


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

    Unresolved template placeholders in connection fields are refused for every
    actor. Global admins and legacy developers are otherwise unrestricted.
    Everyone else may only add or change references to Global connections or
    connections scoped to one of their teams. Returns ``None`` when the
    definition is allowed.
    """
    refs, violations = _scan_definition(session, definition)
    if violations:
        return _violation_message(violations[0])
    if is_global_admin(actor) or actor.role == "developer":
        return None
    allowed = visible_connection_team_ids(session, actor)
    if allowed is None:
        return None
    baseline: set[tuple[str, tuple[str, ...], str, int]] | None = None
    for ref in refs:
        if ref.team_id is None or ref.team_id in allowed:
            continue
        if baseline is None:
            baseline = _baseline_bindings(session, dag_id)
        if (ref.node_id, ref.path, ref.kind, ref.row_id) in baseline:
            continue
        return _denied_message(ref)
    return None


def definition_scope_error(
    session: Session,
    allowed: frozenset[int] | set[int] | None,
    definition: object,
) -> str | None:
    """Live team-scope check for a definition about to execute.

    Unlike :func:`connection_scope_error`, an unchanged pre-existing binding
    gets no baseline exemption: the run's identity must be allowed to use the
    resolved connection right now. ``allowed`` ``None`` means unrestricted
    (global admin, legacy developer, or a scheduled/system run).
    """
    refs, violations = _scan_definition(session, definition)
    if violations:
        return _violation_message(violations[0])
    if allowed is None:
        return None
    for ref in refs:
        if ref.team_id is None or ref.team_id in allowed:
            continue
        return _denied_message(ref)
    return None


def connection_access_error(
    session: Session,
    actor: Actor,
    definition: object,
) -> str | None:
    """Strict execution-admission check for the current request actor."""
    allowed = visible_connection_team_ids(session, actor)
    return definition_scope_error(session, allowed, definition)


def node_connection_scope_error(
    session: Session,
    allowed: frozenset[int] | set[int] | None,
    *,
    node_id: str,
    operator: object,
    config: object,
) -> str | None:
    """Runtime check for one node's final (rendered) config before it runs."""
    keys_by_kind = {
        kind: reference_keys_for(operator, kind, config)
        for kind in CONNECTION_KINDS
    }
    found: list[ScopeReference] = []
    violations: list[ScopeViolation] = []
    _walk_config(
        session,
        config,
        (),
        node_id,
        keys_by_kind,
        found,
        violations,
    )
    if violations:
        return _violation_message(violations[0])
    if allowed is None:
        return None
    for ref in found:
        if ref.team_id is None or ref.team_id in allowed:
            continue
        return _denied_message(ref)
    return None


def run_connection_team_ids(
    session: Session,
    *,
    triggered_by: str | None,
    scheduled: bool,
    run: object | None = None,
) -> frozenset[int] | None:
    """Team scope for a run's triggering identity, resolved live.

    ``None`` means unrestricted: scheduled/system runs (whose authorization was
    recorded when the version was published), the local admin, and global
    admins. Any other identity, including service accounts and unresolved
    usernames, gets Global connections plus the teams it belongs to now.
    When ``run`` is supplied, a ``trigger_task`` child resolves the lineage to
    its root run so its synthetic ``task:<dag>:run:<id>`` marker never
    downgrades the root actor's team scope.
    """
    if run is not None:
        from app.services.external_task_refs import root_run

        root = root_run(session, run)
        if root is None:
            return frozenset()
        triggered_by = root.triggered_by
        scheduled = bool(root.scheduled)
    if scheduled or not triggered_by or not triggered_by.strip():
        return None
    username = triggered_by.strip()
    settings = get_settings()
    if settings.local_admin_username and username == settings.local_admin_username:
        return None
    if username.startswith("service:"):
        client_id = username[len("service:") :]
        account = session.scalar(
            select(ServiceAccount).where(ServiceAccount.client_id == client_id)
        )
        if account is None or not account.enabled:
            return frozenset()
        actor = Actor(
            username=username,
            role="service",
            auth_source="service",
            service_account_id=account.id,
        )
        return _frozen_scope(visible_connection_team_ids(session, actor))
    local_user = session.scalar(
        select(LocalUser).where(LocalUser.username == username)
    )
    if local_user is not None:
        identity_row = user_identity(session, username)
        admin = (
            bool(identity_row.is_global_admin)
            if identity_row is not None
            else bool(local_user.is_global_admin)
        )
        if admin:
            return None
        actor = Actor(
            username=username,
            role="user",
            auth_source="local_user",
            local_user_id=local_user.id,
        )
        return _frozen_scope(visible_connection_team_ids(session, actor))
    latest = session.scalars(
        select(AuthSession)
        .where(AuthSession.username == username)
        .order_by(AuthSession.id.desc())
        .limit(1)
    ).first()
    if latest is not None and latest.auth_source == "ldap":
        if is_user_global_admin(session, username):
            return None
        actor = Actor(
            username=username,
            role="user",
            auth_source="ldap",
            ldap_groups=tuple(latest.ldap_groups or ()),
        )
    else:
        actor = Actor(username=username, role="user", auth_source="unknown")
    return _frozen_scope(visible_connection_team_ids(session, actor))


def _frozen_scope(allowed: set[int] | None) -> frozenset[int] | None:
    return None if allowed is None else frozenset(allowed)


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
