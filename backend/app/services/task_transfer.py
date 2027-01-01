"""Portable Task JSON export/import and one-click Clone helpers.

Export contains only task metadata, the graph definition, and connection
references keyed by source connection id with ``{kind, name}`` values. It never
reads credential columns, so passwords, private keys and tokens cannot leave.

Import and Clone only bind connections visible to the acting user (Global
connections plus the teams they belong to), clear references that cannot be
bound, and return those as ``warnings.missing_connections``. Import always
writes only the draft and forces ``schedule_enabled = False``; Clone does the
same and also clears the schedule cursor. Neither publishes a version.
"""

from __future__ import annotations

import copy
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Literal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.data_source import DataSource
from app.models.host import Host
from app.models.http_connection import HttpConnection
from app.models.smtp_connection import SmtpConnection
from app.schemas import INT4_MAX
from app.services.access import visible_connection_team_ids
from app.services.cascade import TraversalError, plan_clear_nodes
from app.services.connection_kinds import canonical_kind
from app.services.connection_refs import CONNECTION_KINDS, ConnectionKind, reference_keys_for
from app.services.credentials import (
    find_data_source,
    find_host,
    find_http_connection,
    find_smtp_connection,
)
from app.services.external_task_refs import external_task_error, trigger_task_error
from app.services.failure_alerts import (
    FailureAlertError,
    default_alert_config,
    normalize_email_addresses,
    normalize_sla_seconds,
    normalize_webhook_path,
    read_alert_config,
)
from app.services.graph import validate_definition
from app.services.html_sanitize import sanitize_definition_html
from app.services.rbac import Actor
from app.services.schedule import ScheduleRejected, normalize_schedule
from app.services.trigger import resolve_active_version

EXPORT_SCHEMA_VERSION = 1
ExportSource = Literal["active", "draft", "version"]

_CONNECTION_MODELS: dict[str, type] = {
    "data_source": DataSource,
    "host": Host,
    "http_connection": HttpConnection,
    "smtp_connection": SmtpConnection,
}


class TaskTransferError(Exception):
    """A domain refusal that maps directly to an HTTP status and detail."""

    def __init__(self, status_code: int, detail: str) -> None:
        self.status_code = status_code
        self.detail = detail
        super().__init__(detail)


@dataclass(frozen=True)
class ConnectionRef:
    node_id: str
    field: str
    path: tuple[str | int, ...]
    kind: ConnectionKind
    raw: str | int
    connection_id: int
    name: str
    team_id: int | None


@dataclass(frozen=True)
class ReboundDefinition:
    definition: dict
    missing_connections: list[dict[str, str]]
    matched_connections: int
    nodes_count: int
    edges_count: int


@dataclass(frozen=True)
class PreparedFailureAlerts:
    alert_on_failure: bool
    smtp_connection_id: int | None
    http_connection_id: int | None
    config: dict
    missing_connections: list[dict[str, str]]
    matched_connections: int
    sla_seconds: int | None = None


@dataclass(frozen=True)
class PreparedImport:
    name: str
    description: str | None
    concurrency: int
    pass_output_to_downstream: bool
    schedule_cron: str | None
    schedule_daily_time: str | None
    schedule_timezone: str | None
    schedule_start: str | None
    schedule_end: str | None
    schedule_catch_up: bool
    definition: dict
    missing_connections: list[dict[str, str]]
    matched_connections: int
    nodes_count: int
    edges_count: int
    alert_on_failure: bool
    alert_smtp_connection_id: int | None
    alert_http_connection_id: int | None
    alert_config: dict
    sla_seconds: int | None = None


def task_slug(name: str) -> str:
    """ASCII download slug used for ``<slug>.taskops.json``."""
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return slug[:80].rstrip("-") or "task"


def _find_connection(session: Session, kind: ConnectionKind, ref: object) -> object | None:
    if isinstance(ref, bool) or not isinstance(ref, (str, int)):
        return None
    if kind == "data_source":
        return find_data_source(session, ref)
    if kind == "host":
        return find_host(session, ref)
    if kind == "http_connection":
        return find_http_connection(session, ref)
    if kind == "smtp_connection":
        return find_smtp_connection(session, ref)
    return None


