"""Phase 2 node-level concurrency foundation.

This module owns the database-side pieces that later phases build on:

- materializing ``run_node_deps`` from an immutable DAG snapshot (normal
  trigger, branch labels, and Clear-subset reuse);
- the derived "ready node" query for node-mode runs;
- the current-attempt rule (highest ``(attempt_number, retry_index)`` among
  non-read-only rows).

It deliberately does not claim nodes, spawn processes, or touch the worker
loop. With ``NODE_LEVEL_CONCURRENCY=0`` the sequential executor is unchanged.
"""

from __future__ import annotations

from sqlalchemy import bindparam, select, text
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models.attempt import LOG_PATH_TEMPLATE, Attempt, AttemptStatus
from app.models.run import Run, RunStatus
from app.models.run_node_dep import RunNodeDep
from app.services.cascade import TraversalError, plan_clear_nodes
from app.services.graph import (
    BRANCH_OPERATOR,
    SQL_BRANCH_OPERATOR,
    is_control_operator,
    node_map,
)
from app.services.lifecycle import utcnow
from app.services.trigger_rules import trigger_rule_of

_READY_SQL = """
WITH current_attempt AS (
  SELECT a.*
  FROM attempts a
  WHERE a.read_only = false
    {current_filter}
    AND NOT EXISTS (
      SELECT 1
      FROM attempts newer
      WHERE newer.run_id = a.run_id
        AND newer.node_id = a.node_id
        AND newer.read_only = false
        AND (newer.attempt_number > a.attempt_number
          OR (newer.attempt_number = a.attempt_number
              AND newer.retry_index > a.retry_index))
    )
),
candidate AS (
  SELECT a.id,
         a.run_id,
         a.node_id,
         count(d.id) FILTER (WHERE p.id IS NOT NULL) AS parent_count,
         count(d.id) FILTER (WHERE p.id IS NOT NULL AND p.status = 'success')
           AS success_count,
         count(d.id) FILTER (WHERE p.id IS NOT NULL AND p.status = 'failed')
           AS failed_count,
         count(d.id) FILTER (WHERE p.id IS NOT NULL AND p.status = 'cancelled')
           AS cancelled_count,
         count(d.id) FILTER (
           WHERE p.id IS NOT NULL
             AND p.status IN ('queued', 'running', 'pending', 'rescheduled')
         ) AS open_count,
         count(d.id) FILTER (
           WHERE p.id IS NOT NULL
             AND d.parent_is_branch = true
             AND p.selected_edge IS DISTINCT FROM d.edge_label
         ) AS branch_mismatch,
         coalesce(max(d.trigger_rule), 'all_success') AS trigger_rule
  FROM current_attempt a
  JOIN runs r ON r.id = a.run_id
  LEFT JOIN run_node_deps d
    ON d.run_id = a.run_id AND d.node_id = a.node_id
  LEFT JOIN current_attempt p
    ON p.run_id = a.run_id AND p.node_id = d.parent_node_id
  WHERE r.status = 'running'
    {run_filter}
    AND r.node_mode = true
    AND a.status = 'queued'
    AND a.node_id IS NOT NULL
  GROUP BY a.id, a.run_id, a.node_id
)
SELECT id
FROM candidate
WHERE open_count = 0
  AND branch_mismatch = 0
  AND (
    parent_count = 0
    OR (trigger_rule = 'all_done')
    OR (trigger_rule = 'none_failed_min_one_success'
        AND failed_count = 0 AND cancelled_count = 0 AND success_count >= 1)
    OR (trigger_rule = 'all_success' AND success_count = parent_count)
  )
ORDER BY id
"""


def node_mode_enabled() -> bool:
    """Whether new formal/scheduled runs should snapshot ``node_mode=1``."""
    return get_settings().node_level_concurrency_enabled


def _labels_true_false(parent_node: dict) -> bool:
    """True when this parent follows labeled true/false edges.

    The comparison ``branch`` always does. ``sql_branch`` does in its default
    ``boolean`` mode; ``node_id`` mode selects direct downstream ids and is
    pruned through ``selected_nodes`` instead.
    """
    operator = parent_node.get("operator")
    if operator == BRANCH_OPERATOR:
        return True
    if operator != SQL_BRANCH_OPERATOR:
        return False
    config = parent_node.get("config")
    return not (isinstance(config, dict) and config.get("mode") == "node_id")


