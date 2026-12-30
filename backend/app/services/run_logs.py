"""Aggregated node logs for one run.

The workspace console reads every node in one request instead of opening the
attempt-log endpoint once per node. Segments follow the immutable version
snapshot the run was queued against, so a later publish never changes labels
or the order. The newest writable attempt per node wins, which collapses a
retry and a Clear generation to what the console should show. When Clear leaves
a node untouched it has only read-only attempts, so the newest read-only
attempt is used instead: its segment stays visible with its last log rather
than dropping back to "pending".

One node's log is capped at ``NODE_LOG_MAX_BYTES`` and the response as a whole
at ``TOTAL_LOG_MAX_BYTES``. A capped or omitted segment says so, and the
reader can still download the full file from the attempt-log endpoint.
"""

from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.attempt import Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run
from app.services.graph import node_map, topological_order
from app.services.logs import (
    attempt_log_file,
    log_error_summary,
    log_time_bounds,
    log_timestamp,
    read_log_tail,
    sanitize_log_text_no_dag,
)
from app.services.serialization import safe_error_summary

# Per-node payload cap. A worker can write far more; the console only needs
# the tail, and an explicit truncation marker keeps that honest.
NODE_LOG_MAX_BYTES = 256 * 1024
# Whole-response cap so one wide run cannot return tens of megabytes.
TOTAL_LOG_MAX_BYTES = 8 * 1024 * 1024


def run_logs_payload(
    session: Session,
    run: Run,
    *,
    include_technical_logs: bool = True,
    view: str = "all",
    redact_node_identity: bool = False,
) -> dict:
    """One run's node segments with metadata and capped log text.

    When ``redact_node_identity`` is true the segment text is sanitized so
    technical lines never expose node ids, node labels, operator names,
    commands, or filesystem paths. ``[USER]`` output lines are preserved.
    """
    effective_view = view if include_technical_logs and view in {"all", "output"} else (
        "all" if include_technical_logs else "output"
    )
    user_only = effective_view == "output"
    dag = session.get(Dag, run.dag_id)
    version = session.get(DagVersion, run.dag_version_id)
    definition = version.definition if version is not None else None
    nodes = node_map(definition)
    order = topological_order(definition)

    latest = _latest_attempts(session, run.id)
    ordered_ids = list(order)
    ordered_ids.extend(node_id for node_id in latest if node_id not in nodes)

    node_ids: set[str] = set(nodes) | set(latest)
    operators = {
        str(value)
        for node in nodes.values()
        if isinstance((value := node.get("operator")), str) and value.strip()
    }
    labels = {
        str(value)
        for node in nodes.values()
        for value in (node.get("display_name"), node.get("label"))
        if isinstance(value, str) and value.strip()
    }

    position = {node_id: index for index, node_id in enumerate(order)}
    remaining = TOTAL_LOG_MAX_BYTES
    payload_nodes: list[dict] = []
    for node_id in ordered_ids:
        node = nodes.get(node_id, {})
        attempt = latest.get(node_id)
        payload_nodes.append(
            _segment(
                run,
                node_id,
                node,
                attempt,
                remaining,
                include_technical_logs=include_technical_logs,
                user_only=user_only,
                redact_node_identity=redact_node_identity,
                node_ids=node_ids,
                operators=operators,
                labels=labels,
            )
        )
        if attempt is not None:
            if payload_nodes[-1]["log_omitted"]:
                # No later segment can fit once this one has no budget left.
                remaining = 0
            else:
                remaining = max(0, remaining - payload_nodes[-1]["log_bytes"])

    payload_nodes.sort(key=lambda row: _sort_key(row, position))
    return {
        "run_id": run.id,
        "dag_id": run.dag_id,
        "dag_name": dag.name if dag is not None else "",
        "status": run.status.value,
        "version": version.version if version is not None else None,
        "created_at": _iso(run.created_at),
        "started_at": _iso(run.started_at),
        "finished_at": _iso(run.finished_at),
        "updated_at": _iso(datetime.now(timezone.utc)),
        "can_view_technical_logs": bool(include_technical_logs),
        "view": effective_view,
        "nodes": payload_nodes,
    }


def _latest_attempts(session: Session, run_id: int) -> dict[str, Attempt]:
    rows = session.scalars(
        select(Attempt).where(
            Attempt.run_id == run_id,
            Attempt.node_id.is_not(None),
        )
    ).all()
    latest: dict[str, Attempt] = {}
    for row in rows:
        node_id = row.node_id
        if node_id is None:
            continue
        current = latest.get(node_id)
        if current is None or _preferred_attempt(row, current):
            latest[node_id] = row
    return latest


def _preferred_attempt(candidate: Attempt, current: Attempt) -> bool:
    """Writable beats read-only; inside a class the newest generation wins."""
    if candidate.read_only != current.read_only:
        return not candidate.read_only
    return (candidate.attempt_number, candidate.retry_index, candidate.id) > (
        current.attempt_number,
        current.retry_index,
        current.id,
    )


