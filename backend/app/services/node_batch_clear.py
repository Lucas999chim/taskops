"""Batch Clear across runs from the Node Runs explorer.

A batch is a set of ``(run_id, node_id)`` targets. Targets are grouped by run
and each run is cleared in its own critical-section transaction, so one run
that cannot be cleared is reported as skipped instead of aborting the batch.

Per run the operation mirrors single-run Clear:

- the run must be terminal (not queued or running);
- the selected nodes must exist in the run's immutable snapshot;
- with ``include_downstream`` the plan also contains every node reachable
  downstream of a selected node;
- existing writable attempts become read-only, a new attempt generation is
  appended for the plan, and the run is reopened as queued;
- one audit row per affected run records the batch, the selected ids, and the
  expanded plan.

``dry_run`` performs the same validation and expansion but never mutates and
never writes an audit row.
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session

from app.database import immediate_transaction
from app.errors import RunNotFound
from app.models.attempt import LOG_PATH_TEMPLATE, Attempt
from app.models.attempt_xcom import AttemptXcom
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import CLEAR_BLOCKED_STATUSES, Run, RunStatus
from app.services.audit_log import CLEAR, append_audit
from app.services.cascade import TraversalError, plan_clear_nodes
from app.services.lifecycle import active_formal_runs, as_status, status_value, utcnow
from app.services.node_runs import materialize_run_node_deps

# A select-all filter expands to at most this many node targets.
MAX_BATCH_TARGETS = 200


@dataclass(frozen=True)
class RunClearResult:
    run_id: int
    cleared_nodes: int
    plan: list[str]


class BatchClearSkipped(Exception):
    """One run cannot be cleared; the batch continues with the others."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def clear_run_nodes(
    *,
    run_id: int,
    node_ids: list[str],
    include_downstream: bool,
    actor: str,
    dry_run: bool,
) -> RunClearResult:
    """Validate (and, unless dry, apply) one run's node Clear."""
    with immediate_transaction() as tx:
        session = tx.session
        result = _clear_locked(
            session,
            run_id=run_id,
            node_ids=node_ids,
            include_downstream=include_downstream,
            actor=actor,
            dry_run=dry_run,
        )
        tx.commit()
        return result


def _clear_locked(
    session: Session,
    *,
    run_id: int,
    node_ids: list[str],
    include_downstream: bool,
    actor: str,
    dry_run: bool,
) -> RunClearResult:
    run = session.get(Run, run_id)
    if run is None:
        raise BatchClearSkipped("run_not_found")
    current = as_status(run.status)
    if current in CLEAR_BLOCKED_STATUSES:
        raise BatchClearSkipped("run_is_active")

    version = session.get(DagVersion, run.dag_version_id)
    if version is None:
        raise BatchClearSkipped("missing_version")

    try:
        plan = _expand_plan(version.definition, node_ids, include_downstream)
    except TraversalError as exc:
        raise BatchClearSkipped(exc.cause) from None
    except _UnknownNode as exc:
        raise BatchClearSkipped(f"node_not_in_graph:{exc.node_id}") from None
    if not plan:
        raise BatchClearSkipped("no_nodes")

    if run.kind == "formal":
        dag = session.get(Dag, run.dag_id)
        if dag is not None and _formal_occupancy_full(session, dag, run.id):
            raise BatchClearSkipped("concurrency")

    if dry_run:
        return RunClearResult(run_id=run.id, cleared_nodes=len(plan), plan=plan)

    readonly_ids = list(
        session.scalars(
            select(Attempt.id).where(Attempt.run_id == run.id, Attempt.read_only.is_(False))
        ).all()
    )
    if readonly_ids:
        session.execute(
            update(Attempt).where(Attempt.id.in_(readonly_ids)).values(read_only=True)
        )
    session.execute(
        delete(AttemptXcom).where(
            AttemptXcom.run_id == run.id,
            AttemptXcom.node_id.in_(plan),
        )
    )

    created = _append_attempts(session, run, plan, version.definition)
    result = session.execute(
        update(Run)
        .where(Run.id == run.id, Run.status == current)
        .values(
            status=RunStatus.QUEUED,
            started_at=None,
            finished_at=None,
            worker_id=None,
            heartbeat_at=None,
            requeue_count=0,
        )
    )
    if result.rowcount != 1:
        raise BatchClearSkipped("lost_update")

    append_audit(
        session,
        actor=actor,
        action=CLEAR,
        resource_type="run",
        resource_id=str(run.id),
        detail={
            "batch": True,
            "include_downstream": include_downstream,
            "selected_node_ids": list(dict.fromkeys(node_ids)),
            "node_ids": plan,
            "attempt_ids": [attempt.id for attempt in created],
            "read_only_attempt_ids": readonly_ids,
            "previous_status": status_value(current),
        },
    )
    session.flush()
    return RunClearResult(run_id=run.id, cleared_nodes=len(plan), plan=plan)


class _UnknownNode(Exception):
    def __init__(self, node_id: str) -> None:
        self.node_id = node_id
        super().__init__(node_id)


def _expand_plan(
    definition: object,
    node_ids: list[str],
    include_downstream: bool,
) -> list[str]:
    """Union of each selected node's plan, in topological order."""
    selected = list(dict.fromkeys(node_ids))
    if not selected:
        return []
    full_order = plan_clear_nodes(definition, cascade=True, node_id=None)
    if not full_order:
        raise _UnknownNode(selected[0])
    known = set(full_order)
    for node_id in selected:
        if node_id not in known:
            raise _UnknownNode(node_id)
    targets: set[str] = set()
    for node_id in selected:
        targets.update(
            plan_clear_nodes(definition, cascade=include_downstream, node_id=node_id)
        )
    return [node_id for node_id in full_order if node_id in targets]


def _append_attempts(
    session: Session, run: Run, plan: list[str], definition: object
) -> list[Attempt]:
    created: list[Attempt] = []
    for name in plan:
        attempt = Attempt(
            run_id=run.id,
            node_id=name,
            attempt_number=_next_attempt_number(session, run.id, name),
            status=RunStatus.QUEUED,
            read_only=False,
            created_at=utcnow(),
        )
        session.add(attempt)
        created.append(attempt)
    session.flush()
    for attempt in created:
        attempt.log_path = LOG_PATH_TEMPLATE.format(
            dag_id=run.dag_id,
            run_id=run.id,
            attempt_id=attempt.id,
        )
    session.flush()
    materialize_run_node_deps(session, run.id, definition)
    return created


def _next_attempt_number(session: Session, run_id: int, node_id: str) -> int:
    current = session.scalar(
        select(func.max(Attempt.attempt_number)).where(
            Attempt.run_id == run_id,
            Attempt.node_id == node_id,
        )
    )
    return (current or 0) + 1


def _formal_occupancy_full(session: Session, dag: Dag, run_id: int) -> bool:
    others = [row for row in active_formal_runs(session, dag.id) if row.id != run_id]
    return len(others) >= dag.concurrency
