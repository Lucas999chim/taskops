"""JSON-ready run and audit payloads."""

from __future__ import annotations

from collections.abc import Mapping
from datetime import datetime, timezone
from typing import Never

from sqlalchemy.orm import Session

from app.config import get_settings
from app.models.attempt import Attempt
from app.models.audit import Audit
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.data_source import DataSource
from app.models.host import Host
from app.models.http_connection import HttpConnection
from app.models.smtp_connection import SmtpConnection
from app.models.run import Run
from app.services.connection_gate import ConnectionWait
from app.services.design_lock import HEARTBEAT_SECONDS, LEASE_TTL_SECONDS, ClaimResult, Holding, Watching
from app.services.graph import CONTROL_OPERATORS, is_control_operator, node_map
from app.services.lifecycle import status_value
from app.services.manual_marks import manual_marks_payload
from app.services.logs import (
    attempt_log_file,
    log_row_details,
    log_time_bounds,
    log_timestamp,
)
from app.services.html_sanitize import sanitize_definition_html
from app.services.node_runs import ready_attempt_ids, run_node_counts
from app.services.reschedule import wake_hidden
from app.services.run_inputs import inputs_payload

SAFE_NODE_FAILURE_MESSAGE = (
    "Node failed. Contact the task editor or an administrator for technical details."
)
SAFE_NODE_CANCELLED_MESSAGE = "Node cancelled."


def safe_error_summary(status: str) -> str | None:
    """Generic status-safe failure text for callers without technical log access."""
    if status == "failed":
        return SAFE_NODE_FAILURE_MESSAGE
    if status == "cancelled":
        return SAFE_NODE_CANCELLED_MESSAGE
    return None


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.isoformat()


def attempt_payload(
    attempt: Attempt,
    operator: str | None = None,
    *,
    dag_id: int | None = None,
    wait: ConnectionWait | None = None,
    ready: bool = False,
    node_class: str | None = None,
    include_technical_details: bool = True,
) -> dict:
    started_at = log_timestamp(attempt.started_at) if attempt.started_at else None
    finished_at = log_timestamp(attempt.finished_at) if attempt.finished_at else None
    status = status_value(attempt.status)
    error_summary = (
        attempt.error_summary if status in {"failed", "cancelled"} else None
    )
    # Persisted columns are the source of truth. Only a row that predates them
    # (or has not been written yet) is allowed to touch the log file.
    needs_summary = (
        include_technical_details
        and status in {"failed", "cancelled"}
        and error_summary is None
    )
    if dag_id is not None and (
        started_at is None or finished_at is None or needs_summary
    ):
        if include_technical_details:
            log_started, log_finished, log_error = log_row_details(
                attempt_log_file(dag_id, attempt.run_id, attempt.id)
            )
            started_at = started_at or log_started
            finished_at = finished_at or log_finished
            if status in {"failed", "cancelled"}:
                error_summary = error_summary or log_error
        else:
            log_started, log_finished = log_time_bounds(
                attempt_log_file(dag_id, attempt.run_id, attempt.id)
            )
            started_at = started_at or log_started
            finished_at = finished_at or log_finished
    if not include_technical_details:
        error_summary = safe_error_summary(status)
    return {
        "id": attempt.id,
        "run_id": attempt.run_id,
        "node_id": attempt.node_id,
        "operator": operator,
        "attempt_number": attempt.attempt_number,
        "status": status,
        "read_only": bool(attempt.read_only),
        "log_path": attempt.log_path if include_technical_details else None,
        "started_at": started_at,
        "finished_at": finished_at,
        "error_summary": error_summary,
        "connection_wait": wait.as_dict() if wait is not None else None,
        # Node-level additive fields (ADR §8.1). lease_owner stays internal.
        "node_class": node_class
        or ("control" if operator in CONTROL_OPERATORS else "executable"),
        "retry_index": int(attempt.retry_index or 0),
        "ready": bool(ready),
        "selected_edge": attempt.selected_edge,
        "selected_nodes": attempt.selected_nodes,
        "failure_cause": attempt.failure_cause if include_technical_details else None,
        "lease_expires_at": _iso(attempt.lease_expires_at),
        # Manual Mark Node Success metadata. Legacy rows stay null.
        "marked_success_by": attempt.marked_success_by,
        "marked_success_at": _iso(attempt.marked_success_at),
        # Reschedule foundation. Additive for existing API clients. A wake time
        # derived from a secret Variable or sensitive input stays internal for
        # the scheduler and is never returned by the API.
        "first_started_at": _iso(attempt.first_started_at),
        "reschedule_at": (
            None if wake_hidden(attempt.sensor_state) else _iso(attempt.reschedule_at)
        ),
        "reschedule_summary": (
            _reschedule_summary(attempt.sensor_state)
            if include_technical_details
            else None
        ),
        "sensor_state": attempt.sensor_state if include_technical_details else None,
    }


