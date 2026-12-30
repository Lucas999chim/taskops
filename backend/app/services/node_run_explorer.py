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

Query shape: every run-level predicate (kind, visibility, task, trigger) runs
inside ``candidate_run`` before the window function. Node/operator predicates
are also safe to apply before ``row_number()`` because they are constant for a
given ``(run, node)`` partition. ``status`` and the created-at window instead
apply to the selected latest attempt (``rn = 1``): filtering them earlier could
resurrect a superseded attempt after a retry or a Clear generation. A list
request without a node/operator filter never touches ``dag_versions`` before
pagination: it fetches at most one page of rows, then resolves the node label
and operator for only the versions on that page.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone

from sqlalchemy import select, text
from sqlalchemy.orm import Session

from app.api.pagination import PageParams
from app.models.dag_version import DagVersion
from app.models.run import ListKind
from app.services.access import can_view_technical_logs_many
from app.services.logs import (
    attempt_log_file,
    log_row_details,
    log_time_bounds,
    log_timestamp,
)
from app.services.rbac import Actor, sees_all_runs
from app.services.reschedule import wake_hidden
from app.services.serialization import safe_error_summary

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
    {"queued", "running", "rescheduled", "success", "failed", "cancelled", "skipped"}
)
_TRIGGERS = ("scheduled", "manual")

_ATTEMPT_COLUMNS = """
         a.id, a.run_id, a.node_id, a.attempt_number, a.retry_index,
         a.status, a.created_at, a.reschedule_at, a.sensor_state,
         a.marked_success_by, a.marked_success_at,
         cr.dag_id AS run_dag_id, cr.dag_version_id, cr.status AS run_status,
         cr.debug, cr.dry_run, cr.scheduled, cr.triggered_by,"""

_NODE_META_JOIN = """
  JOIN dag_versions mv ON mv.id = cr.dag_version_id
  LEFT JOIN LATERAL (
    SELECT n ->> 'display_name' AS label, n ->> 'operator' AS operator
    FROM jsonb_array_elements(mv.definition::jsonb -> 'nodes') AS n
    WHERE n ->> 'id' = a.node_id
    LIMIT 1
  ) node_meta ON true"""

_LIST_SELECT = """
SELECT a.id AS attempt_id,
       a.run_id,
       a.run_dag_id AS dag_id,
       a.dag_version_id,
       d.name AS dag_name,
       v.version,
       a.run_status,
       a.debug,
       a.dry_run,
       a.scheduled,
       a.triggered_by,
       a.node_id,
       COALESCE(a.node_label, a.node_id) AS node_label,
       a.operator,
       a.attempt_number,
       a.retry_index,
       a.status,
       a.created_at,
       a.reschedule_at,
       a.sensor_state,
       a.marked_success_by,
       a.marked_success_at,
       t.started_at,
       t.finished_at,
       t.error_summary
FROM current_attempt a
JOIN dags d ON d.id = a.run_dag_id
JOIN dag_versions v ON v.id = a.dag_version_id
JOIN attempts t ON t.id = a.id
"""

_ORDER_AND_PAGE = """
ORDER BY a.created_at DESC, a.id DESC
LIMIT :limit OFFSET :offset
"""


@dataclass(frozen=True)
class NodeRunFilters:
    kind: ListKind = "formal"
    dag_id: int | None = None
    dag_ids: tuple[int, ...] = ()
    node: str | None = None
    operator: str | None = None
    operators: tuple[str, ...] = ()
    status: str | None = None
    statuses: tuple[str, ...] = ()
    trigger: str | None = None
    triggers: tuple[str, ...] = ()
    started_from: datetime | None = None
    started_to: datetime | None = None


def _dedupe(values: tuple[str, ...] | list[str] | None) -> tuple[str, ...]:
    result: list[str] = []
    seen: set[str] = set()
    for raw in values or ():
        value = str(raw).strip()
        if value and value not in seen:
            seen.add(value)
            result.append(value)
    return tuple(result)