def materialize_run_node_deps(
    session: Session,
    run_id: int,
    definition: object,
) -> list[RunNodeDep]:
    """Insert one row per direct edge for ``run_id``; idempotent.

    The same function covers a normal trigger, a branch DAG, and a Clear
    subset. Rows already present for the run are left alone because the DAG
    snapshot is immutable. A node with no parents gets no row and is a root.
    """
    nodes, edges = _parse_nodes_and_edges(definition)
    if not nodes:
        return []

    existing = {
        (row.node_id, row.parent_node_id)
        for row in session.query(RunNodeDep)
        .filter(RunNodeDep.run_id == run_id)
        .all()
    }
    created: list[RunNodeDep] = []
    for edge in edges:
        parent = edge["source"]
        child = edge["target"]
        key = (child, parent)
        if key in existing:
            continue
        parent_node = nodes.get(parent, {})
        is_branch = _labels_true_false(parent_node)
        label = edge.get("label")
        dep = RunNodeDep(
            run_id=run_id,
            node_id=child,
            parent_node_id=parent,
            edge_label=label if is_branch and label in ("true", "false") else None,
            parent_is_branch=is_branch,
            trigger_rule=trigger_rule_of(nodes.get(child, {})),
        )
        session.add(dep)
        created.append(dep)
        existing.add(key)
    if created:
        session.flush()
    return created


def materialize_run_nodes(
    session: Session,
    run: Run,
    definition: object,
) -> list[Attempt]:
    """Create the first attempt generation and the run's dependency rows.

    Phase 2 exposes this so the readiness query and property tests have a
    materialization path. It is idempotent: a run that already has writable
    node attempts is left alone, and dependency rows are reused. It does not
    change the run status or claim anything.
    """
    existing = [
        attempt
        for attempt in session.query(Attempt)
        .filter(Attempt.run_id == run.id)
        .all()
        if not attempt.read_only and attempt.node_id
    ]
    if existing:
        materialize_run_node_deps(session, run.id, definition)
        return []

    try:
        order = plan_clear_nodes(definition, cascade=True, node_id=None)
    except TraversalError:
        raise

    created: list[Attempt] = []
    for node_id in order:
        attempt = Attempt(
            run_id=run.id,
            node_id=node_id,
            attempt_number=1,
            retry_index=0,
            status=AttemptStatus.QUEUED,
            read_only=False,
            created_at=utcnow(),
        )
        session.add(attempt)
        session.flush()
        attempt.log_path = LOG_PATH_TEMPLATE.format(
            dag_id=run.dag_id,
            run_id=run.id,
            attempt_id=attempt.id,
        )
        created.append(attempt)
    session.flush()
    materialize_run_node_deps(session, run.id, definition)
    return created


def ready_attempt_ids(
    session: Session,
    *,
    run_id: int | None = None,
    limit: int | None = None,
) -> list[int]:
    """Return ready current attempt ids, oldest first.

    A node is ready when its run is running in node mode, its current attempt
    is queued and writable, its trigger rule accepts the parents' terminal
    statuses (``skipped`` is terminal), and a branch parent's ``selected_edge``
    matches the dependency label. A parent with no current attempt is ignored,
    which is the Clear-subset case.
    """
    # A run-scoped call (the finalizer, the claim lane, and the run-detail
    # payload) filters inside the CTE as well as on the run, so the current
    # attempt set is one run instead of every attempt in the database. That
    # keeps the advisory-lock section in trigger/queue work off a full scan.
    sql = _READY_SQL.format(
        current_filter="AND a.run_id = :run_id" if run_id is not None else "",
        run_filter="AND r.id = :run_id" if run_id is not None else "",
    )
    params: dict[str, object] = {}
    if run_id is not None:
        params["run_id"] = int(run_id)
    if limit is not None:
        sql = sql + "\nLIMIT :limit"
        params["limit"] = int(limit)
    return [int(row[0]) for row in session.execute(text(sql), params).all()]


def count_ready_nodes(session: Session, *, run_id: int) -> int:
    """Count ready current attempts for one run."""
    return len(ready_attempt_ids(session, run_id=run_id))


def current_attempts_for_run(session: Session, run_id: int) -> dict[str, Attempt]:
    """The writable attempt with the highest ``(attempt_number, retry_index)``.

    A retried node therefore exposes only its newest row as current, while the
    failed attempt stays in history for the attempt picker.
    """
    rows = session.scalars(
        select(Attempt).where(
            Attempt.run_id == run_id,
            Attempt.read_only.is_(False),
            Attempt.node_id.is_not(None),
        )
    ).all()
    best: dict[str, Attempt] = {}
    for attempt in rows:
        key = (attempt.attempt_number or 0, attempt.retry_index or 0)
        current = best.get(attempt.node_id or "")
        if current is None or key > (
            current.attempt_number or 0,
            current.retry_index or 0,
        ):
            best[attempt.node_id or ""] = attempt
    return best