def _reschedule_summary(state: object) -> str | None:
    if not isinstance(state, dict):
        return None
    summary = state.get("__summary__")
    if not isinstance(summary, str) or not summary:
        # Retry backoff rows are engine-written and store their summary under
        # the plain ``summary`` key instead of the operator round keys.
        summary = state.get("summary")
    return summary if isinstance(summary, str) and summary else None


def run_payload(
    run: Run,
    attempts: list[Attempt],
    version: DagVersion | None,
    waits: Mapping[int, ConnectionWait],
    *,
    session: Session | None = None,
    include_technical_details: bool = True,
) -> dict:
    """Run detail, including the immutable graph snapshot for this run.

    ``version`` is the DagVersion this run was queued against. Later
    publishes do not replace it. List endpoints stay on the summary payload
    and do not include the graph. ``waits`` comes from
    ``connection_gate.connection_waits`` and marks attempts waiting for a seat.

    When ``session`` is supplied, the Phase 5 node counters and the ready set
    come from the same database snapshot as the run row. A caller without a
    session (a debug or dry-run payload test) still gets additive defaults
    derived from the attempt rows.
    """
    raw_definition = version.definition if version is not None else None
    definition = sanitize_definition_html(raw_definition) if raw_definition is not None else None
    operators = _operators(definition)
    control_nodes = {
        node_id
        for node_id, node in node_map(raw_definition).items()
        if is_control_operator(node.get("operator"), node.get("config"))
    }
    payload = run_summary_payload(run, version=_version_number(version))
    payload["definition"] = definition if isinstance(definition, dict) else None
    payload["inputs"] = inputs_payload(run.inputs)

    ready_ids: set[int] = set()
    counts = _attempt_counts(attempts, control_nodes)
    if session is not None and version is not None:
        counts = run_node_counts(session, run, version.definition)
        ready_ids = set(ready_attempt_ids(session, run_id=run.id))
    payload["node_mode"] = bool(run.node_mode)
    payload["node_max_parallel"] = (
        int(run.node_max_parallel) if run.node_max_parallel is not None else None
    )
    payload.update(counts)
    payload["attempts"] = [
        attempt_payload(
            attempt,
            operators.get(attempt.node_id) if attempt.node_id else None,
            dag_id=run.dag_id,
            wait=waits.get(attempt.id),
            ready=attempt.id in ready_ids,
            node_class=(
                "control"
                if attempt.node_id is not None and attempt.node_id in control_nodes
                else None
            ),
            include_technical_details=include_technical_details,
        )
        for attempt in attempts
    ]
    payload["manual_marks"] = manual_marks_payload(
        run, attempts, include_nodes=True
    )
    return payload


def _strip_manual_mark_nodes(payload: dict) -> None:
    """Drop per-node mark identities from a run payload."""
    marks = payload.get("manual_marks")
    if isinstance(marks, dict):
        marks.pop("nodes", None)


def strip_run_definition(payload: dict) -> dict:
    """Remove the graph snapshot from a run payload.

    A service account may trigger and inspect a run it started, but the
    complete ``nodes``/``edges`` definition stays with the integration
    version endpoints, which strip it the same way.
    """
    payload.pop("definition", None)
    payload.pop("try_node_id", None)
    # Keep machine clients' attempt rows for polling/log access while removing
    # node identity and topology fields they must never see.
    attempts = payload.get("attempts")
    if isinstance(attempts, list):
        for attempt in attempts:
            if isinstance(attempt, dict):
                attempt["node_id"] = None
                attempt["operator"] = None
                attempt["node_class"] = None
                attempt["selected_edge"] = None
                attempt["selected_nodes"] = None
    _strip_manual_mark_nodes(payload)
    return payload


