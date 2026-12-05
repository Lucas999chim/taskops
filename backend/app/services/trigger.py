"""User/API trigger lock for ``concurrency``.

``concurrency`` is the maximum number of queued or running formal runs.
Debug, try-run, and dry-run do not occupy a slot. This is not the worker
job-claim lock. A conflict does not start work and does not change the holder
run. It appends ``trigger_rejected`` and raises ``ConcurrencyConflict`` after
committing that audit row.

The check and the insert share one immediate transaction guarded by a
transaction-scoped PostgreSQL advisory lock, so two triggers cannot interleave.
"""

from __future__ import annotations

import logging
import threading

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.database import get_session_factory, immediate_transaction
from app.errors import (
    BranchGraphError,
    ConcurrencyConflict,
    DagNotFound,
    DagVersionArchived,
    DagVersionIsLatest,
    DagVersionMissing,
    DagVersionNotFound,
    DagVersionNotPublished,
    DisplayNameRequired,
    EmptyGraph,
    InputSchemaInvalid,
    Occupancy,
    RunNotFound,
)
from app.models.attempt import LOG_PATH_TEMPLATE, Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.html_sanitize import sanitize_definition_html
from app.services.audit_log import TRIGGER, TRIGGER_REJECTED, append_audit
from app.services.connection_gate import connection_waits
from app.services.execution import execute_claimed_run
from app.services.graph import (
    branch_edge_error,
    control_timeout_error,
    display_name_error,
    is_empty_graph,
    isolate_operator_node,
)
from app.services.job_claim import claim_queued_run
from app.services.lifecycle import active_formal_runs, load_attempts, status_value, utcnow
from app.services.node_runs import node_mode_enabled
from app.services.run_inputs import PinnedInputs, accept_inputs, input_schema_error
from app.services.serialization import run_payload

logger = logging.getLogger("task…ode_id=None)
    occupants = active_formal_runs(session, dag.id)
    if len(occupants) >= dag.concurrency:
        holder = occupants[0]
        occupancy = Occupancy(
            run_id=holder.id,
            status=status_value(holder.status),
            triggered_by=holder.triggered_by,
        )
        if audit_conflict:
            detail: dict[str, object] = {
                "reason": "concurrency",
                "concurrency": dag.concurrency,
                "holder": occupancy.as_dict(),
            }
            if schedule_fire_key is not None:
                detail["scheduled"] = True
                detail["fire_key"] = schedule_fire_key
            append_audit(
                session,
                actor=triggered_by,
                action=TRIGGER_REJECTED,
                resource_type="dag",
                resource_id=str(dag.id),
                detail=detail,
            )
        raise ConcurrencyConflict(occupancy)
    return _queue_run(
        session,
        dag,
        version,
        triggered_by,
        debug=False,
        scheduled=scheduled,
        schedule_fire_key=schedule_fire_key,
        inputs=pinned,
    )


def is_formally_published(session: Session, dag_id: int) -> bool:
    rows = session.scalars(
        select(DagVersion).where(
            DagVersion.dag_id == dag_id,
            DagVersion.published.is_(True),
            DagVersion.archived.is_(False),
        )
    ).all()
    return any(not is_empty_graph(row.definition) for row in rows)


def resolve_run_version(
    session: Session,
    dag_id: int,
    dag_version_id: int | None,
    *,
    published_only: bool,
) -> DagVersion:
    if dag_version_id is not None:
        version = session.get(DagVersion, dag_version_id)
        if version is None or version.dag_id != dag_id:
            raise DagVersionNotFound(dag_version_id)
        if version.archived:
            raise DagVersionArchived(dag_version_id)
        if published_only and not version.p…