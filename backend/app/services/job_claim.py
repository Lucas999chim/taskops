"""Worker job-claim lock.

Separate from the API ``concurrency`` trigger lock in ``app.services.trigger``.
Claim never returns HTTP 409, never writes ``trigger_rejected``, and does not
read ``Dag.concurrency``. The API already decided the run was allowed to exist.
This lock only moves one queued run to running so two workers cannot take it.

The same transaction stores ``worker_id`` and ``heartbeat_at``. Stale recovery
lives in ``app.services.heartbeat`` and is not part of this lock.
"""

from __future__ import annotations

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.database import get_engine, immediate_transaction
from app.errors import InvalidTransition
from app.models.run import Run, RunStatus
from app.services.heartbeat import current_worker_id
from app.services.lifecycle import as_status, transition_run, utcnow


def claim_queued_run(run_id: int, worker_id: str | None = None) -> int | None:
    """Claim one queued run by id. None when that run is missing or not queued.

    Design debug and dry-run use this so they start without taking an older
    formal run that is still waiting for the worker.
    """
    identity = current_worker_id() if worker_id is None else worker_id
    with immediate_transaction() as tx:
        run = tx.session.get(Run, run_id)
        if run is None or as_status(run.status) is not RunStatus.QUEUED:
            return None
        try:
            updated = transition_run(tx.session, run, RunStatus.RUNNING)
        except InvalidTransition:
            return None
        result = tx.session.execute(
            update(Run)
            .where(Run.id == updated.id, Run.status == RunStatus.RUNNING)
            .values(worker_id=identity, heartbeat_at=utcnow())
        )
        if result.rowcount != 1:
            raise InvalidTransition(RunStatus.QUEUED, RunStatus.RUNNING, lost_update=True)
        tx.session.flush()
        tx.commit()
        return updated.id


def claim_next_job(worker_id: st…