def strip_run_summary_node_ids(payload: dict) -> dict:
    """Null node identifier fields in a run list/summary payload."""
    if "try_node_id" in payload:
        payload["try_node_id"] = None
    if "node_id" in payload:
        payload["node_id"] = None
    _strip_manual_mark_nodes(payload)
    return payload


def strip_run_node_structure(payload: dict) -> dict:
    """Remove the graph snapshot and every node-level detail from a run payload.

    Used for human callers without ``task.view_dag`` on the run's task. The
    run-level summary stays intact: status, timestamps, trigger actor, inputs,
    progress counters, permissions, and technical-log visibility. Per-node
    attempts (which carry node ids, labels, operators, and node-level timing)
    and the single-node ``try_node_id`` field are dropped so a caller cannot
    reconstruct the internal topology through the API.
    """
    strip_run_definition(payload)
    payload["attempts"] = []
    payload.pop("try_node_id", None)
    return payload


def redact_run_log_node_identity(payload: dict) -> dict:
    """Merge aggregated log segments into one neutral run-output segment.

    Callers without ``task.view_dag`` may still read the run-level output log,
    but segment node ids, labels, operators, and per-node statuses would reveal
    the hidden graph. The concatenated log text, run timestamps, and run status
    stay available so the All logs view keeps working.
    """
    nodes = payload.get("nodes")
    if not isinstance(nodes, list):
        return payload
    texts: list[str] = []
    omitted = False
    truncated = False
    for row in nodes:
        if not isinstance(row, dict):
            continue
        text = row.get("log")
        if isinstance(text, str) and text:
            texts.append(text)
        omitted = omitted or bool(row.get("log_omitted"))
        truncated = truncated or bool(row.get("log_truncated"))
    combined = "\n".join(texts)
    payload["nodes"] = [
        {
            "node_id": "run-output",
            "label": "Run output",
            "operator_type": None,
            "attempt_id": None,
            "attempt_number": None,
            "retry_index": None,
            "status": payload.get("status") or "running",
            "started_at": payload.get("started_at"),
            "finished_at": payload.get("finished_at"),
            "duration_ms": None,
            "error": None,
            "log": combined,
            "log_truncated": truncated,
            "log_omitted": omitted,
            "log_bytes": len(combined.encode("utf-8")),
            "failure_cause": None,
        }
    ]
    return payload


def redact_run_artifact_producers(payload: dict) -> dict:
    """Hide node attribution from run artifacts for callers without view_dag."""
    artifacts = payload.get("artifacts")
    if isinstance(artifacts, list):
        for row in artifacts:
            if isinstance(row, dict):
                row["producer_node_id"] = None
                row["producer_node_name"] = None
    return payload


def sanitize_run_payload(payload: dict) -> dict:
    """Strip technical log paths and internal error details from a run payload."""
    payload["can_view_technical_logs"] = False
    attempts = payload.get("attempts")
    if isinstance(attempts, list):
        for attempt in attempts:
            if not isinstance(attempt, dict):
                continue
            status = str(attempt.get("status", ""))
            attempt["log_path"] = None
            attempt["error_summary"] = safe_error_summary(status)
            attempt["failure_cause"] = None
            attempt["reschedule_summary"] = None
            attempt["sensor_state"] = None
    return payload


def _attempt_counts(
    attempts: list[Attempt],
    control_nodes: set[str],
) -> dict[str, int]:
    """Fallback counters when the caller has no database session."""
    current: dict[str, Attempt] = {}
    for attempt in attempts:
        if attempt.read_only or attempt.node_id is None:
            continue
        key = (attempt.attempt_number or 0, attempt.retry_index or 0)
        held = current.get(attempt.node_id)
        if held is None or key > (held.attempt_number or 0, held.retry_index or 0):
            current[attempt.node_id] = attempt
    control = sum(1 for node_id in current if node_id in control_nodes)
    running = sum(
        1
        for node_id, attempt in current.items()
        if node_id not in control_nodes
        and status_value(attempt.status) == "running"
    )
    rescheduled = sum(
        1
        for attempt in current.values()
        if status_value(attempt.status) == "rescheduled"
    )
    return {
        "running_nodes": running,
        "rescheduled_nodes": rescheduled,
        "ready_nodes": 0,
        "control_nodes": control,
    }


