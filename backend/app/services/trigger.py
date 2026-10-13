"""User/API trigger lock for ``single_run``.

This is not the worker job-claim lock. A conflict does not start work and does
not change the holder run. It appends ``trigger_rejected`` and raises
``SingleRunConflict`` after committing that audit row.

The check and the insert share one ``BEGIN IMMEDIATE`` transaction. SQLite has
no ``SELECT FOR UPDATE``; the immediate transaction is the write lock.
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.database import immediate_transaction
from app.errors import DagNotFound, DagVersionMissing, Occupancy, SingleRunConflict
from app.models.attempt import LOG_PATH_TEMPLATE, Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.audit_log import TRIGGER, TRIGGER_REJECTED, append_audit
from app.services.lifecycle import ACTIVE_STATUSES, load_attempts, status_value, utcnow
from app.services.serialization import run_payload


def trigger_dag(*, dag_id: int, triggered_by: str) -> dict:
    with immediate_transaction() as tx:
        try:
            payload = _trigger_locked(tx.session, dag_id, triggered_by)
        except SingleRunConflict:
            tx.commit()
            raise
        tx.commit()
        return payload


def _trigger_locked(session: Session, dag_id: int, triggered_by: str) -> dict:
    dag = session.get(Dag, dag_id)
    if dag is None:
        raise DagNotFound(dag_id)
    version = session.scalar(
        select(DagVersion)
        .where(DagVersion.dag_id == dag.id)
        .order_by(DagVersion.version.desc(), DagVersion.id.desc())
        .limit(1)
    )
    if version is None:
        raise DagVersionMissing(dag_id)
    if dag.single_run:
        holder = _active_holder(session, dag.id)
        if holder is not None:
            occupancy = Occupancy(
                run_id=holder.id,
                status=status_value(holder.status),
                triggered_by=holder.triggered_by,
            )
            append_audit(
                session,
                actor=triggered_by,
                action=TRIGGER_REJECTED,
                resource_type="dag",
                resource_id=str(dag.id),
                detail={"reason": "single_run", "holder": occupancy.as_dict()},
            )
            raise SingleRunConflict(occupancy)
    run = Run(
        dag_id=dag.id,
        dag_version_id=version.id,
        status=RunStatus.QUEUED,
        triggered_by=triggered_by,
        created_at=utcnow(),
    )
    session.add(run)
    session.flush()
    attempt = Attempt(
        run_id=run.id,
        node_id=None,
        attempt_number=1,
        status=RunStatus.QUEUED,
        created_at=utcnow(),
    )
    session.add(attempt)
    session.flush()
    attempt.log_path = LOG_PATH_TEMPLATE.format(
        dag_id=dag.id,
        run_id=run.id,
        attempt_id=attempt.id,
    )
    session.flush()
    append_audit(
        session,
        actor=triggered_by,
        action=TRIGGER,
        resource_type="run",
        resource_id=str(run.id),
        detail={"dag_id": dag.id, "status": RunStatus.QUEUED.value},
    )
    return run_payload(run, load_attempts(session, run.id), version.definition)


def _active_holder(session: Session, dag_id: int) -> Run | None:
    return session.scalar(
        select(Run)
        .where(Run.dag_id == dag_id, Run.status.in_(tuple(ACTIVE_STATUSES)))
        .order_by(Run.id.asc())
        .limit(1)
    )