def _team_visible(team_id: int | None, allowed: set[int] | None) -> bool:
    if allowed is None:
        return True
    return team_id is None or team_id in allowed


def _row_visible(row: object, allowed: set[int] | None) -> bool:
    return _team_visible(getattr(row, "team_id", None), allowed)


def _visible_connection_by_name(
    session: Session,
    kind: ConnectionKind,
    name: str,
    allowed: set[int] | None,
) -> object | None:
    model = _CONNECTION_MODELS[kind]
    row = session.scalar(select(model).where(model.name == name).limit(1))
    if row is None or not _row_visible(row, allowed):
        return None
    return row


def _walk_connection_refs(
    session: Session,
    definition: object,
    visit,
) -> None:
    if not isinstance(definition, dict):
        return
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return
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
        if isinstance(config, (dict, list)):
            _walk_config(session, config, (), node_id, keys_by_kind, visit)


def _walk_config(
    session: Session,
    value: object,
    path: tuple[str | int, ...],
    node_id: str,
    keys_by_kind: dict[ConnectionKind, frozenset[str]],
    visit,
) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            child_path = path + (key if isinstance(key, str) else str(key),)
            if (
                isinstance(key, str)
                and isinstance(item, (str, int))
                and not isinstance(item, bool)
                and not (isinstance(item, str) and item.strip() == "")
            ):
                for kind in CONNECTION_KINDS:
                    if key not in keys_by_kind[kind]:
                        continue
                    row = _find_connection(session, kind, item)
                    if row is None:
                        continue
                    visit(
                        ConnectionRef(
                            node_id=node_id,
                            field=key,
                            path=child_path,
                            kind=kind,
                            raw=item,
                            connection_id=int(getattr(row, "id")),
                            name=str(getattr(row, "name")),
                            team_id=getattr(row, "team_id", None),
                        )
                    )
                    break
            _walk_config(session, item, child_path, node_id, keys_by_kind, visit)
    elif isinstance(value, list):
        for index, item in enumerate(value):
            _walk_config(
                session, item, path + (index,), node_id, keys_by_kind, visit
            )


def export_connection_refs(
    session: Session,
    definition: object,
    *,
    allowed: set[int] | None = None,
) -> dict[str, dict[str, str]]:
    """Map each referenced connection id to portable ``{kind, name}`` only.

    Ids overlap across connection tables, so a second kind sharing the same
    numeric id is stored under a ``<kind>:<id>`` key while the first one keeps
    the plain ``<id>`` key. Import understands both forms. Connections outside
    ``allowed`` are omitted so their names never reach the export.
    """
    refs: dict[str, dict[str, str]] = {}

    def add(ref: ConnectionRef) -> None:
        if not _team_visible(ref.team_id, allowed):
            return
        entry = {"kind": ref.kind, "name": ref.name}
        base = str(ref.connection_id)
        if base not in refs:
            refs[base] = entry
        elif refs[base] != entry:
            refs[f"{ref.kind}:{ref.connection_id}"] = entry

    _walk_connection_refs(session, definition, add)
    return refs


def _redact_out_of_scope_connection_names(
    session: Session,
    definition: object,
    allowed: set[int] | None,
) -> None:
    """Clear legacy name-based connection references that are out of scope.

    Numeric ids stay in the graph (the export contract keys those through
    ``connection_refs``), but a definition that names a connection directly
    must not leak a connection name from another Team.
    """
    if allowed is None or not isinstance(definition, dict):
        return
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return
    nodes_by_id: dict[str, list[dict]] = {}
    for node in nodes:
        if not isinstance(node, dict):
            continue
        raw_id = node.get("id")
        if isinstance(raw_id, str):
            nodes_by_id.setdefault(raw_id, []).append(node)
    refs: list[ConnectionRef] = []
    _walk_connection_refs(session, definition, refs.append)
    for ref in refs:
        if _team_visible(ref.team_id, allowed):
            continue
        if isinstance(ref.raw, int):
            continue
        if isinstance(ref.raw, str) and ref.raw == str(ref.connection_id):
            continue
        for node in nodes_by_id.get(ref.node_id, []):
            container: object = node.get("config")
            for key in ref.path[:-1]:
                if isinstance(container, dict) and isinstance(key, str):
                    container = container.get(key)
                elif (
                    isinstance(container, list)
                    and isinstance(key, int)
                    and 0 <= key < len(container)
                ):
                    container = container[key]
                else:
                    container = None
                    break
            last = ref.path[-1]
            if (
                isinstance(container, dict)
                and isinstance(last, str)
                and container.get(last) == ref.raw
            ):
                container[last] = None
            elif (
                isinstance(container, list)
                and isinstance(last, int)
                and 0 <= last < len(container)
                and container[last] == ref.raw
            ):
                container[last] = None


