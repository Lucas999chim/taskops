"""Worker job-claim lock.

Separate from the API ``concurrency`` trigger lock in ``app.services.trigger``.
Claim never returns HTTP 409, never writes ``trigger_rejected``, and does not
read ``Dag.concurrency``. The API already decided the run was allowed to exist.
This lock only moves one queued run to running so two workers cannot take it.
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.database import immediate_transaction
from app.errors import InvalidTransition
from app.models.run import Run, RunStatus
from app.services.lifecycle import transition_run


def claim_next_job() -> int | None:
    """Claim the oldest queued run. Returns its id, or None when the queue is empty."""
    with Session(bind=_peek_bind()) as session:
        queued = session.scalar(
            select(Run.id).where(Run.status == RunStatus.QUEUED).limit(1)
        )
    if queued is None:
        return None
    with immediate_transaction() as tx:
        run_id = _claim_locked(tx.session)
        tx.commit()
        return run_id


def _claim_locked(session: Session) -> int | None:
    run = session.scalar(
        select(Run)
        .where(Run.status == RunStatus.QUEUED)
        .order_by(Run.id.asc())
        .limit(1)
    )
    if run is None:
        return None
    try:
        updated = transition_run(session, run, RunStatus.RUNNING)
    except InvalidTransition:
        return None
    return updated.id


def _peek_bind():
    from app.database import get_engine

    return get_engine()