def _segment(
    run: Run,
    node_id: str,
    node: dict,
    attempt: Attempt | None,
    remaining: int,
    *,
    include_technical_logs: bool = True,
    user_only: bool = False,
    redact_node_identity: bool = False,
    node_ids: set[str] | None = None,
    operators: set[str] | None = None,
    labels: set[str] | None = None,
) -> dict:
    label = node.get("display_name") or node.get("label") or node_id
    operator = node.get("operator")
    base = {
        "node_id": node_id,
        "label": label if isinstance(label, str) else node_id,
        "operator_type": operator if isinstance(operator, str) else None,
        "attempt_id": None,
        "attempt_number": None,
        "retry_index": None,
        "status": "pending",
        "started_at": None,
        "finished_at": None,
        "duration_ms": None,
        "error": None,
        "log": "",
        "log_truncated": False,
        "log_omitted": False,
        "log_bytes": 0,
        "failure_cause": None,
    }
    if attempt is None:
        return base

    path = attempt_log_file(run.dag_id, run.id, attempt.id)
    status = attempt.status.value
    started_at = log_timestamp(attempt.started_at) if attempt.started_at else None
    finished_at = log_timestamp(attempt.finished_at) if attempt.finished_at else None
    failure = (
        attempt.error_summary
        if attempt.status.value in {"failed", "cancelled"}
        else None
    )
    # Persisted timing wins. The log is opened only for a legacy row or a
    # failure whose summary has not been stored yet.
    if started_at is None or finished_at is None or (
        include_technical_logs and status == "failed" and failure is None
    ):
        log_started, log_finished = log_time_bounds(path)
        started_at = started_at or log_started
        finished_at = finished_at or log_finished
    if include_technical_logs and failure is None and status == "failed":
        failure = log_error_summary(path)
    limit = min(NODE_LOG_MAX_BYTES, remaining)
    omitted = limit <= 0
    if omitted:
        content, truncated = "", False
    else:
        content, truncated, _size = read_log_tail(
            run.dag_id, run.id, attempt.id, limit, user_only=user_only
        )
        # The tail reader drops a leading partial line. When that leaves no
        # complete line and the total budget, not the per-node cap, is the
        # reason, the segment is omitted and the reader must be told so.
        if truncated and content == "" and remaining < NODE_LOG_MAX_BYTES:
            omitted = True
            truncated = False
    error_value = (
        (failure or attempt.failure_cause)
        if include_technical_logs
        else safe_error_summary(status)
    )
    failure_cause = attempt.failure_cause if include_technical_logs else None
    if redact_node_identity:
        content = sanitize_log_text_no_dag(
            content,
            node_ids=node_ids or (),
            operators=operators or (),
            labels=labels or (),
        )
        if isinstance(error_value, str) and error_value:
            error_value = (
                sanitize_log_text_no_dag(
                    error_value,
                    node_ids=node_ids or (),
                    operators=operators or (),
                    labels=labels or (),
                ).strip()
                or safe_error_summary(status)
            )
        if isinstance(failure_cause, str) and failure_cause:
            failure_cause = (
                sanitize_log_text_no_dag(
                    failure_cause,
                    node_ids=node_ids or (),
                    operators=operators or (),
                    labels=labels or (),
                ).strip()
                or None
            )
    base.update(
        {
            "attempt_id": attempt.id,
            "attempt_number": attempt.attempt_number,
            "retry_index": attempt.retry_index,
            "status": attempt.status.value,
            "started_at": started_at,
            "finished_at": finished_at,
            "duration_ms": _duration_ms(started_at, finished_at),
            "error": error_value,
            "log": content,
            "log_truncated": truncated,
            "log_omitted": omitted,
            "log_bytes": len(content.encode("utf-8")),
            "failure_cause": failure_cause,
        }
    )
    return base


def _sort_key(row: dict, position: dict[str, int]) -> tuple:
    """Execution order: start time when known, then the snapshot order.

    A pending or queued node has no start time and sorts after every node that
    started. Parallel branches keep the snapshot order inside their level.
    """
    started = _parse_stamp(row.get("started_at"))
    index = position.get(str(row["node_id"]), len(position))
    return (started is None, started or datetime.max.replace(tzinfo=timezone.utc), index)


def _duration_ms(started_at: str | None, finished_at: str | None) -> int | None:
    start = _parse_stamp(started_at)
    end = _parse_stamp(finished_at)
    if start is None or end is None:
        return None
    seconds = (end - start).total_seconds()
    return max(0, int(round(seconds * 1000)))


def _parse_stamp(value: str | None) -> datetime | None:
    if not isinstance(value, str) or value == "":
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()