def export_task_metadata(dag: Dag) -> dict:
    return {
        "name": dag.name,
        "description": dag.description,
        "concurrency": int(dag.concurrency),
        "pass_output_to_downstream": bool(dag.pass_output_to_downstream),
        "is_enabled": bool(dag.is_enabled),
        "schedule_enabled": bool(dag.schedule_enabled),
        "schedule_cron": dag.schedule_cron,
        "schedule_daily_time": dag.schedule_daily_time,
        "schedule_timezone": dag.schedule_timezone,
        "schedule_start": dag.schedule_start,
        "schedule_end": dag.schedule_end,
        "schedule_catch_up": bool(dag.schedule_catch_up),
    }


def select_export_definition(
    session: Session,
    dag: Dag,
    *,
    source: ExportSource | None,
    version_id: int | None,
) -> dict:
    chosen = source
    if chosen is None:
        if version_id is not None:
            chosen = "version"
        else:
            chosen = "active" if resolve_active_version(session, dag) is not None else "draft"
    if chosen == "active":
        version = resolve_active_version(session, dag)
        if version is None or not isinstance(version.definition, dict):
            raise TaskTransferError(404, "active version not found")
        return version.definition
    if chosen == "draft":
        if not isinstance(dag.draft_definition, dict):
            raise TaskTransferError(404, "draft definition not found")
        return dag.draft_definition
    if version_id is None:
        raise TaskTransferError(400, "version_id is required for source=version")
    version = session.get(DagVersion, version_id)
    if version is None or version.dag_id != dag.id or not isinstance(version.definition, dict):
        raise TaskTransferError(404, "version not found")
    return version.definition


def export_failure_alerts(
    session: Session,
    dag: Dag,
    *,
    allowed: set[int] | None = None,
) -> dict:
    """Portable alert settings: switches/recipients plus ``{kind,name}`` refs.

    Alert connections outside ``allowed`` are omitted like a missing binding so
    their names are not disclosed to the exporting actor.
    """
    config = read_alert_config(dag.alert_config)

    def connection_ref(kind: ConnectionKind, connection_id: int | None) -> dict[str, str] | None:
        if connection_id is None:
            return None
        model = _CONNECTION_MODELS[kind]
        row = session.get(model, connection_id)
        if row is None or not _row_visible(row, allowed):
            return None
        return {"kind": kind, "name": str(getattr(row, "name"))}

    return {
        "alert_on_failure": bool(dag.alert_on_failure),
        "email_enabled": bool(config["email_enabled"]),
        "email_to": list(config["email_to"]),
        "email_cc": list(config["email_cc"]),
        "email_bcc": list(config["email_bcc"]),
        "webhook_enabled": bool(config["webhook_enabled"]),
        "webhook_path": str(config["webhook_path"]),
        "sla_seconds": dag.sla_seconds,
        "smtp_connection": connection_ref(
            "smtp_connection", dag.alert_smtp_connection_id
        ),
        "http_connection": connection_ref(
            "http_connection", dag.alert_http_connection_id
        ),
    }


