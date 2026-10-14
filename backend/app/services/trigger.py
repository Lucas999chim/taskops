"""User/API trigger lock for ``single_run``.

This is not the worker job-claim lock. A conflict does not start work and does
not change the holder run. It appends ``trigger_rejected`` and raises
``SingleRunConflict`` after committing that audit row.

The check and the insert share one ``BEGIN IMMEDIATE`` transaction. SQLite has
no ``SELECT FOR UPDATE``; the immediate transaction is the write lock.
"""

from __future__ import annotations

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.database import immediate_transaction
from app.errors import DagNotFound, DagVersionMissing, EmptyGraph, Occupancy, SingleRunConflict
from app.models.attempt import LOG_PATH_TEMPLATE, Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.audit_log import TRIGGER, TRIGGER_REJECTED, append_audit
from app.services.graph import is_empty_graph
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


def debug_dag(*, dag_id: int, triggered_by: str, definition: dict) -> dict:
    """Queue a debug run of ``definition`` without publishing it.

    An empty graph raises ``EmptyGraph`` and does not insert a run.
    """
    if is_empty_graph(definition):
        raise EmptyGraph()
    with immediate_transaction() as tx:
        dag = tx.session.get(Dag, dag_id)
        if dag is None:
            raise DagNotFound(dag_id)
        version = append_version(tx.session, dag.id, definition, published=False)
        payload = _queue_run(
            tx.session,
            dag,
            version,
            triggered_by,
            debug=True,
        )
        tx.commit()
        return payload


def append_version(
    session: Session,
    dag_id: int,
    definition: dict,
    *,
    published: bool,
) -> DagVersion:
    current = session.scalar(
        select(func.max(DagVersion.version)).where(DagVersion.dag_id == dag_id)
    )
    version = DagVersion(
        dag_id=dag_id,
        version=(current or 0) + 1,
        definition=definition,
        published=published,
    )
    session.add(version)
    session.flush()
    return version


def _trigger_locked(session: Session, dag_id: int, triggered_by: str) -> dict:
    dag = session.get(Dag, dag_id)
    if dag is None:
        raise DagNotFound(dag_id)
    version = _latest_published(session, dag.id)
    if version is None or is_empty_graph(version.definition):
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
    return _queue_run(session, dag, version, triggered_by, debug=False)


def _latest_published(session: Session, dag_id: int) -> DagVersion | None:
    return session.scalar(
        select(DagVersion)
        .where(DagVersion.dag_id == dag_id, DagVersion.published.is_(True))
        .order_by(DagVersion.version.desc(), DagVersion.id.desc())
        .limit(1)
    )


def _queue_run(
    session: Session,
    dag: Dag,
    version: DagVersion,
    triggered_by: str,
    *,
    debug: bool,
) -> dict:
    run = Run(
        dag_id=dag.id,
        dag_version_id=version.id,
        status=RunStatus.QUEUED,
        triggered_by=triggered_by,
        created_at=utcnow(),
        debug=debug,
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
    detail: dict[str, object] = {"dag_id": dag.id, "status": RunStatus.QUEUED.value}
    if debug:
        detail["debug"] = True
    append_audit(
        session,
        actor=triggered_by,
        action=TRIGGER,
        resource_type="run",
        resource_id=str(run.id),
        detail=detail,
    )
    return run_payload(run, load_attempts(session, run.id), version.definition)


def _active_holder(session: Session, dag_id: int) -> Run | None:
    return session.scalar(
        select(Run)
        .where(
            Run.dag_id == dag_id,
            Run.debug.is_(False),
            Run.status.in_(tuple(ACTIVE_STATUSES)),
        )
        .order_by(Run.id.asc())
        .limit(1)
    )
