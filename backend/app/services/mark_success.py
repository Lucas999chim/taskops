"""Operator override: mark one node succeeded and resume its downstream.

``Mark Success`` is the run-detail escape hatch for a node that already
reached a terminal non-success status (or never got an attempt) after the run
itself finished. It never retries the marked node. The node keeps its newest
attempt, now frozen as succeeded, and an audit row records the override.

When the graph can continue, the same run is reopened and fresh queued
attempts are appended for the reachable downstream nodes that can now run.
The executor then claims the run normally, so XCom, retries, and the final
run transition stay on the existing path. When every node is already a
terminal success after the override, the run moves straight to ``succeeded``
without being claimed again. Any other unfinished node outside that plan keeps
the run in its previous terminal state: this action must not silently turn an
unrelated failed branch green.
"""

from __future__ import annotations

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.database import immediate_transaction
from app.errors import RunNotFound
from app.models.attempt import LOG_PATH_TEMPLATE, Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.audit_log import MARK_SUCCESS, append_audit
from app.services.cascade import TraversalError, plan_clear_nodes
from app.services.connection_gate import connection_waits
from app.services.graph import direct_parents
from app.services.lifecycle import (
    active_formal_runs,
    as_status,
    load_attempts,
    status_value,
    utcnow,
)
from app.services.node_runs import materialize_run_node_deps
from app.services.serialization import run_payload
from app.services.trigger_rules import evaluate, trigger_rule_of

_BLOCKED_STATUSES = frozenset({RunStatus.QUEUED, RunStatus.RUNNING})


class MarkSuccessRejected(Exception):
    """A safe refusal with an HTTP status and a stable reason code."""

    def __init__(self, reason: str, status_code: int = 400) -> None:
        self.reason = reason
        self.status_code = status_code
        super().__init__(reason)


def mark_node_success(*, run_id: int, node_id: str, actor: str) -> dict:
    """Mark one node succeeded and re-evaluate the run in a single transaction."""
    with immediate_transaction() as tx:
        payload = _mark_locked(tx.session, run_id=run_id, node_id=node_id, actor=actor)
        tx.commit()
        return payload