def build_export_document(
    session: Session,
    dag: Dag,
    definition: dict,
    *,
    actor: Actor | None = None,
) -> dict:
    sanitized = sanitize_definition_html(copy.deepcopy(definition))
    clean = sanitized if isinstance(sanitized, dict) else {"nodes": [], "edges": []}
    allowed = visible_connection_team_ids(session, actor) if actor is not None else None
    _redact_out_of_scope_connection_names(session, clean, allowed)
    return {
        "schema_version": EXPORT_SCHEMA_VERSION,
        "exported_at": datetime.now(timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z"),
        "task": export_task_metadata(dag),
        "definition": clean,
        "connection_refs": export_connection_refs(session, clean, allowed=allowed),
        "failure_alerts": export_failure_alerts(session, dag, allowed=allowed),
    }


def ensure_name_available(session: Session, name: str) -> None:
    existing = session.scalar(select(Dag.id).where(Dag.name == name).limit(1))
    if existing is not None:
        raise TaskTransferError(409, "dag name already exists")


def _parse_refs(raw_refs: object) -> tuple[dict[str, tuple[str | None, str]], list[tuple[str | None, str]]]:
    by_key: dict[str, tuple[str | None, str]] = {}
    entries: list[tuple[str | None, str]] = []
    if not isinstance(raw_refs, dict):
        return by_key, entries
    for key, value in raw_refs.items():
        if not isinstance(key, str) or not isinstance(value, dict):
            continue
        name = value.get("name")
        if not isinstance(name, str) or name == "":
            continue
        raw_kind = value.get("kind")
        kind: str | None = None
        if raw_kind is not None:
            try:
                kind = canonical_kind(raw_kind)
            except ValueError:
                continue
        by_key[key] = (kind, name)
        entries.append((kind, name))
    return by_key, entries


def _source_reference(
    by_key: dict[str, tuple[str | None, str]],
    entries: list[tuple[str | None, str]],
    raw: str | int,
    field_kinds: list[str],
) -> tuple[str, str] | None:
    raw_key = str(raw)
    for kind in field_kinds:
        entry = by_key.get(f"{kind}:{raw_key}")
        if entry is not None and (entry[0] is None or entry[0] == kind):
            return kind, entry[1]
    direct = by_key.get(raw_key)
    if direct is not None:
        entry_kind, entry_name = direct
        if entry_kind is None:
            return field_kinds[0], entry_name
        if entry_kind in field_kinds:
            return entry_kind, entry_name
        return None
    if isinstance(raw, str):
        for entry_kind, entry_name in entries:
            if entry_name == raw and entry_kind in field_kinds:
                return entry_kind, entry_name
        if not raw.isdigit():
            return field_kinds[0], raw
    return None


def _rewrite_config(
    session: Session,
    allowed: set[int] | None,
    value: object,
    node_id: str,
    keys_by_kind: dict[ConnectionKind, frozenset[str]],
    by_key: dict[str, tuple[str | None, str]],
    entries: list[tuple[str | None, str]],
    missing: list[dict[str, str]],
    counters: dict[str, int],
) -> None:
    if isinstance(value, dict):
        for key, item in list(value.items()):
            if (
                isinstance(key, str)
                and isinstance(item, (str, int))
                and not isinstance(item, bool)
                and not (isinstance(item, str) and item.strip() == "")
            ):
                field_kinds = [kind for kind in CONNECTION_KINDS if key in keys_by_kind[kind]]
                if field_kinds:
                    source = _source_reference(by_key, entries, item, field_kinds)
                    if source is None:
                        missing.append(
                            {
                                "node_id": node_id,
                                "field": key,
                                "kind": field_kinds[0],
                                "name": str(item),
                            }
                        )
                        value[key] = None
                    else:
                        source_kind, source_name = source
                        target = _visible_connection_by_name(
                            session, source_kind, source_name, allowed
                        )
                        if target is None:
                            missing.append(
                                {
                                    "node_id": node_id,
                                    "field": key,
                                    "kind": source_kind,
                                    "name": source_name,
                                }
                            )
                            value[key] = None
                        else:
                            value[key] = (
                                int(getattr(target, "id"))
                                if isinstance(item, int)
                                else str(getattr(target, "id"))
                            )
                            counters["matched"] += 1
                    continue
            _rewrite_config(
                session,
                allowed,
                item,
                node_id,
                keys_by_kind,
                by_key,
                entries,
                missing,
                counters,
            )
    elif isinstance(value, list):
        for item in value:
            _rewrite_config(
                session,
                allowed,
                item,
                node_id,
                keys_by_kind,
                by_key,
                entries,
                missing,
                counters,
            )


def rebind_definition(
    session: Session,
    actor: Actor,
    definition: dict,
    raw_refs: object,
) -> ReboundDefinition:
    allowed = visible_connection_team_ids(session, actor)
    by_key, entries = _parse_refs(raw_refs)
    rebound = copy.deepcopy(definition)
    missing: list[dict[str, str]] = []
    counters = {"matched": 0}
    nodes = rebound.get("nodes")
    edges = rebound.get("edges")
    nodes_count = len(nodes) if isinstance(nodes, list) else 0
    edges_count = len(edges) if isinstance(edges, list) else 0
    if isinstance(nodes, list):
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
            if isinstance(config, (dict, list)):
                _rewrite_config(
                    session,
                    allowed,
                    config,
                    node_id,
                    keys_by_kind,
                    by_key,
                    entries,
                    missing,
                    counters,
                )
    return ReboundDefinition(
        definition=rebound,
        missing_connections=missing,
        matched_connections=counters["matched"],
        nodes_count=nodes_count,
        edges_count=edges_count,
    )


def _keeps_visible_config(
    session: Session,
    allowed: set[int] | None,
    value: object,
    node_id: str,
    keys_by_kind: dict[ConnectionKind, frozenset[str]],
    missing: list[dict[str, str]],
) -> None:
    if isinstance(value, dict):
        for key, item in list(value.items()):
            if (
                isinstance(key, str)
                and isinstance(item, (str, int))
                and not isinstance(item, bool)
                and not (isinstance(item, str) and item.strip() == "")
            ):
                field_kinds = [kind for kind in CONNECTION_KINDS if key in keys_by_kind[kind]]
                if field_kinds:
                    visible = False
                    hidden_kind: str | None = None
                    for kind in field_kinds:
                        row = _find_connection(session, kind, item)
                        if row is None:
                            continue
                        if _row_visible(row, allowed):
                            visible = True
                            break
                        if hidden_kind is None:
                            hidden_kind = kind
                    if not visible:
                        # Report only what the definition already shows; never
                        # reveal the name of a connection outside actor scope.
                        missing.append(
                            {
                                "node_id": node_id,
                                "field": key,
                                "kind": hidden_kind or field_kinds[0],
                                "name": str(item),
                            }
                        )
                        value[key] = None
                    continue
            _keeps_visible_config(session, allowed, item, node_id, keys_by_kind, missing)
    elif isinstance(value, list):
        for item in value:
            _keeps_visible_config(session, allowed, item, node_id, keys_by_kind, missing)


def clone_definition_for_actor(
    session: Session,
    actor: Actor,
    definition: object,
) -> tuple[dict, list[dict[str, str]]]:
    allowed = visible_connection_team_ids(session, actor)
    cloned = sanitize_definition_html(copy.deepcopy(definition))
    if not isinstance(cloned, dict):
        raise TaskTransferError(422, "source definition is not a JSON object")
    missing: list[dict[str, str]] = []
    nodes = cloned.get("nodes")
    if isinstance(nodes, list):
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
            if isinstance(config, (dict, list)):
                _keeps_visible_config(
                    session, allowed, config, node_id, keys_by_kind, missing
                )
    return cloned, missing


def _export_bool(raw: dict, key: str) -> bool:
    value = raw.get(key, False)
    if not isinstance(value, bool):
        raise TaskTransferError(422, f"failure_alerts.{key} must be a boolean")
    return value


def _export_alert_ref(raw: object, field: str, expected_kind: ConnectionKind) -> str | None:
    if raw is None:
        return None
    if isinstance(raw, str):
        name = raw.strip()
        return name or None
    if not isinstance(raw, dict):
        raise TaskTransferError(
            422, f"failure_alerts.{field} must be an object with kind and name"
        )
    name = raw.get("name")
    if not isinstance(name, str) or name.strip() == "":
        raise TaskTransferError(422, f"failure_alerts.{field}.name is required")
    kind = raw.get("kind")
    if kind is not None and kind != expected_kind:
        raise TaskTransferError(
            422, f"failure_alerts.{field}.kind must be {expected_kind}"
        )
    return name.strip()


def bind_imported_failure_alerts(
    session: Session,
    allowed: set[int] | None,
    raw: object,
) -> PreparedFailureAlerts:
    """Re-bind exported alert connection refs by name within actor scope.

    Legacy exports without ``failure_alerts`` stay disabled. A missing or
    out-of-scope connection keeps the import successful, adds a structured
    warning, clears that binding, and disables the unbound channel.
    """
    if raw is None:
        return PreparedFailureAlerts(
            alert_on_failure=False,
            smtp_connection_id=None,
            http_connection_id=None,
            config=default_alert_config(),
            missing_connections=[],
            matched_connections=0,
        )
    if not isinstance(raw, dict):
        raise TaskTransferError(422, "failure_alerts must be an object")
    alert_on_failure = _export_bool(raw, "alert_on_failure")
    email_enabled = _export_bool(raw, "email_enabled")
    webhook_enabled = _export_bool(raw, "webhook_enabled")
    try:
        # Older exports omit sla_seconds; treat that as disabled.
        sla_seconds = normalize_sla_seconds(raw.get("sla_seconds"))
    except FailureAlertError as exc:
        raise TaskTransferError(422, f"failure_alerts.{exc.detail}") from None
    if sla_seconds is not None and not email_enabled and not webhook_enabled:
        raise TaskTransferError(
            422,
            "failure_alerts.sla_seconds requires email or webhook alerts to be enabled",
        )
    try:
        email_to = normalize_email_addresses(
            raw.get("email_to", []), "failure_alerts.email_to"
        )
        email_cc = normalize_email_addresses(
            raw.get("email_cc", []), "failure_alerts.email_cc"
        )
        email_bcc = normalize_email_addresses(
            raw.get("email_bcc", []), "failure_alerts.email_bcc"
        )
        webhook_path = normalize_webhook_path(raw.get("webhook_path", ""))
    except FailureAlertError as exc:
        raise TaskTransferError(exc.status_code, exc.detail) from None

    missing: list[dict[str, str]] = []
    matched = 0

    def bind_ref(field: str, kind: ConnectionKind) -> int | None:
        nonlocal matched
        name = _export_alert_ref(raw.get(field), field, kind)
        if name is None:
            return None
        target = _visible_connection_by_name(session, kind, name, allowed)
        if target is None:
            missing.append(
                {
                    "node_id": "failure_alerts",
                    "field": field,
                    "kind": kind,
                    "name": name,
                }
            )
            return None
        matched += 1
        return int(getattr(target, "id"))

    smtp_id = bind_ref("smtp_connection", "smtp_connection")
    http_id = bind_ref("http_connection", "http_connection")
    if smtp_id is None:
        email_enabled = False
    if http_id is None:
        webhook_enabled = False
    if alert_on_failure and not email_enabled and not webhook_enabled:
        alert_on_failure = False
    if sla_seconds is not None and not email_enabled and not webhook_enabled:
        # No delivery channel survived binding, so an SLA with nowhere to send
        # is cleared instead of leaving an invalid task configuration.
        sla_seconds = None
    config = {
        "email_enabled": bool(email_enabled),
        "email_to": email_to,
        "email_cc": email_cc,
        "email_bcc": email_bcc,
        "webhook_enabled": bool(webhook_enabled),
        "webhook_path": webhook_path,
    }
    return PreparedFailureAlerts(
        alert_on_failure=bool(alert_on_failure),
        smtp_connection_id=smtp_id,
        http_connection_id=http_id,
        config=config,
        missing_connections=missing,
        matched_connections=matched,
        sla_seconds=sla_seconds,
    )


def clone_failure_alerts_for_actor(
    session: Session,
    allowed: set[int] | None,
    source_dag: Dag,
) -> PreparedFailureAlerts:
    """Copy alert settings, clearing bindings the cloning actor cannot see."""
    config = read_alert_config(source_dag.alert_config)
    alert_on_failure = bool(source_dag.alert_on_failure)
    email_enabled = bool(config["email_enabled"])
    webhook_enabled = bool(config["webhook_enabled"])
    missing: list[dict[str, str]] = []
    matched = 0

    def bind_existing(kind: ConnectionKind, connection_id: int | None, field: str) -> int | None:
        nonlocal matched
        if connection_id is None:
            return None
        model = _CONNECTION_MODELS[kind]
        row = session.get(model, connection_id)
        if row is None or not _row_visible(row, allowed):
            # Match the clone definition warning: ids only, never hidden names.
            missing.append(
                {
                    "node_id": "failure_alerts",
                    "field": field,
                    "kind": kind,
                    "name": str(connection_id),
                }
            )
            return None
        matched += 1
        return int(connection_id)

    smtp_id = bind_existing(
        "smtp_connection", source_dag.alert_smtp_connection_id, "smtp_connection"
    )
    http_id = bind_existing(
        "http_connection", source_dag.alert_http_connection_id, "http_connection"
    )
    if smtp_id is None:
        email_enabled = False
    if http_id is None:
        webhook_enabled = False
    if alert_on_failure and not email_enabled and not webhook_enabled:
        alert_on_failure = False
    sla_seconds = source_dag.sla_seconds
    if sla_seconds is not None and not email_enabled and not webhook_enabled:
        # The clone lost every alert channel, so it cannot deliver SLA warnings.
        sla_seconds = None
    cloned_config = {
        "email_enabled": bool(email_enabled),
        "email_to": list(config["email_to"]),
        "email_cc": list(config["email_cc"]),
        "email_bcc": list(config["email_bcc"]),
        "webhook_enabled": bool(webhook_enabled),
        "webhook_path": str(config["webhook_path"]),
    }
    return PreparedFailureAlerts(
        alert_on_failure=alert_on_failure,
        smtp_connection_id=smtp_id,
        http_connection_id=http_id,
        config=cloned_config,
        missing_connections=missing,
        matched_connections=matched,
        sla_seconds=sla_seconds,
    )


def _optional_text(task: dict, key: str, *, max_length: int) -> str | None:
    value = task.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise TaskTransferError(422, f"task.{key} must be a string or null")
    if len(value) > max_length:
        raise TaskTransferError(422, f"task.{key} is too long")
    return value


def prepare_import(
    session: Session,
    actor: Actor,
    document: object,
    *,
    name_override: str | None,
) -> PreparedImport:
    if not isinstance(document, dict):
        raise TaskTransferError(422, "import document must be a JSON object")
    version = document.get("schema_version")
    if type(version) is not int or version != EXPORT_SCHEMA_VERSION:
        raise TaskTransferError(422, "schema_version must be 1")
    task = document.get("task")
    if not isinstance(task, dict):
        raise TaskTransferError(422, "import document is missing task metadata")
    raw_refs = document.get("connection_refs", {})
    if not isinstance(raw_refs, dict):
        raise TaskTransferError(422, "connection_refs must be an object")

    if name_override is not None and name_override.strip() != "":
        name = name_override.strip()
    else:
        raw_name = task.get("name")
        if not isinstance(raw_name, str) or raw_name.strip() == "":
            raise TaskTransferError(422, "name is required")
        name = raw_name.strip()
    if len(name) > 255:
        raise TaskTransferError(422, "name must be at most 255 characters")

    raw_description = task.get("description")
    if raw_description is None:
        description = None
    elif isinstance(raw_description, str):
        description = raw_description.strip() or None
    else:
        raise TaskTransferError(422, "task.description must be a string or null")

    raw_concurrency = task.get("concurrency", 1)
    if (
        isinstance(raw_concurrency, bool)
        or not isinstance(raw_concurrency, int)
        or raw_concurrency < 1
        or raw_concurrency > INT4_MAX
    ):
        raise TaskTransferError(422, "task.concurrency must be an integer of at least 1")
    raw_pass_output = task.get("pass_output_to_downstream", False)
    if not isinstance(raw_pass_output, bool):
        raise TaskTransferError(422, "task.pass_output_to_downstream must be a boolean")
    # ``is_enabled`` is exported for round-tripping metadata, but import always
    # creates an enabled Draft so a disabled export never reappears hidden.
    raw_enabled = task.get("is_enabled", True)
    if not isinstance(raw_enabled, bool):
        raise TaskTransferError(422, "task.is_enabled must be a boolean")
    raw_catch_up = task.get("schedule_catch_up", True)
    if not isinstance(raw_catch_up, bool):
        raise TaskTransferError(422, "task.schedule_catch_up must be a boolean")

    cron = _optional_text(task, "schedule_cron", max_length=128)
    daily_time = _optional_text(task, "schedule_daily_time", max_length=8)
    timezone_name = _optional_text(task, "schedule_timezone", max_length=64)
    start = _optional_text(task, "schedule_start", max_length=32)
    end = _optional_text(task, "schedule_end", max_length=32)
    try:
        schedule = normalize_schedule(
            enabled=False,
            cron=cron,
            daily_time=daily_time,
            timezone_name=timezone_name,
            catch_up=raw_catch_up,
            start=start,
            end=end,
        )
    except ScheduleRejected as exc:
        raise TaskTransferError(422, f"invalid schedule metadata: {exc.detail}") from None

    raw_definition = document.get("definition")
    if not isinstance(raw_definition, dict):
        raise TaskTransferError(422, "definition must be a JSON object")
    sanitized = sanitize_definition_html(copy.deepcopy(raw_definition))
    if not isinstance(sanitized, dict):
        raise TaskTransferError(422, "definition must be a JSON object")
    problem = validate_definition(sanitized)
    if problem:
        raise TaskTransferError(422, problem)
    try:
        plan_clear_nodes(sanitized, cascade=False, node_id=None)
    except TraversalError as exc:
        if exc.cause == "edge_endpoint_missing":
            raise TaskTransferError(
                422, "edge_endpoint_missing: an edge points at a missing node"
            ) from None
        raise TaskTransferError(422, exc.cause) from None

    rebound = rebind_definition(session, actor, sanitized, raw_refs)
    sensor_problem = external_task_error(
        session,
        actor,
        0,
        rebound.definition,
        require_complete=False,
    )
    if sensor_problem:
        raise TaskTransferError(422, sensor_problem)
    trigger_problem = trigger_task_error(
        session,
        actor,
        0,
        rebound.definition,
        require_complete=False,
    )
    if trigger_problem:
        raise TaskTransferError(422, trigger_problem)
    raw_alerts = document.get("failure_alerts")
    if raw_alerts is None:
        raw_alerts = task.get("failure_alerts")
    allowed = visible_connection_team_ids(session, actor)
    alerts = bind_imported_failure_alerts(session, allowed, raw_alerts)
    return PreparedImport(
        name=name,
        description=description,
        concurrency=raw_concurrency,
        pass_output_to_downstream=raw_pass_output,
        schedule_cron=schedule.cron,
        schedule_daily_time=schedule.daily_time,
        schedule_timezone=schedule.timezone,
        schedule_start=schedule.start,
        schedule_end=schedule.end,
        schedule_catch_up=bool(schedule.catch_up),
        definition=rebound.definition,
        missing_connections=[*rebound.missing_connections, *alerts.missing_connections],
        matched_connections=rebound.matched_connections + alerts.matched_connections,
        nodes_count=rebound.nodes_count,
        edges_count=rebound.edges_count,
        alert_on_failure=alerts.alert_on_failure,
        alert_smtp_connection_id=alerts.smtp_connection_id,
        alert_http_connection_id=alerts.http_connection_id,
        alert_config=alerts.config,
        sla_seconds=alerts.sla_seconds,
    )