def run_summary_payload(
    run: Run, *, version: int, manual_marks: dict | None = None
) -> dict:
    """Run fields for a history list. Attempt bodies stay on GET /runs/{id}."""
    return {
        "id": run.id,
        "dag_id": run.dag_id,
        "dag_version_id": run.dag_version_id,
        "version": version,
        "kind": run.kind,
        "status": status_value(run.status),
        "triggered_by": run.triggered_by,
        "parent_run_id": run.parent_run_id,
        "trigger_depth": int(run.trigger_depth or 0),
        "debug": bool(run.debug),
        "try_node_id": run.try_node_id,
        "dry_run": bool(run.dry_run),
        "scheduled": bool(run.scheduled),
        "scheduled_for": _iso(run.scheduled_for),
        "queue_delay_ms": _queue_delay_ms(run),
        "created_at": _iso(run.created_at),
        "started_at": _iso(run.started_at),
        "finished_at": _iso(run.finished_at),
        "marked_success_by": run.marked_success_by,
        "marked_success_at": _iso(run.marked_success_at),
        "manual_marks": (
            manual_marks if manual_marks is not None else manual_marks_payload(run)
        ),
    }


def _queue_delay_ms(run: Run) -> int | None:
    """Milliseconds between the due time and the actual start, never negative."""
    if run.started_at is None:
        return None
    reference = run.scheduled_for or run.created_at
    if reference is None:
        return None
    return max(0, int((_naive_utc(run.started_at) - _naive_utc(reference)).total_seconds() * 1000))


def _naive_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def _version_number(version: DagVersion | None) -> int:
    if version is None:
        return 0
    return version.version


def run_list_payload(
    run: Run,
    dag_name: str,
    *,
    version: int,
    node_counts: Mapping[str, int] | None = None,
    manual_marks: dict | None = None,
) -> dict:
    """Global run list. Same summary as task history, plus the task name and
    node progress. Callers compute ``node_counts`` and ``manual_marks`` for the
    whole page in one query each so the list stays free of per-run N+1 reads.
    List payloads never include ``manual_marks.nodes``.
    """
    payload = run_summary_payload(run, version=version, manual_marks=manual_marks)
    payload["dag_name"] = dag_name
    for key in (
        "nodes_total",
        "nodes_succeeded",
        "nodes_failed",
        "nodes_running",
        "nodes_skipped",
    ):
        payload[key] = int(node_counts.get(key, 0)) if node_counts else 0
    return payload


def dag_payload(
    dag: Dag,
    latest_run: Run | None = None,
    *,
    published: bool = False,
    version: int | None = None,
) -> dict:
    latest = None
    if latest_run is not None:
        if version is None:
            raise ValueError("latest run requires its dag version number")
        latest = run_summary_payload(latest_run, version=version)
    return {
        "id": dag.id,
        "name": dag.name,
        "description": dag.description,
        "concurrency": dag.concurrency,
        "pass_output_to_downstream": dag.pass_output_to_downstream,
        "is_enabled": bool(dag.is_enabled),
        "published": published,
        "schedule_enabled": bool(dag.schedule_enabled) and published,
        "created_at": _iso(dag.created_at),
        "updated_at": _iso(dag.updated_at),
        "latest_run": latest,
    }


def version_payload(row: DagVersion, *, is_active: bool = False) -> dict:
    return {
        "id": row.id,
        "dag_id": row.dag_id,
        "version": row.version,
        "published": bool(row.published),
        "archived": bool(row.archived),
        "is_active": bool(is_active),
        "definition": sanitize_definition_html(row.definition),
        "created_at": _iso(row.created_at),
    }


def lease_payload(result: ClaimResult) -> dict:
    timing = {"ttl_seconds": LEASE_TTL_SECONDS, "heartbeat_seconds": HEARTBEAT_SECONDS}
    match result:
        case Holding(holder=holder, expires_at=expires_at, fresh=fresh):
            return {
                "state": "holding",
                "holder": holder,
                "fresh": fresh,
                "expires_at": _iso(expires_at),
                **timing,
            }
        case Watching(holder=holder, expires_at=expires_at):
            return {
                "state": "watching",
                "holder": holder,
                "expires_at": _iso(expires_at),
                **timing,
            }
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


