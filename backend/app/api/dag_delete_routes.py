"""Task deletion, kept separate to preserve the historical route order."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import (
    Int4Id,
    current_actor,
)
from app.database import get_db
from app.models.dag_version import DagVersion
from app.models.run import Run
from app.models.schedule_fire import ScheduleFire
from app.services.access import (
    require_task_perm,
)
from app.services.audit_log import append_audit

router = APIRouter()


@router.delete("/dags/{dag_id}", status_code=204)
def delete_dag(dag_id: Int4Id, request: Request, session: Session = Depends(get_db)) -> None:
    """Delete an empty task. A task with runs is kept for history."""
    actor = current_actor(request)
    dag, _permissions = require_task_perm(session, actor, dag_id, "task.delete")
    run_count = session.scalar(
        select(func.count()).select_from(Run).where(Run.dag_id == dag_id)
    )
    if run_count:
        raise HTTPException(
            status_code=409,
            detail="task has runs and cannot be deleted",
        )
    from sqlalchemy import delete

    from app.models.design_lock import DesignLock

    # Schedule fire rows reference the task even when no run was queued, so
    # they must go first or PostgreSQL raises a ForeignKeyViolation and the
    # delete becomes a 500.
    session.execute(delete(ScheduleFire).where(ScheduleFire.dag_id == dag_id))
    session.execute(delete(DesignLock).where(DesignLock.dag_id == dag_id))
    session.execute(delete(DagVersion).where(DagVersion.dag_id == dag_id))
    session.delete(dag)
    append_audit(
        session,
        actor=actor.username,
        action="task_deleted",
        resource_type="dag",
        resource_id=str(dag_id),
        detail={"name": dag.name},
    )


    session.commit()
