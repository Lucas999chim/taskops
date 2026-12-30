"""Clear execution for one run.

``evaluate_clear`` still decides admission: status must not be queued or
running, and the confirm text must match exactly. This module does the rest.

The same ``run_id`` is reopened to queued. Previous attempts are marked
read-only and keep the status they already had. New attempts are appended for
the planned nodes. ``node_ids``, when set, is the confirmed subset of the
entry node's downstream plan: only those nodes get a new attempt. Every other
node keeps its existing attempt and status, and is not run again. Omitting
``node_ids`` keeps the cascade plan. ``transition_run`` still refuses to leave
a terminal status; only this path reopens a run, so the worker claim lock can
take the new attempts. Clear also drops ``worker_id``, ``heartbeat_at``, and
``requeue_count`` so the reopened run gets a fresh claim. XCom rows of the
re-planned nodes are deleted, and rows of the nodes Clear leaves alone stay, so
a downstream-only retry can still read an upstream value. If the downstream
walk fails, nothing on the run changes and a ``clear_rejected`` audit is
committed.

Operators are not executed. ``pass_output_to_downstream`` is not read.
"""

from __future__ import annotations

from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session

from app.database import immediate_transaction
from app.errors import ClearRejected, InvalidTransition, RunNotFound
from app.models.attempt import LOG_PATH_TEMPLATE, Attempt
from app.models.attempt_xcom import AttemptXcom
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import CLEAR_CASCADE_DEFAULT, Run, RunStatus
from app.services.audit_log import CLEAR, CLEAR_REJECTED, append_audit
from app.services.cascade import TraversalError, plan_clear_nodes
from app.services.clear_policy import evaluate_clear
from app.services.connection_gate import connection_waits
from app.services.lifecycle import active_formal_runs, as_status, load_attempts, status_value, utcnow
from app.services.node_runs import materialize_run_node_deps
from app.services.serialization import run_payload


def clear_run(
    *,
    run_id: int,
    confirm_text: str,
    cascade: bool = CLEAR_CASCADE_DEFAULT,
    node_id: str | None = None,
    node_ids: list[str] | None = None,
    actor: str,
) -> dict:
    with immediate_transaction() as tx:
        try:
            payload = _clear_locked(
                tx.session,
                run_id=run_id,
                confirm_text=confirm_text,
                cascade=cascade,
                node_id=node_id,
                node_ids=node_ids,
                actor=actor,
            )
        except ClearRejected:
            tx.commit()
            raise
        tx.commit()
        return payload


def _clear_locked(
    session: Session,
    *,
    run_id: int,
    confirm_text: str,
    cascade: bool,
    node_id: str | None,
    node_ids: list[str] | None,
    actor: str,
) -> dict:
    run = session.get(Run, run_id)
    if run is None:
        raise RunNotFound(run_id)
    current = as_status(run.status)
    decision = evaluate_clear(status=current, confirm_text=confirm_text, cascade=cascade)
    if not decision.allowed:
        _reject(
            session,
            run=run,
            actor=actor,
            reason=decision.reason or "clear_rejected",
            cascade=cascade,
            node_id=node_id,
            status_code=_admission_status(decision.reason),
        )

    version = session.get(DagVersion, run.dag_version_id)
    if version is None:
        _reject(
            session,
            run=run,
            actor=actor,
            reason="downstream_traversal_failed",
            cascade=cascade,
            node_id=node_id,
            status_code=400,
            cause="missing_version",
        )
    try:
        plan = _resolve_plan(
            version.definition,
            cascade=cascade,
            node_id=node_id,
            node_ids=node_ids,
        )
    except _SelectionError as exc:
        _reject(
            session,
            run=run,
            actor=actor,
            reason=exc.reason,
            cascade=cascade,
            node_id=node_id,
            status_code=400,
            cause=exc.cause,
        )
    except TraversalError as exc:
        _reject(
            session,
            run=run,
            actor=actor,
            reason="downstream_traversal_failed",
            cascade=cascade,
            node_id=node_id,
            status_code=400,
            cause=exc.cause,
        )

    dag = session.get(Dag, run.dag_id)
    if dag is not None and _formal_occupancy_full(session, dag, run.id):
        _reject(
            session,
            run=run,
            actor=actor,
            reason="concurrency",
            cascade=cascade,
            node_id=node_id,
            status_code=409,
        )

    readonly_ids = list(
        session.scalars(
            select(Attempt.id).where(Attempt.run_id == run.id, Attempt.read_only.is_(False))
        ).all()
    )
    if readonly_ids:
        session.execute(
            update(Attempt).where(Attempt.id.in_(readonly_ids)).values(read_only=True)
        )

    if plan:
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
            marked_success_by=None,
            marked_success_at=None,
        )
    )
    if result.rowcount != 1:
        # Another writer changed the status. The transaction rolls this back.
        raise InvalidTransition(current, RunStatus.QUEUED, lost_update=True)

    session.flush()
    append_audit(
        session,
        actor=actor,
        action=CLEAR,
        resource_type="run",
        resource_id=str(run.id),
        detail={
            "cascade": cascade,
            "node_id": node_id,
            "previous_status": status_value(current),
            "node_ids": plan,
            "attempt_ids": [attempt.id for attempt in created],
            "read_only_attempt_ids": readonly_ids,
        },
    )
    session.expire_all()
    fresh = session.get(Run, run.id)
    if fresh is None:
        raise RunNotFound(run.id)
    return run_payload(
        fresh,
        load_attempts(session, fresh.id),
        version,
        connection_waits(session, fresh.id),
        session=session,
    )