def node_run_filters(
    *,
    kind: ListKind,
    dag_id: int | None = None,
    dag_ids: list[int] | tuple[int, ...] | None = None,
    node: str | None = None,
    operator: str | None = None,
    operators: list[str] | tuple[str, ...] | None = None,
    status: str | None = None,
    statuses: list[str] | tuple[str, ...] | None = None,
    trigger: str | None = None,
    triggers: list[str] | tuple[str, ...] | None = None,
    started_from: datetime | None = None,
    started_to: datetime | None = None,
) -> NodeRunFilters:
    """Validate and normalize the structured filters used by both routes.

    Single values stay in the original fields so existing callers keep their
    exact SQL shape; two or more values move into the plural fields and use a
    PostgreSQL ``ANY(...)`` predicate (OR inside one field, AND across fields).
    """
    if kind not in _KIND_WHERE:
        raise ValueError("kind")
    status_values = _dedupe(
        ([status] if status is not None else []) + list(statuses or ())
    )
    for value in status_values:
        if value not in _STATUSES:
            raise ValueError("status")
    trigger_values = _dedupe(
        ([trigger] if trigger is not None else []) + list(triggers or ())
    )
    for value in trigger_values:
        if value not in _TRIGGERS:
            raise ValueError("trigger")
    operator_values = _dedupe(
        ([operator] if operator is not None else []) + list(operators or ())
    )
    dag_values: list[int] = []
    if dag_id is not None:
        dag_values.append(int(dag_id))
    for value in dag_ids or ():
        number = int(value)
        if number not in dag_values:
            dag_values.append(number)

    single_status = status_values[0] if len(status_values) == 1 else None
    single_trigger = trigger_values[0] if len(trigger_values) == 1 else None
    single_operator = operator_values[0] if len(operator_values) == 1 else None
    single_dag = dag_values[0] if len(dag_values) == 1 else None
    return NodeRunFilters(
        kind=kind,
        dag_id=single_dag,
        dag_ids=tuple(dag_values) if len(dag_values) > 1 else (),
        node=_blank_to_none(node),
        operator=single_operator,
        operators=operator_values if len(operator_values) > 1 else (),
        status=single_status,
        statuses=status_values if len(status_values) > 1 else (),
        trigger=single_trigger,
        triggers=trigger_values if len(trigger_values) > 1 else (),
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
    statement, params, with_meta = _list_sql(
        filters,
        actor,
        visible_dags,
        limit=page.limit,
        offset=page.offset,
    )
    rows = [
        dict(row)
        for row in session.execute(text(statement), params).mappings()
    ]
    if not with_meta:
        _attach_page_node_meta(session, rows)
    tech_access = can_view_technical_logs_many(
        session, actor, [int(row["dag_id"]) for row in rows]
    )
    items = [
        _payload(row, include_technical_details=tech_access.get(int(row["dag_id"]), False))
        for row in rows
    ]
    total = _count(session, filters, actor, visible_dags)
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
    statement, params, _ = _list_sql(
        filters,
        actor,
        visible_dags,
        limit=limit + 1,
        offset=0,
    )
    rows = list(session.execute(text(statement), params).mappings())
    capped = len(rows) > limit
    return (
        [{"run_id": int(row["run_id"]), "node_id": row["node_id"]} for row in rows[:limit]],
        capped,
    )


def _needs_meta(filters: NodeRunFilters) -> bool:
    return bool(filters.node or filters.operator or filters.operators)


def _list_sql(
    filters: NodeRunFilters,
    actor: Actor,
    visible_dags: set[int] | None,
    *,
    limit: int,
    offset: int,
) -> tuple[str, dict, bool]:
    """List statement plus its bind params and whether JSON was pre-filtered."""
    run_where, attempt_where, post_where, params = _where_parts(
        filters, actor, visible_dags
    )
    with_meta = _needs_meta(filters)
    statement = (
        _cte(run_where, attempt_where, with_meta=with_meta) + _LIST_SELECT
    )
    if post_where:
        statement += f"WHERE {post_where}\n"
    statement += _ORDER_AND_PAGE
    return statement, {**params, "limit": limit, "offset": offset}, with_meta


def _count_sql(
    filters: NodeRunFilters,
    actor: Actor,
    visible_dags: set[int] | None,
) -> tuple[str, dict]:
    """Count statement; it never selects a payload column."""
    run_where, attempt_where, post_where, params = _where_parts(
        filters, actor, visible_dags
    )
    statement = (
        _cte(
            run_where,
            attempt_where,
            with_meta=_needs_meta(filters),
        )
        + "\nSELECT count(*) AS total\nFROM current_attempt a"
    )
    if post_where:
        statement += f"\nWHERE {post_where}"
    return statement, params


def _cte(run_where: str, attempt_where: str, *, with_meta: bool) -> str:
    """Rank only the attempts of runs that already passed every run filter.

    ``with_meta`` is true only when the node label or operator supports a
    filter, so the JSON expansion stays out of the common list and count.
    """
    if with_meta:
        meta_columns = "\n         node_meta.label AS node_label, node_meta.operator,"
        meta_join = _NODE_META_JOIN
    else:
        meta_columns = "\n         NULL::text AS node_label, NULL::text AS operator,"
        meta_join = ""
    attempt_filter = f"\n    AND {attempt_where}" if attempt_where else ""
    return f"""
WITH candidate_run AS (
  SELECT r.id, r.dag_id, r.dag_version_id, r.status, r.debug, r.dry_run,
         r.scheduled, r.triggered_by
  FROM runs r
  WHERE {run_where}
),
ranked_attempt AS (
  SELECT{_ATTEMPT_COLUMNS}{meta_columns}
         row_number() OVER (
           PARTITION BY a.run_id, a.node_id
           ORDER BY a.read_only ASC, a.attempt_number DESC,
                    a.retry_index DESC, a.id DESC
         ) AS rn
  FROM attempts a
  JOIN candidate_run cr ON cr.id = a.run_id{meta_join}
  WHERE a.node_id IS NOT NULL{attempt_filter}
),
current_attempt AS (
  SELECT id, run_id, node_id, attempt_number, retry_index, status, created_at,
         reschedule_at, sensor_state, marked_success_by, marked_success_at,
         node_label, operator,
         run_dag_id, dag_version_id, run_status, debug, dry_run, scheduled,
         triggered_by
  FROM ranked_attempt
  WHERE rn = 1
)
"""


def _count(
    session: Session, filters: NodeRunFilters, actor: Actor, visible_dags: set[int] | None
) -> int:
    """Count matching rows without hydrating a page or its version snapshots."""
    statement, params = _count_sql(filters, actor, visible_dags)
    return int(session.execute(text(statement), params).scalar_one())


def _attach_page_node_meta(session: Session, rows: list[dict]) -> None:
    """Resolve label/operator for the versions used by one page of rows.

    The list path deliberately runs this after ``LIMIT``/``OFFSET``: only the
    distinct versions on the page are read, and at most one page (200 rows)
    can be affected.
    """
    if not rows:
        return
    version_ids = {int(row["dag_version_id"]) for row in rows}
    definitions = {
        int(version_id): definition
        for version_id, definition in session.execute(
            select(DagVersion.id, DagVersion.definition).where(
                DagVersion.id.in_(version_ids)
            )
        ).all()
    }
    cache: dict[tuple[int, str | None], tuple[str | None, str | None]] = {}
    for row in rows:
        key = (int(row["dag_version_id"]), row["node_id"])
        if key not in cache:
            cache[key] = _definition_node_meta(definitions.get(key[0]), key[1])
        label, operator = cache[key]
        row["node_label"] = label or row["node_id"]
        row["operator"] = operator


def _definition_node_meta(
    definition: object, node_id: str | None
) -> tuple[str | None, str | None]:
    """First node in the snapshot with this id, mirroring the LATERAL join."""
    if not isinstance(definition, dict):
        return None, None
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return None, None
    for node in nodes:
        if not isinstance(node, dict) or node.get("id") != node_id:
            continue
        label = node.get("display_name")
        operator = node.get("operator")
        return (
            label if isinstance(label, str) else None,
            operator if isinstance(operator, str) else None,
        )
    return None, None


def _where_parts(
    filters: NodeRunFilters, actor: Actor, visible_dags: set[int] | None = None
) -> tuple[str, str, str, dict]:
    """Split predicates by the stage that preserves the base semantics.

    Returns ``(run_where, pre_rank_where, post_rank_where, params)``. The
    post-rank predicates run against ``current_attempt`` (``rn = 1``), so a
    status or time-window filter can never select a superseded attempt.
    """
    run_clauses = [_KIND_WHERE[filters.kind]]
    pre_rank_clauses: list[str] = []
    post_rank_clauses: list[str] = []
    params: dict[str, object] = {}
    if visible_dags is not None:
        if not visible_dags:
            run_clauses.append("1 = 0")
        else:
            run_clauses.append("r.dag_id = ANY(:visible_dags)")
            params["visible_dags"] = sorted(visible_dags)
    elif not sees_all_runs(actor.role):
        if filters.kind == "formal":
            run_clauses.append("(r.triggered_by = :username OR r.scheduled = true)")
        else:
            run_clauses.append("r.triggered_by = :username")
        params["username"] = actor.username
    if filters.dag_id is not None:
        run_clauses.append("r.dag_id = :dag_id")
        params["dag_id"] = int(filters.dag_id)
    elif filters.dag_ids:
        run_clauses.append("r.dag_id = ANY(:dag_ids)")
        params["dag_ids"] = [int(value) for value in filters.dag_ids]
    if filters.node:
        pre_rank_clauses.append(
            "(a.node_id ILIKE :node_like ESCAPE '\\' "
            "OR node_meta.label ILIKE :node_like ESCAPE '\\')"
        )
        params["node_like"] = f"%{_escape_like(filters.node)}%"
    if filters.operator:
        pre_rank_clauses.append("node_meta.operator = :operator")
        params["operator"] = filters.operator
    elif filters.operators:
        pre_rank_clauses.append("node_meta.operator = ANY(:operators)")
        params["operators"] = list(filters.operators)
    triggers = (
        (filters.trigger,) if filters.trigger else tuple(filters.triggers)
    )
    if triggers == ("scheduled",):
        run_clauses.append("r.scheduled = true")
    elif triggers == ("manual",):
        run_clauses.append("r.scheduled = false")
    statuses = (filters.status,) if filters.status else tuple(filters.statuses)
    if statuses:
        valid_statuses = [value for value in statuses if value in _NODE_STATUSES]
        if not valid_statuses:
            post_rank_clauses.append("1 = 0")
        elif len(valid_statuses) == 1:
            post_rank_clauses.append("a.status = :status")
            params["status"] = valid_statuses[0]
        else:
            post_rank_clauses.append("a.status = ANY(:statuses)")
            params["statuses"] = valid_statuses
    if filters.started_from is not None:
        post_rank_clauses.append("a.created_at >= :started_from")
        params["started_from"] = filters.started_from
    if filters.started_to is not None:
        post_rank_clauses.append("a.created_at <= :started_to")
        params["started_to"] = filters.started_to
    return (
        " AND ".join(f"({clause})" for clause in run_clauses),
        " AND ".join(f"({clause})" for clause in pre_rank_clauses),
        " AND ".join(f"({clause})" for clause in post_rank_clauses),
        params,
    )


def _payload(row, *, include_technical_details: bool = True) -> dict:
    path = attempt_log_file(
        int(row["dag_id"]), int(row["run_id"]), int(row["attempt_id"])
    )
    status = str(row["status"])
    terminal = status in {"success", "failed", "cancelled", "skipped"}
    started_at = log_timestamp(row["started_at"]) if row["started_at"] else None
    finished_at = log_timestamp(row["finished_at"]) if row["finished_at"] else None
    error_summary = row["error_summary"]
    # The database row is authoritative; the log is only a fallback for rows
    # written before the summary columns existed and for a value not yet set.
    needs_log = (
        started_at is None
        or (terminal and finished_at is None)
        or (
            include_technical_details
            and status in {"failed", "cancelled"}
            and error_summary is None
        )
    )
    if needs_log:
        if include_technical_details:
            log_started, log_finished, log_error = log_row_details(path)
            started_at = started_at or log_started
            finished_at = finished_at or log_finished
            if error_summary is None:
                error_summary = log_error
        else:
            log_started, log_finished = log_time_bounds(path)
            started_at = started_at or log_started
            finished_at = finished_at or log_finished
    if started_at is None and status != "queued":
        started_at = _iso(row["created_at"])
    if status not in {"success", "failed", "cancelled", "skipped"}:
        finished_at = None
    if include_technical_details:
        if status not in {"failed", "cancelled"}:
            error_summary = None
    else:
        error_summary = safe_error_summary(status)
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
        "reschedule_at": (
            _iso(row["reschedule_at"])
            if status == "rescheduled" and not wake_hidden(row["sensor_state"])
            else None
        ),
        "reschedule_summary": (
            _reschedule_summary(row["sensor_state"])
            if include_technical_details
            else None
        ),
        "started_at": started_at,
        "finished_at": finished_at,
        "duration_ms": _duration_ms(started_at, finished_at),
        "error_summary": error_summary,
        "marked_success_by": row["marked_success_by"],
        "marked_success_at": _iso(row["marked_success_at"]),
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
