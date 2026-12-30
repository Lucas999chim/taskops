"""Aggregate manual Mark Success metadata for run payloads and dashboards.

A run is manually marked in two independent places:

* the run row itself (``Run.marked_success_by/at``), set by Mark Run Success;
* the latest attempt of a node (``Attempt.marked_success_by/at``), set by
  Mark Node Success.

Only the newest attempt per node counts. A Clear generation therefore hides an
older manually marked attempt automatically once its replacement is running or
has finished naturally. Legacy rows from before the metadata columns existed
have null actor fields and are treated as not marked.
"""

from __future__ import annotations

from collections.abc import Iterable
from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.attempt import Attempt
from app.models.run import Run


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def _attempt_key(attempt: Attempt) -> tuple:
    return (
        not bool(attempt.read_only),
        int(attempt.attempt_number or 0),
        int(attempt.retry_index or 0),
        int(attempt.id),
    )


def _timestamp(value: datetime | None) -> float:
    if value is None:
        return float("-inf")
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc).timestamp()
    return value.timestamp()


def _actor(value: object) -> str | None:
    if isinstance(value, str) and value.strip():
        return value
    return None


def latest_node_attempts(attempts: Iterable[Attempt]) -> dict[str, Attempt]:
    """Newest attempt per node, using the same ordering as Mark Success."""
    latest: dict[str, Attempt] = {}
    keys: dict[str, tuple] = {}
    for attempt in attempts:
        if attempt.node_id is None:
            continue
        key = _attempt_key(attempt)
        if attempt.node_id not in latest or key > keys[attempt.node_id]:
            latest[attempt.node_id] = attempt
            keys[attempt.node_id] = key
    return latest


def manual_marks_payload(
    run: Run,
    attempts: Iterable[Attempt] | None = None,
    *,
    include_nodes: bool = False,
) -> dict:
    """Run-level summary of both manual mark levels.

    ``nodes`` is included only when ``include_nodes`` is true (run detail).
    Callers stripping graph topology must remove it with the other node-level
    fields so no node identifier leaks to callers without ``task.view_dag``.
    """
    run_actor = _actor(run.marked_success_by)
    has_run = run_actor is not None
    run_at = run.marked_success_at if has_run else None

    node_marks: list[Attempt] = []
    if attempts is not None:
        for attempt in latest_node_attempts(attempts).values():
            if _actor(attempt.marked_success_by) is not None:
                node_marks.append(attempt)
    node_marks.sort(
        key=lambda attempt: (
            _timestamp(attempt.marked_success_at),
            attempt.node_id or "",
            int(attempt.id),
        )
    )

    actors: list[str] = []
    if run_actor is not None:
        actors.append(run_actor)
    for attempt in node_marks:
        actor = _actor(attempt.marked_success_by)
        assert actor is not None
        if actor not in actors:
            actors.append(actor)

    timestamps = []
    if has_run and run_at is not None:
        timestamps.append(run_at)
    timestamps.extend(
        attempt.marked_success_at
        for attempt in node_marks
        if attempt.marked_success_at is not None
    )
    latest_at = max(timestamps, key=_timestamp) if timestamps else None

    has_nodes = bool(node_marks)
    if has_run and has_nodes:
        scope = "both"
    elif has_run:
        scope = "run"
    elif has_nodes:
        scope = "nodes"
    else:
        scope = None

    payload: dict = {
        "is_marked_success": has_run or has_nodes,
        "scope": scope,
        "marked_nodes_count": len(node_marks),
        "actors": actors,
        "latest_marked_at": _iso(latest_at),
    }
    if include_nodes:
        payload["nodes"] = [
            {
                "node_id": attempt.node_id,
                "marked_by": attempt.marked_success_by,
                "marked_at": _iso(attempt.marked_success_at),
            }
            for attempt in node_marks
        ]
    return payload


def manual_marks_by_run(
    session: Session,
    run_ids: Iterable[int],
    *,
    include_nodes: bool = False,
) -> dict[int, dict]:
    """Summaries for a batch of runs without N+1 attempt reads.

    Attempt rows are loaded only for runs that carry a run-level mark or at
    least one marked node attempt. Every requested run is present in the
    result so callers can index directly.
    """
    ids = {int(run_id) for run_id in run_ids}
    if not ids:
        return {}
    runs = {
        int(run.id): run
        for run in session.scalars(select(Run).where(Run.id.in_(ids))).all()
    }
    if not runs:
        return {}

    node_marked_ids = set(
        session.scalars(
            select(Attempt.run_id)
            .where(
                Attempt.run_id.in_(list(runs)),
                Attempt.node_id.is_not(None),
                Attempt.marked_success_by.is_not(None),
            )
            .distinct()
        ).all()
    )
    candidate_ids = {
        run_id
        for run_id, run in runs.items()
        if _actor(run.marked_success_by) is not None or run_id in node_marked_ids
    }
    attempts_by_run: dict[int, list[Attempt]] = {}
    if candidate_ids:
        for attempt in session.scalars(
            select(Attempt).where(
                Attempt.run_id.in_(list(candidate_ids)),
                Attempt.node_id.is_not(None),
            )
        ).all():
            attempts_by_run.setdefault(int(attempt.run_id), []).append(attempt)

    return {
        run_id: manual_marks_payload(
            run,
            attempts_by_run.get(run_id),
            include_nodes=include_nodes,
        )
        for run_id, run in runs.items()
    }
