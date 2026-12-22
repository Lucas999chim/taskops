"""Shared helpers for the node executor package."""

from __future__ import annotations

import logging
import threading
from collections.abc import Mapping
from datetime import datetime, timezone

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.dag_version import DagVersion
from app.models.run import Run
from app.services.graph import (
    BRANCH_OPERATOR,
    INLINE_OPERATORS,
    SHORT_CIRCUIT_OPERATOR,
    SQL_BRANCH_OPERATOR,
    is_branch_operator,
    is_inline_operator,
    node_map,
    operator_map,
)
from app.services.node_runs import ready_attempt_ids

from ._lookup import facade

logger = logging.getLogger("task_orchestrator.worker")

_CONTROL = INLINE_OPERATORS | {SHORT_CIRCUIT_OPERATOR}

# Attempts this process is currently monitoring. A resumed/owned attempt is
# skipped while its slot is still active, so a flag flip cannot double-run it.
_ACTIVE_ATTEMPTS: set[int] = set()
_ACTIVE_LOCK = threading.Lock()


def _aware_now() -> datetime:
    return datetime.now(timezone.utc)


def _naive(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def _touch_run_progress(run_id: int) -> None:
    if not run_id:
        return
    with get_session_factory()() as session:
        session.execute(
            update(Run).where(Run.id == run_id).values(last_progress_at=facade("_aware_now")())
        )
        session.commit()


def _finalize_quietly(run_id: int) -> None:
    if not run_id:
        return
    try:
        facade("finalize_run_if_done")(run_id)
    except Exception:
        logger.exception("finalize failed for node run %s", run_id)


def _ready_with_operator(session: Session) -> list[tuple[int, str, bool]]:
    """Ready attempt ids paired with their operator and inline-lane flag.

    Ordered oldest first. ``short_circuit`` xcom/template modes are inline
    control-lane nodes while its SQL mode is an executable node, so the
    classification reads the node config instead of the operator id alone.
    """
    ids = ready_attempt_ids(session)
    if not ids:
        return []
    attempts = session.scalars(select(Attempt).where(Attempt.id.in_(ids))).all()
    by_id = {attempt.id: attempt for attempt in attempts}
    run_ids = {attempt.run_id for attempt in attempts}
    runs = {
        run.id: run
        for run in session.scalars(select(Run).where(Run.id.in_(run_ids))).all()
    }
    version_ids = {run.dag_version_id for run in runs.values()}
    versions = {
        version.id: version
        for version in session.scalars(
            select(DagVersion).where(DagVersion.id.in_(version_ids))
        ).all()
    }
    result: list[tuple[int, str, bool]] = []
    for attempt_id in ids:
        attempt = by_id.get(attempt_id)
        if attempt is None or attempt.node_id is None:
            continue
        run = runs.get(attempt.run_id)
        if run is None:
            continue
        version = versions.get(run.dag_version_id)
        if version is None:
            continue
        operator = operator_map(version.definition).get(attempt.node_id, "")
        node = node_map(version.definition).get(attempt.node_id) or {}
        inline = is_inline_operator(operator, node.get("config"))
        result.append((attempt_id, operator, inline))
    return result


def _current_attempts(session: Session, run_id: int) -> dict[str, Attempt]:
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
        if current is None:
            best[attempt.node_id or ""] = attempt
            continue
        if key > (current.attempt_number or 0, current.retry_index or 0):
            best[attempt.node_id or ""] = attempt
    return best


def _decisions_from(
    current: Mapping[str, Attempt], definition: object
) -> dict[str, str | list[str]]:
    operators = operator_map(definition)
    decisions: dict[str, str | list[str]] = {}
    for node_id, attempt in current.items():
        operator = operators.get(node_id)
        if operator in (BRANCH_OPERATOR, SQL_BRANCH_OPERATOR):
            if attempt.selected_edge in {"true", "false"}:
                decisions[node_id] = attempt.selected_edge
                continue
            if operator == BRANCH_OPERATOR:
                continue
        if is_branch_operator(operator) and isinstance(attempt.selected_nodes, list):
            decisions[node_id] = [
                item for item in attempt.selected_nodes if isinstance(item, str)
            ]
    return decisions


def _decisions(
    session: Session, run_id: int, definition: object
) -> dict[str, str | list[str]]:
    return facade("_decisions_from")(facade("_current_attempts")(session, run_id), definition)