def connection_ref_payload(
    row: Host | DataSource | HttpConnection | SmtpConnection,
) -> dict:
    """Minimal read-only reference for editors who cannot manage connections."""
    return {"id": row.id, "name": row.name}


def _team_scope_payload(row: Host | DataSource | HttpConnection | SmtpConnection) -> dict:
    """Optional team scope for full connection payloads. ``None`` means Global."""
    team = row.team if row.team_id is not None else None
    return {
        "team_id": row.team_id,
        "team_name": team.name if team is not None else None,
    }


def host_payload(row: Host) -> dict:
    """Public fields only. Ciphertext and plaintext secrets stay out."""
    return {
        "id": row.id,
        "name": row.name,
        "hostname": row.hostname,
        "port": row.port,
        "username": row.username,
        "has_password": bool(row.password_ciphertext),
        "has_private_key": bool(row.private_key_ciphertext),
        "extra": _extra_payload(row.extra),
        **_seat_payload(row.max_concurrency),
        **_team_scope_payload(row),
    }


def http_connection_payload(row: HttpConnection) -> dict:
    return {
        "id": row.id,
        "name": row.name,
        "base_url": row.base_url,
        "username": row.username,
        "has_password": bool(row.password_ciphertext),
        **_seat_payload(row.max_concurrency),
        **_team_scope_payload(row),
    }


def smtp_connection_payload(row: SmtpConnection) -> dict:
    return {
        "id": row.id,
        "name": row.name,
        "host": row.host,
        "port": row.port,
        "security": row.security,
        "username": row.username,
        "has_password": bool(row.password_ciphertext),
        "from_address": row.from_address,
        **_seat_payload(row.max_concurrency),
        **_team_scope_payload(row),
    }


def data_source_payload(row: DataSource) -> dict:
    """Public fields only. Ciphertext and plaintext passwords stay out."""
    return {
        "id": row.id,
        "name": row.name,
        "jdbc_url": row.jdbc_url,
        "driver": row.driver,
        "username": row.username,
        "has_password": bool(row.password_ciphertext),
        "extra": _extra_payload(row.extra),
        **_seat_payload(row.max_concurrency),
        **_team_scope_payload(row),
    }


def _seat_payload(max_concurrency: int | None) -> dict:
    return {
        "max_concurrency": max_concurrency,
        "max_concurrency_default": get_settings().connection_max_concurrency_default,
    }


def _extra_payload(value: object) -> dict:
    """Public extra object. NULL and non-objects are an empty object."""
    if isinstance(value, dict):
        return dict(value)
    return {}


def _operators(definition: object) -> dict[str, str]:
    if not isinstance(definition, dict):
        return {}
    raw = definition.get("nodes", [])
    if not isinstance(raw, list):
        return {}
    found: dict[str, str] = {}
    for node in raw:
        if not isinstance(node, dict):
            continue
        node_id = node.get("id")
        operator = node.get("operator")
        if isinstance(node_id, str) and isinstance(operator, str):
            found[node_id] = operator
    return found


_AUDIT_NODE_DETAIL_KEYS: frozenset[str] = frozenset(
    {
        "node_id",
        "node_ids",
        "try_node_id",
        "marked_node_ids",
        "selected_node_ids",
        "dispatched_node_ids",
        "failed_node_ids",
        "selected_nodes",
        "marked_nodes",
        "failed_nodes",
        "node_name",
        "node_names",
        "node_label",
        "node_labels",
    }
)


def strip_audit_node_identifiers(value: object) -> object:
    """Return a deep copy with every node-identifying detail key removed."""
    if isinstance(value, dict):
        return {
            key: strip_audit_node_identifiers(item)
            for key, item in value.items()
            if str(key) not in _AUDIT_NODE_DETAIL_KEYS
        }
    if isinstance(value, list):
        return [strip_audit_node_identifiers(item) for item in value]
    return value


def audit_payload(row: Audit) -> dict:
    return {
        "id": row.id,
        "actor": row.actor,
        "action": row.action,
        "resource_type": row.resource_type,
        "resource_id": row.resource_id,
        "detail": row.detail,
        "created_at": _iso(row.created_at),
    }
