"""Cross-run Node Runs explorer.

One row per ``(run_id, node_id)``. A writable attempt always wins over a
read-only one, and within a class the newest ``(attempt_number, retry_index,
id)`` wins, so a retried node or a Clear generation does not duplicate a row.
A node that Clear left untouched has no writable attempt left; it falls back to
its newest read-only attempt so it stays visible in the table instead of
shrinking the run to the node that was just cleared. Run metadata is joined in,
and the node label and operator come from the immutable version snapshot the
run was queued against.

The list is server-filtered and paged. ``started_at`` / ``finished_at`` come
from the attempt log when it exists; a row without a log falls back to the
attempt's ``created_at``. The time-range filters use ``created_at`` because it
is the only start marker stored in the database.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone

from sqlalchemy import text
from sqlalchemy.orm import Session

from app.api.pagination import PageParams
from app.models.run import ListKind
from app.services.logs import attempt_log_file, log_row_details, log_timestamp
from app.services.rbac import Actor, sees_all_runs

MAX_PAGE_LIMIT = 200

_KIND_WHERE: dict[str, str] = {
    "formal": "r.debug = false AND r.dry_run = false",
    "debug": "r.debug = true AND r.dry_run = false",
    "dry": "r.dry_run = true",
}

_STATUSES = (
    "queued",
    "running",
    "rescheduled",
    "success",
    "failed",
    "cancelled",
    "skipped",
)
_NODE_STATUSES = frozenset(
    {"queued", "running", "rescheduled", "success", "failed", "cancelled"}
)
_TRIGGERS = ("scheduled", "manual")

_CTE = """
WITH ranked_attempt AS (
  SELECT a.id, a.run_id, a.node_id, a.attempt_number, a.retry_index,
         a.status, a.created_at, a.reschedule_at, a.sensor_state,
         row_number() OVER (
           PARTITION BY a.run_id, a.node_id
           ORDER BY a.read_only ASC, a.attempt_number DESC,
                    a.retry_index DESC, a.id DESC
         ) AS rn
  FROM attempts a
  WHERE a.node_id IS NOT NULL
),
current_attempt AS (
  SELECT id, run_id, node_id, attempt_number, retry_index, status, created_at,
         reschedule_at, sensor_state
  FROM ranked_attempt
  WHERE rn = 1
)
"""

_META_JOIN = """
JOIN dag_versions v ON v.id = r.dag_version_id
LEFT JOIN LATERAL (
  SELECT n ->> 'display_name' AS label, n ->> 'operator' AS operator
  FROM jsonb_array_elements(v.definition::jsonb -> 'nodes') AS n
  WHERE n ->> 'id' = a.node_id
  LIMIT 1
) node_meta ON true
"""

_LIST_SELECT = """
SELECT a.id AS attempt_id,
       a.run_id,
       r.dag_id,
       d.name AS dag_name,
       v.version,
       r.status AS run_status,
       r.debug,
       r.dry_run,
       r.scheduled,
       r.triggered_by,
       a.node_id,
       COALESCE(node_meta.label, a.node_id) AS node_label,
       node_meta.operator,
       a.attempt_number,
       a.retry_index,
       a.status,
       a.created_at,
       a.reschedule_at,
       a.sensor_state,
       t.started_at,
       t.finished_at,
       t.error_summary
