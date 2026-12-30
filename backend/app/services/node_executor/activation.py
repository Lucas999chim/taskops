"""Activation and repair of queued node-mode runs."""

from __future__ import annotations

import logging

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import immediate_transaction
from app.models.attempt import Attempt
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.audit_log import EXECUTE, RUN_COMPLETED, append_audit
from app.services.heartbeat import current_worker_id
from app.services.lifecycle import notify_failed_run, utcnow
from app.services.logs import bounded_error_summary
from app.services.node_runs import materialize_run_nodes

from ._lookup import facade

logger = logging.getLogger("task_orchestrator.worker")


def _activation_run_cap() -> int:
    """Per-run cap snapshot taken when a node-mode run is activated."""
    settings = get_settings()
    return max(
        1,
        min(settings.node_max_parallel_per_run, settings.node_max_parallel_global),
    )


def activate_queued_node_run(worker_id: str | None = None) -> int | None:
    """Move one queued node-mode run to running and materialize its graph.

    The run CAS is a direct update, not ``transition_run``: a Clear-reopened
    run already has queued node attempts, and ``transition_run`` would mark all
    of them running at once. The placeholder (if present) is the only attempt
    that follows the run into running.
    """
    identity = current_worker_id() if worker_id is None else worker_id
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        run = session.scalar(
            select(Run)
            .where(Run.status == RunStatus.QUEUED, Run.node_mode.is_(True))
            .order_by(Run.id.asc())
            .limit(1)
            .with_for_update(skip_locked=True)
        )
        if run is not None:
            version = session.get(DagVersion, run.dag_version_id)
            if version is None:
                facade("_fail_direct")(session, run, "missing_version")
                tx.commit()
                notify_failed_run(run.id, fallback_error="missing_version")
                return run.id
            now = facade("_aware_now")()
            result = session.execute(
                update(Run)
                .where(Run.id == run.id, Run.status == RunStatus.QUEUED)
                .values(
                    status=RunStatus.RUNNING,
                    started_at=utcnow(),
                    worker_id=identity,
                    heartbeat_at=utcnow(),
                    last_progress_at=now,
                    node_max_parallel=facade("_activation_run_cap")(),
                    requeue_count=0,
                )
            )
            if result.rowcount != 1:
                tx.rollback()
                return None
            session.execute(
                update(Attempt)
                .where(
                    Attempt.run_id == run.id,
                    Attempt.read_only.is_(False),
                    Attempt.node_id.is_(None),
                    Attempt.status == RunStatus.QUEUED,
                )
                .values(status=RunStatus.RUNNING)
            )
            session.expire_all()
            fresh = session.get(Run, run.id)
            try:
                materialize_run_nodes(session, fresh, version.definition)
            except Exception:
                logger.exception("could not materialize node run %s", run.id)
                facade("_fail_direct")(session, fresh, "malformed_definition")
                tx.commit()
                notify_failed_run(run.id, fallback_error="malformed_definition")
                return run.id
            tx.commit()
            return run.id

        # Repair a running run that lost its materialization step (worker died
        # between the CAS and the attempt inserts). Idempotent.
        run = session.scalar(
            select(Run)
            .where(Run.status == RunStatus.RUNNING, Run.node_mode.is_(True))
            .order_by(Run.id.asc())
            .with_for_update(skip_locked=True)
        )
        if run is None:
            tx.commit()
            return None
        has_nodes = session.scalar(
            select(func.count())
            .select_from(Attempt)
            .where(
                Attempt.run_id == run.id,
                Attempt.node_id.is_not(None),
                Attempt.read_only.is_(False),
            )
        )
        if not has_nodes:
            version = session.get(DagVersion, run.dag_version_id)
            if version is not None:
                materialize_run_nodes(session, run, version.definition)
                session.execute(
                    update(Run)
                    .where(Run.id == run.id)
                    .values(
                        last_progress_at=facade("_aware_now")(),
                        node_max_parallel=facade("_activation_run_cap")(),
                    )
                )
        tx.commit()
        return run.id if not has_nodes else None


def _fail_direct(session: Session, run: Run, cause: str) -> None:
    now = utcnow()
    result = session.execute(
        update(Run)
        .where(Run.id == run.id, Run.status == RunStatus.RUNNING)
        .values(status=RunStatus.FAILED, finished_at=now)
    )
    session.execute(
        update(Attempt)
        .where(Attempt.run_id == run.id, Attempt.read_only.is_(False))
        .values(
            status=RunStatus.FAILED,
            finished_at=now,
            error_summary=bounded_error_summary(cause),
        )
    )
    append_audit(
        session,
        actor="worker",
        action=EXECUTE,
        resource_type="run",
        resource_id=str(run.id),
        detail={"cause": cause, "status": RunStatus.FAILED.value},
    )
    if result.rowcount == 1:
        append_audit(
            session,
            actor="worker",
            action=RUN_COMPLETED,
            resource_type="run",
            resource_id=str(run.id),
            detail={
                "dag_id": run.dag_id,
                "from_status": RunStatus.RUNNING.value,
                "status": RunStatus.FAILED.value,
            },
        )