def _mark_locked(session: Session, *, run_id: int, node_id: str, actor: str) -> dict:
    run = session.get(Run, run_id)
    if run is None:
        raise RunNotFound(run_id)
    current = as_status(run.status)
    if current in _BLOCKED_STATUSES:
        raise MarkSuccessRejected(
            "mark_success_refused_while_queued_or_running", status_code=409
        )
    if run.debug or run.dry_run:
        raise MarkSuccessRejected("mark_success_requires_formal_run")
    version = session.get(DagVersion, run.dag_version_id)
    if version is None:
        raise MarkSuccessRejected("run_snapshot_missing")
    definition = version.definition
    nodes = _node_ids(definition)
    if node_id not in nodes:
        raise MarkSuccessRejected("node_not_in_graph", status_code=404)

    attempts = load_attempts(session, run.id)
    latest = _latest_attempts(attempts)
    target = latest.get(node_id)
    if target is not None and status_value(target.status) == "success":
        raise MarkSuccessRejected("node_already_succeeded")

    _freeze_attempt(session, run=run, node_id=node_id, attempt=target)
    statuses = {
        name: status_value(attempt.status) for name, attempt in latest.items()
    }
    statuses[node_id] = "success"
    read_only_ids = [
        attempt.id
        for attempt in attempts
        if not attempt.read_only and attempt.node_id is not None
    ]

    dispatched = _downstream_plan(definition, node_id=node_id, statuses=statuses)
    remaining = _remaining_nodes(
        nodes,
        statuses,
        dispatched,
        # A failed run's cancelled attempts are skipped branches or work that
        # was only cancelled because an ancestor failed. They do not block the
        # success transition once nothing is left failed. A cancelled run still
        # counts them: the operator only overrode one node there.
        blocking_cancelled=current is RunStatus.CANCELLED,
    )

    if dispatched and not remaining:
        dag = session.get(Dag, run.dag_id)
        if dag is not None:
            others = [
                row for row in active_formal_runs(session, dag.id) if row.id != run.id
            ]
            if len(others) >= dag.concurrency:
                raise MarkSuccessRejected("concurrency", status_code=409)
        session.execute(
            update(Attempt)
            .where(
                Attempt.run_id == run.id,
                Attempt.read_only.is_(False),
                Attempt.node_id.is_not(None),
            )
            .values(read_only=True)
        )
        created = _append_attempts(session, run, dispatched, definition)
        _reopen_run(session, run, current)
        detail = {
            "node_id": node_id,
            "previous_status": status_value(current),
            "previous_attempt_id": target.id if target is not None else None,
            "resumed": True,
            "dispatched_node_ids": dispatched,
            "dispatched_attempt_ids": [attempt.id for attempt in created],
            "read_only_attempt_ids": read_only_ids,
        }
    else:
        created = []
        if not remaining and current is not RunStatus.SUCCESS:
            _finish_success(session, run)
        detail = {
            "node_id": node_id,
            "previous_status": status_value(current),
            "previous_attempt_id": target.id if target is not None else None,
            "resumed": False,
            "dispatched_node_ids": [],
            "dispatched_attempt_ids": [],
            "read_only_attempt_ids": read_only_ids,
        }

    append_audit(
        session,
        actor=actor,
        action=MARK_SUCCESS,
        resource_type="run",
        resource_id=str(run.id),
        detail=detail,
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


def _node_ids(definition: object) -> set[str]:
    if not isinstance(definition, dict):
        return set()
    raw = definition.get("nodes")
    if not isinstance(raw, list):
        return set()
    return {
        node["id"]
        for node in raw
        if isinstance(node, dict) and isinstance(node.get("id"), str)
    }


def _latest_attempts(attempts: list[Attempt]) -> dict[str, Attempt]:
    """Newest writable attempt per node; read-only history only as a fallback."""
    latest: dict[str, Attempt] = {}
    keys: dict[str, tuple] = {}
    for attempt in attempts:
        if attempt.node_id is None:
            continue
        key = (
            not attempt.read_only,
            int(attempt.attempt_number or 0),
            int(attempt.retry_index or 0),
            int(attempt.id),
        )
        if attempt.node_id not in latest or key > keys[attempt.node_id]:
            latest[attempt.node_id] = attempt
            keys[attempt.node_id] = key
    return latest


def _freeze_attempt(
    session: Session,
    *,
    run: Run,
    node_id: str,
    attempt: Attempt | None,
) -> None:
    """Store the override on the newest row, creating one when none exists."""
    if attempt is None:
        attempt = Attempt(
            run_id=run.id,
            node_id=node_id,
            attempt_number=1,
            retry_index=0,
            status=RunStatus.SUCCESS,
            read_only=True,
            created_at=utcnow(),
        )
        session.add(attempt)
        session.flush()
        return
    if attempt.read_only:
        # A read-only attempt cannot be updated in place. Append the override
        # as a newer frozen row so the UI's newest-attempt rule shows success.
        override = Attempt(
            run_id=run.id,
            node_id=node_id,
            attempt_number=int(attempt.attempt_number or 0) + 1,
            retry_index=0,
            status=RunStatus.SUCCESS,
            read_only=True,
            created_at=utcnow(),
        )
        session.add(override)
        session.flush()
        return
    # Older retry rows stay writable until their target row is frozen. They
    # are superseded history now: freeze them too, so the newest-attempt rule
    # in the API and the UI cannot fall back to a failed retry.
    session.execute(
        update(Attempt)
        .where(
            Attempt.run_id == run.id,
            Attempt.node_id == node_id,
            Attempt.read_only.is_(False),
            Attempt.id != attempt.id,
        )
        .values(read_only=True)
    )
    session.execute(
        update(Attempt)
        .where(Attempt.id == attempt.id, Attempt.read_only.is_(False))
        .values(status=RunStatus.SUCCESS, read_only=True, failure_cause=None)
    )
    session.flush()


def _downstream_plan(
    definition: object,
    *,
    node_id: str,
    statuses: dict[str, str],
) -> list[str]:
    """Downstream nodes that can run once the marked node succeeded.

    The walk is optimistic: a node in the plan is assumed to succeed for its
    own descendants. Nodes whose rules are already impossible (a failed parent
    outside the plan) are left untouched, and their descendants stay blocked.
    """
    try:
        order = plan_clear_nodes(definition, cascade=True, node_id=node_id)
    except TraversalError:
        return []
    planned: list[str] = []
    virtual = dict(statuses)
    nodes = _node_map(definition)
    for name in order:
        if name == node_id:
            continue
        if virtual.get(name) == "success":
            continue
        parents = direct_parents(definition, name)
        values = [virtual.get(parent, "pending") for parent in parents]
        decision = evaluate(trigger_rule_of(nodes.get(name, {})), values)
        if decision == "run":
            planned.append(name)
            virtual[name] = "success"
        elif decision == "cancel":
            virtual[name] = "cancelled"
        else:
            virtual[name] = "pending"
    return planned


def _node_map(definition: object) -> dict[str, dict]:
    if not isinstance(definition, dict):
        return {}
    raw = definition.get("nodes")
    if not isinstance(raw, list):
        return {}
    return {
        node["id"]: node
        for node in raw
        if isinstance(node, dict) and isinstance(node.get("id"), str)
    }


def _remaining_nodes(
    nodes: set[str],
    statuses: dict[str, str],
    dispatched: list[str],
    *,
    blocking_cancelled: bool,
) -> set[str]:
    """Nodes that would still block a success transition after the plan runs."""
    planned = set(dispatched)
    remaining: set[str] = set()
    for name in nodes:
        status = statuses.get(name, "pending")
        if name in planned:
            continue
        if status == "success":
            continue
        if status == "cancelled" and not blocking_cancelled:
            continue
        remaining.add(name)
    return remaining


def _append_attempts(
    session: Session,
    run: Run,
    plan: list[str],
    definition: object,
) -> list[Attempt]:
    created: list[Attempt] = []
    for node_id in plan:
        attempt = Attempt(
            run_id=run.id,
            node_id=node_id,
            attempt_number=_next_attempt_number(session, run.id, node_id),
            retry_index=0,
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
    return int(current or 0) + 1


def _reopen_run(session: Session, run: Run, current: RunStatus) -> None:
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
        raise MarkSuccessRejected("lost_update", status_code=409)


def _finish_success(session: Session, run: Run) -> None:
    result = session.execute(
        update(Run)
        .where(Run.id == run.id)
        .values(status=RunStatus.SUCCESS, finished_at=utcnow(), worker_id=None)
    )
    if result.rowcount != 1:
        raise MarkSuccessRejected("lost_update", status_code=409)