FROM current_attempt a
JOIN runs r ON r.id = a.run_id
JOIN dags d ON d.id = r.dag_id
JOIN dag_versions v ON v.id = r.dag_version_id
JOIN attempts t ON t.id = a.id
LEFT JOIN LATERAL (
  SELECT n ->> 'display_name' AS label, n ->> 'operator' AS operator
  FROM jsonb_array_elements(v.definition::jsonb -> 'nodes') AS n
  WHERE n ->> 'id' = a.node_id
  LIMIT 1
) node_meta ON true
"""

_BASE = _CTE + _LIST_SELECT


@dataclass(frozen=True)
class NodeRunFilters:
    kind: ListKind = "formal"
    dag_id: int | None = None
    node: str | None = None
    operator: str | None = None
    status: str | None = None
    trigger: str | None = None
    started_from: datetime | None = None
    started_to: datetime | None = None


def node_run_filters(
    *,
    kind: ListKind,
    dag_id: int | None = None,
    node: str | None = None,
    operator: str | None = None,
    status: str | None = None,
    trigger: str | None = None,
    started_from: datetime | None = None,
    started_to: datetime | None = None,
) -> NodeRunFilters:
    """Validate and normalize the structured filters used by both routes."""
    if kind not in _KIND_WHERE:
        raise ValueError("kind")
    if status is not None and status not in _STATUSES:
        raise ValueError("status")
    if trigger is not None and trigger not in _TRIGGERS:
        raise ValueError("trigger")
    return NodeRunFilters(
        kind=kind,
        dag_id=dag_id,
        node=_blank_to_none(node),
        operator=_blank_to_none(operator),
        status=status,
        trigger=trigger,
        started_from=naive_utc(started_from),
        started_to=naive_utc(started_to),
    )


def list_node_runs(
    session: Session,
    filters: NodeRunFilters,
    actor: Actor,
    page: PageParams,
    *,
    visible_dags: set[int] | None = None,
) -> dict:
    """One page of latest attempt rows, newest first."""
    where, params = _where(filters, actor, visible_dags)
    rows = session.execute(
        text(
            _BASE
            + f"WHERE {where}\n"
            + "ORDER BY a.created_at DESC, a.id DESC\n"
            + "LIMIT :limit OFFSET :offset"
        ),
        {**params, "limit": page.limit, "offset": page.offset},
    ).mappings()
    items = [_payload(row) for row in rows]
    total = _count(session, filters, where, params)
    return {"items": items, "total": total}


def matching_node_targets(
    session: Session,
    filters: NodeRunFilters,
    actor: Actor,
    *,
    limit: int,
    visible_dags: set[int] | None = None,
) -> tuple[list[dict], int]:
    """Select-all support: matching targets plus whether the cap truncated."""
    where, params = _where(filters, actor, visible_dags)
    rows = list(
        session.execute(
            text(
                _BASE
                + f"WHERE {where}\n"
                + "ORDER BY a.created_at DESC, a.id DESC\n"
                + "LIMIT :limit"
            ),
            {**params, "limit": limit + 1},
        ).mappings()
    )
    capped = len(rows) > limit
    return (
        [{"run_id": int(row["run_id"]), "node_id": row["node_id"]} for row in rows[:limit]],
        capped,
    )


def _count(
    session: Session, filters: NodeRunFilters, where: str, params: dict
) -> int:
    """Count matching rows without the payload-only joins.

    The list select needs the task name, the version number, and the node
    label from the JSON snapshot. The count needs none of that unless the
    filters themselves look at the node label or operator, so the common
    count is a join to ``runs`` only.
    """
    meta = _META_JOIN if (filters.node or filters.operator) else ""
    statement = (
        f"{_CTE}\n"
        "SELECT count(*) AS total\n"
        "FROM current_attempt a\n"
        "JOIN runs r ON r.id = a.run_id\n"
        f"{meta}"
        f"WHERE {where}"
    )
    return int(session.execute(text(statement), params).scalar_one())


def _where(
    filters: NodeRunFilters, actor: Actor, visible_dags: set[int] | None = None
) -> tuple[str, dict]:
    clauses = [_KIND_WHERE[filters.kind]]
    params: dict[str, object] = {}
    if visible_dags is not None:
        if not visible_dags:
            clauses.append("1 = 0")
        else:
            clauses.append("r.dag_id = ANY(:visible_dags)")
            params["visible_dags"] = sorted(visible_dags)
    elif not sees_all_runs(actor.role):
        if filters.kind == "formal":
            clauses.append("(r.triggered_by = :username OR r.scheduled = true)")
        else:
            clauses.append("r.triggered_by = :username")
        params["username"] = actor.username
    if filters.dag_id is not None:
        clauses.append("r.dag_id = :dag_id")
        params["dag_id"] = int(filters.dag_id)
    if filters.node:
        clauses.append(
            "(a.node_id ILIKE :node_like ESCAPE '\\' "
            "OR node_meta.label ILIKE :node_like ESCAPE '\\')"
        )
        params["node_like"] = f"%{_escape_like(filters.node)}%"
    if filters.operator:
        clauses.append("node_meta.operator = :operator")
        params["operator"] = filters.operator
    if filters.status:
        if filters.status not in _NODE_STATUSES:
            clauses.append("1 = 0")
        else:
            clauses.append("a.status = :status")
            params["status"] = filters.status
    if filters.trigger == "scheduled":
        clauses.append("r.scheduled = true")
    elif filters.trigger == "manual":
        clauses.append("r.scheduled = false")
    if filters.started_from is not None:
        clauses.append("a.created_at >= :started_from")
        params["started_from"] = filters.started_from
    if filters.started_to is not None:
        clauses.append("a.created_at <= :started_to")
        params["started_to"] = filters.started_to
    return " AND ".join(f"({clause})" for clause in clauses), params


def _payload(row) -> dict:
    path = attempt_log_file(
        int(row["dag_id"]), int(row["run_id"]), int(row["attempt_id"])
    )
    status = str(row["status"])
    terminal = status in {"success", "failed", "cancelled"}
    started_at = log_timestamp(row["started_at"]) if row["started_at"] else None
    finished_at = log_timestamp(row["finished_at"]) if row["finished_at"] else None
    error_summary = row["error_summary"]
    # The database row is authoritative; the log is only a fallback for rows
    # written before the summary columns existed and for a value not yet set.
    needs_log = (
        started_at is None
        or (terminal and finished_at is None)
        or (status in {"failed", "cancelled"} and error_summary is None)
    )
    if needs_log:
        log_started, log_finished, log_error = log_row_details(path)
        started_at = started_at or log_started
        finished_at = finished_at or log_finished
        if error_summary is None:
            error_summary = log_error
    if started_at is None and status != "queued":
        started_at = _iso(row["created_at"])
    if status not in {"success", "failed", "cancelled"}:
        finished_at = None
    if status not in {"failed", "cancelled"}:
        error_summary = None
    return {
        "run_id": int(row["run_id"]),
        "dag_id": int(row["dag_id"]),
        "dag_name": row["dag_name"],
        "run_status": row["run_status"],
        "run_kind": _run_kind(row),
        "version": int(row["version"]),
        "scheduled": bool(row["scheduled"]),
        "triggered_by": row["triggered_by"],
        "node_id": row["node_id"],
        "node_label": row["node_label"],
        "operator": row["operator"],
        "attempt_id": int(row["attempt_id"]),
        "attempt_no": int(row["attempt_number"] or 0),
        "retry_index": int(row["retry_index"] or 0),
        "status": status,
        "reschedule_at": _iso(row["reschedule_at"]) if status == "rescheduled" else None,
        "reschedule_summary": _reschedule_summary(row["sensor_state"]),
        "started_at": started_at,
        "finished_at": finished_at,
        "duration_ms": _duration_ms(started_at, finished_at),
        "error_summary": error_summary,
    }


def _reschedule_summary(state: object) -> str | None:
    if not isinstance(state, dict):
        return None
    summary = state.get("__summary__")
    return summary if isinstance(summary, str) and summary else None


def _run_kind(row) -> str:
    if row["dry_run"]:
        return "dry"
    if not row["debug"]:
        return "formal"
    return "debug"


def _duration_ms(started_at: str | None, finished_at: str | None) -> int | None:
    started = _parse(started_at)
    if started is None:
        return None
    finished = _parse(finished_at) or datetime.now(timezone.utc)
    return max(0, int((finished - started).total_seconds() * 1000))


def _parse(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc).isoformat().replace("+00:00", "Z")
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def naive_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def _blank_to_none(value: str | None) -> str | None:
    if value is None:
        return None
    stripped = value.strip()
    return stripped or None


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