def run_node_progress_counts(
    session: Session,
    run_ids: list[int],
) -> dict[int, dict[str, int]]:
    """Node progress for many runs in one query.

    A writable attempt beats a read-only one, and the newest attempt inside a
    class wins, matching the Node Runs explorer. The fallback to read-only keeps
    nodes Clear left untouched in the progress count. Returns an entry only for
    runs that have node attempts.
    """
    if not run_ids:
        return {}
    statement = text(
        """
        WITH current_attempt AS (
          SELECT a.run_id, a.node_id, a.status,
                 row_number() OVER (
                   PARTITION BY a.run_id, a.node_id
                   ORDER BY a.read_only ASC, a.attempt_number DESC,
                            a.retry_index DESC, a.id DESC
                 ) AS rn
          FROM attempts a
          WHERE a.node_id IS NOT NULL
            AND a.run_id IN :run_ids
        )
        SELECT run_id,
               count(*) AS nodes_total,
               count(*) FILTER (WHERE status = 'success') AS nodes_succeeded,
               count(*) FILTER (WHERE status = 'failed') AS nodes_failed,
               count(*) FILTER (WHERE status = 'running') AS nodes_running,
               count(*) FILTER (WHERE status = 'rescheduled') AS nodes_rescheduled,
               count(*) FILTER (WHERE status = 'skipped') AS nodes_skipped
        FROM current_attempt
        WHERE rn = 1
        GROUP BY run_id
        """
    ).bindparams(bindparam("run_ids", expanding=True))
    rows = session.execute(statement, {"run_ids": run_ids}).mappings()
    return {
        int(row["run_id"]): {
            "nodes_total": int(row["nodes_total"]),
            "nodes_succeeded": int(row["nodes_succeeded"]),
            "nodes_failed": int(row["nodes_failed"]),
            "nodes_running": int(row["nodes_running"]),
            "nodes_rescheduled": int(row["nodes_rescheduled"]),
            "nodes_skipped": int(row["nodes_skipped"]),
        }
        for row in rows
    }


def run_node_counts(
    session: Session,
    run: Run,
    definition: object,
) -> dict[str, int]:
    """Executable-only counters for ``GET /runs/{id}`` (ADR §8.1).

    Control nodes are counted separately and never contribute to
    ``running_nodes`` or ``ready_nodes``.
    """
    nodes = node_map(definition)

    def is_control(node_id: str) -> bool:
        node = nodes.get(node_id) or {}
        return is_control_operator(node.get("operator"), node.get("config"))

    current = current_attempts_for_run(session, run.id)
    running = 0
    rescheduled = 0
    control = 0
    for node_id, attempt in current.items():
        if is_control(node_id):
            control += 1
        elif attempt.status == AttemptStatus.RUNNING:
            running += 1
        elif attempt.status == AttemptStatus.RESCHEDULED:
            rescheduled += 1
    node_by_attempt_id = {attempt.id: node_id for node_id, attempt in current.items()}
    ready = sum(
        1
        for attempt_id in ready_attempt_ids(session, run_id=run.id)
        if not is_control(node_by_attempt_id.get(attempt_id, ""))
    )
    return {
        "running_nodes": running,
        "rescheduled_nodes": rescheduled,
        "ready_nodes": ready,
        "control_nodes": control,
    }


def _parse_nodes_and_edges(
    definition: object,
) -> tuple[dict[str, dict], list[dict[str, str | None]]]:
    """Return node id -> raw node and well-formed direct edges.

    Malformed graphs yield no dependencies; publish-time validation rejects
    them before a run exists. Keeping the raw node lets materialization
    snapshot the child's trigger rule next to each dependency edge.
    """
    if not isinstance(definition, dict):
        return {}, []
    raw_nodes = definition.get("nodes")
    raw_edges = definition.get("edges")
    if not isinstance(raw_nodes, list) or not isinstance(raw_edges, list):
        return {}, []
    nodes: dict[str, dict] = {}
    for node in raw_nodes:
        if not isinstance(node, dict):
            return {}, []
        node_id = node.get("id")
        if not isinstance(node_id, str) or node_id == "":
            return {}, []
        nodes[node_id] = node
    edges: list[dict[str, str | None]] = []
    for edge in raw_edges:
        if not isinstance(edge, dict):
            return {}, []
        source = edge.get("source")
        target = edge.get("target")
        if not isinstance(source, str) or not isinstance(target, str):
            return {}, []
        if source not in nodes or target not in nodes:
            return {}, []
        label = edge.get("label")
        edges.append(
            {
                "source": source,
                "target": target,
                "label": label if isinstance(label, str) else None,
            }
        )
    return nodes, edges