class _SelectionError(Exception):
    """The confirmed node set is not a subset of the downstream plan."""

    def __init__(self, reason: str, cause: str | None = None) -> None:
        self.reason = reason
        self.cause = cause
        super().__init__(reason)


def _resolve_plan(
    definition: object,
    *,
    cascade: bool,
    node_id: str | None,
    node_ids: list[str] | None,
) -> list[str]:
    """Nodes that receive a new attempt, in topological order.

    Without ``node_ids``, the plan is the existing cascade walk. With
    ``node_ids``, the allowed set is the entry node plus its downstream, and
    the plan is that list filtered to the confirmed ids.
    """
    if node_ids is None:
        return plan_clear_nodes(definition, cascade=cascade, node_id=node_id)
    allowed = plan_clear_nodes(definition, cascade=True, node_id=node_id)
    if not node_ids:
        raise _SelectionError("retry_nodes_empty")
    allowed_set = set(allowed)
    seen: set[str] = set()
    for name in node_ids:
        if name in seen:
            raise _SelectionError("duplicate_retry_node", name)
        if name not in allowed_set:
            raise _SelectionError("node_not_in_downstream", name)
        seen.add(name)
    return [name for name in allowed if name in seen]


def _append_attempts(
    session: Session, run: Run, plan: list[str], definition: object
) -> list[Attempt]:
    targets: list[str | None] = list(plan) if plan else [None]
    created: list[Attempt] = []
    for name in targets:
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
    # The graph snapshot is immutable, so Clear reuses dependency rows and
    # only appends the new attempt generation.
    materialize_run_node_deps(session, run.id, definition)
    return created


def _next_attempt_number(session: Session, run_id: int, node_id: str | None) -> int:
    stmt = select(func.max(Attempt.attempt_number)).where(Attempt.run_id == run_id)
    if node_id is None:
        stmt = stmt.where(Attempt.node_id.is_(None))
    else:
        stmt = stmt.where(Attempt.node_id == node_id)
    current = session.scalar(stmt)
    return (current or 0) + 1


def _formal_occupancy_full(session: Session, dag: Dag, run_id: int) -> bool:
    """True when other formal runs already fill this task's concurrency."""
    others = [row for row in active_formal_runs(session, dag.id) if row.id != run_id]
    return len(others) >= dag.concurrency


def _admission_status(reason: str | None) -> int:
    if reason == "clear_refused_while_queued_or_running":
        return 409
    return 400


def _reject(
    session: Session,
    *,
    run: Run,
    actor: str,
    reason: str,
    cascade: bool,
    node_id: str | None,
    status_code: int,
    cause: str | None = None,
) -> None:
    detail: dict[str, object] = {
        "reason": reason,
        "cascade": cascade,
        "node_id": node_id,
        "status": status_value(run.status),
    }
    if cause is not None:
        detail["cause"] = cause
    append_audit(
        session,
        actor=actor,
        action=CLEAR_REJECTED,
        resource_type="run",
        resource_id=str(run.id),
        detail=detail,
    )
    raise ClearRejected(reason, status_code=status_code, cause=cause)
