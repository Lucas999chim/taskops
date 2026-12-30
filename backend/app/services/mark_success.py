"""Operator marks that record work as succeeded without executing anything.

Two levels are available on a finished formal run:

``Mark Node Success``
    Only the selected node is recorded as succeeded. Its newest attempt is
    frozen as succeeded with the marking actor and time, older retry rows for
    that node become read-only, and the run is re-evaluated: it becomes
    ``succeeded`` when every node in the snapshot now reports success or was
    skipped. Downstream nodes are never queued or dispatched; an operator who
    wants them to run uses Clear on those nodes.

``Mark Run Success``
    Only the run row is recorded as succeeded, with the marking actor and
    time. Every node attempt (``node_id IS NOT NULL``) keeps its existing
    status, timing, and mark metadata untouched. The run-level placeholder
    attempt (``node_id IS NULL``) is synced too so a stale failed or cancelled
    row cannot disagree with the run. No operator runs and no downstream node
    is queued.

Every mark writes one ``mark_success`` audit row. The detail describes the
scope, the statuses before and after, and which attempts were frozen or left
untouched.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.database import immediate_transaction
from app.errors import RunNotFound
from app.models.attempt import Attempt, AttemptStatus
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.audit_log import MARK_SUCCESS, append_audit
from app.services.connection_gate import connection_waits
from app.services.lifecycle import (
    as_status,
    load_attempts,
    status_value,
    utcnow,
)
from app.services.serialization import run_payload

_BLOCKED_STATUSES = frozenset({RunStatus.QUEUED, RunStatus.RUNNING})


class MarkSuccessRejected(Exception):
    """A safe refusal with an HTTP status and a stable reason code."""

    def __init__(self, reason: str, status_code: int = 400) -> None:
        self.reason = reason
        self.status_code = status_code
        super().__init__(reason)


def mark_node_success(*, run_id: int, node_id: str, actor: str) -> dict:
    """Mark one node succeeded without dispatching its downstream."""
    with immediate_transaction() as tx:
        payload = _mark_node_locked(
            tx.session, run_id=run_id, node_id=node_id, actor=actor
        )
        tx.commit()
        return payload


def mark_run_success(*, run_id: int, actor: str) -> dict:
    """Mark the run succeeded without changing any node attempt."""
    with immediate_transaction() as tx:
        payload = _mark_run_locked(tx.session, run_id=run_id, actor=actor)
        tx.commit()
        return payload


def _mark_node_locked(
    session: Session, *, run_id: int, node_id: str, actor: str
) -> dict:
    run, version, current = _markable_run(session, run_id)
    nodes = _node_ids(version.definition)
    if node_id not in nodes:
        raise MarkSuccessRejected("node_not_in_graph", status_code=404)

    attempts = load_attempts(session, run.id)
    latest = _latest_attempts(attempts)
    previous = latest.get(node_id)
    if previous is not None and status_value(previous.status) == "success":
        raise MarkSuccessRejected("node_already_succeeded")

    marked_id, frozen = _freeze_attempt(
        session, run=run, node_id=node_id, attempt=previous, actor=actor
    )
    statuses = {name: status_value(attempt.status) for name, attempt in latest.items()}
    statuses[node_id] = "success"
    finished = _all_nodes_succeeded(nodes, statuses)
    placeholder_ids: list[int] = []
    if finished and current is not RunStatus.SUCCESS:
        placeholder_ids = _sync_placeholder_success(session, run)
        _finish_success(session, run)

    append_audit(
        session,
        actor=actor,
        action=MARK_SUCCESS,
        resource_type="run",
        resource_id=str(run.id),
        detail={
            "scope": "node",
            "node_id": node_id,
            "previous_status": status_value(current),
            "status": status_value(RunStatus.SUCCESS if finished else current),
            "previous_attempt_id": previous.id if previous is not None else None,
            "marked_attempt_id": marked_id,
            "frozen_attempt_ids": frozen,
            "placeholder_attempt_ids": placeholder_ids,
            "dispatched_node_ids": [],
        },
    )
    return _fresh_payload(session, run.id, version)


def _mark_run_locked(session: Session, *, run_id: int, actor: str) -> dict:
    run, version, current = _markable_run(session, run_id)
    if current is RunStatus.SUCCESS:
        raise MarkSuccessRejected("run_already_succeeded")

    now = utcnow()
    attempts = load_attempts(session, run.id)
    # Only run-level placeholder rows (node_id IS NULL) may follow the run
    # status. Every node attempt keeps its real status and timing.
    placeholder_ids = [
        attempt.id
        for attempt in attempts
        if attempt.node_id is None and not attempt.read_only
    ]
    _set_writable_success(session, placeholder_ids, marked_at=now)

    node_attempts = [attempt for attempt in attempts if attempt.node_id is not None]
    unchanged_node_attempt_ids = [attempt.id for attempt in node_attempts]
    latest = _latest_attempts(attempts)
    preserved_statuses: dict[str, int] = {}
    for attempt in latest.values():
        key = status_value(attempt.status)
        preserved_statuses[key] = preserved_statuses.get(key, 0) + 1

    result = session.execute(
        update(Run)
        .where(Run.id == run.id)
        .values(
            status=RunStatus.SUCCESS,
            finished_at=now,
            worker_id=None,
            marked_success_by=actor,
            marked_success_at=now,
        )
    )
    if result.rowcount != 1:
        raise MarkSuccessRejected("lost_update", status_code=409)
    session.flush()

    append_audit(
        session,
        actor=actor,
        action=MARK_SUCCESS,
        resource_type="run",
        resource_id=str(run.id),
        detail={
            "scope": "run",
            "previous_status": status_value(current),
            "status": status_value(RunStatus.SUCCESS),
            "marked_node_ids": [],
            "preserved_node_statuses": dict(sorted(preserved_statuses.items())),
            "unchanged_node_attempt_ids": unchanged_node_attempt_ids,
            "frozen_attempt_ids": list(placeholder_ids),
            "placeholder_attempt_ids": list(placeholder_ids),
            "dispatched_node_ids": [],
        },
    )
    return _fresh_payload(session, run.id, version)


def _markable_run(
    session: Session, run_id: int
) -> tuple[Run, DagVersion, RunStatus]:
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
    return run, version, current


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
    actor: str,
) -> tuple[int, list[int]]:
    """Store the mark on the newest row, creating one when none exists.

    Returns the id of the row that now carries the success status and the ids
    this call actually froze, so the audit reports facts rather than
    candidates. Only the newest node row receives ``marked_success_by/at``;
    older retry rows are frozen as superseded history.
    """
    now = utcnow()
    if attempt is None:
        attempt = Attempt(
            run_id=run.id,
            node_id=node_id,
            attempt_number=1,
            retry_index=0,
            status=AttemptStatus.SUCCESS,
            read_only=True,
            started_at=now,
            finished_at=now,
            marked_success_by=actor,
            marked_success_at=now,
            created_at=now,
        )
        session.add(attempt)
        session.flush()
        return attempt.id, [attempt.id]
    if attempt.read_only:
        # A read-only attempt cannot be updated in place. Append the mark as
        # a newer frozen row so the UI's newest-attempt rule shows success.
        marked = Attempt(
            run_id=run.id,
            node_id=node_id,
            attempt_number=int(attempt.attempt_number or 0) + 1,
            retry_index=0,
            status=AttemptStatus.SUCCESS,
            read_only=True,
            started_at=attempt.started_at or now,
            finished_at=attempt.finished_at or now,
            marked_success_by=actor,
            marked_success_at=now,
            created_at=now,
        )
        session.add(marked)
        session.flush()
        return marked.id, [marked.id]
    # Older retry rows stay writable until their target row is frozen. They
    # are superseded history now: freeze them too, so the newest-attempt rule
    # in the API and the UI cannot fall back to a failed retry.
    target_id = attempt.id
    older = list(
        session.scalars(
            select(Attempt.id).where(
                Attempt.run_id == run.id,
                Attempt.node_id == node_id,
                Attempt.read_only.is_(False),
                Attempt.id != target_id,
            )
        ).all()
    )
    if older:
        _set_writable_success(session, older, marked_at=now)
    _set_writable_success(
        session,
        [target_id],
        marked_by=actor,
        marked_at=now,
    )
    return target_id, [*older, target_id]


def _set_writable_success(
    session: Session,
    attempt_ids: list[int],
    *,
    marked_by: str | None = None,
    marked_at: datetime | None = None,
) -> None:
    if not attempt_ids:
        return
    now = marked_at or utcnow()
    values: dict[str, object] = {
        "status": AttemptStatus.SUCCESS,
        "read_only": True,
        "failure_cause": None,
        "started_at": func.coalesce(Attempt.started_at, now),
        "finished_at": func.coalesce(Attempt.finished_at, now),
        "error_summary": None,
    }
    if marked_by is not None:
        values["marked_success_by"] = marked_by
        values["marked_success_at"] = now
    session.execute(
        update(Attempt)
        .where(
            Attempt.id.in_(attempt_ids),
            Attempt.read_only.is_(False),
        )
        .values(**values)
    )
    session.flush()


def _sync_placeholder_success(session: Session, run: Run) -> list[int]:
    """Sync every writable run-level placeholder attempt to succeeded."""
    ids = list(
        session.scalars(
            select(Attempt.id).where(
                Attempt.run_id == run.id,
                Attempt.node_id.is_(None),
                Attempt.read_only.is_(False),
            )
        ).all()
    )
    _set_writable_success(session, ids)
    return ids


def _all_nodes_succeeded(nodes: set[str], statuses: dict[str, str]) -> bool:
    """True when every snapshot node is succeeded or deliberately skipped."""
    return bool(nodes) and all(
        statuses.get(name) in {"success", "skipped"} for name in nodes
    )


def _finish_success(session: Session, run: Run) -> None:
    result = session.execute(
        update(Run)
        .where(Run.id == run.id)
        .values(status=RunStatus.SUCCESS, finished_at=utcnow(), worker_id=None)
    )
    if result.rowcount != 1:
        raise MarkSuccessRejected("lost_update", status_code=409)


def _fresh_payload(session: Session, run_id: int, version: DagVersion) -> dict:
    session.expire_all()
    fresh = session.get(Run, run_id)
    if fresh is None:
        raise RunNotFound(run_id)
    return run_payload(
        fresh,
        load_attempts(session, fresh.id),
        version,
        connection_waits(session, fresh.id),
        session=session,
    )
