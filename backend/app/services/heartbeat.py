"""Worker heartbeat and stale ``running`` recovery.

The queue stays in SQLite. There is no Celery and no Redis.

Claim writes ``worker_id`` and ``heartbeat_at``. While that worker executes the
run it refreshes ``heartbeat_at``. A running row whose heartbeat is missing or
older than ``WORKER_STALE_TIMEOUT_SECONDS`` is no longer owned:

- when ``WORKER_STALE_REQUEUE`` is on and ``requeue_count`` is still 0, the
  same run goes back to queued once and its writable attempts go back to queued
- otherwise the run is marked failed through ``transition_run``

That requeue is not ``transition_run`` (running → queued is not a normal edge)
and it is not Clear (Clear is a user action on a terminal run).
"""

from __future__ import annotations

import logging
import os
import socket
import threading
from datetime import datetime, timedelta, timezone

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_session_factory, immediate_transaction
from app.errors import InvalidTransition
from app.models.attempt import Attempt
from app.models.run import Run, RunStatus
from app.services.audit_log import STALE_FAILED, STALE_REQUEUE, append_audit
from app.services.lifecycle import as_status, transition_run, utcnow

logger = logging.getLogger("task_orchestrator.worker")

# The lock allows one automatic requeue. A second stale timeout fails the run.
_STALE_REQUEUE_LIMIT = 1


def current_worker_id() -> str:
    """Identity of this worker process. Stable until the process exits."""
    return f"{socket.gethostname()}:{os.getpid()}"


def record_heartbeat(run_id: int, worker_id: str | None) -> bool:
    """Refresh ``heartbeat_at`` while this worker still owns a running run.

    Returns False when the run is no longer running for this worker. A live
    worker treats that as "stop heartbeating", not as a license to keep writing.
    """
    now = utcnow()
    session = get_session_factory()()
    try:
        stmt = update(Run).where(Run.id == run_id, Run.status == RunStatus.RUNNING)
        if worker_id is None:
            stmt = stmt.where(Run.worker_id.is_(None))
        else:
            stmt = stmt.where(Run.worker_id == worker_id)
        result = session.execute(stmt.values(heartbeat_at=now))
        session.commit()
        return result.rowcount == 1
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


class Heartbeat:
    """Background refresh of ``heartbeat_at`` for one claimed run."""

    def __init__(self, run_id: int, worker_id: str | None) -> None:
        self._stop = threading.Event()
        interval = get_settings().worker_heartbeat_interval_seconds
        if interval <= 0:
            interval = 5.0
        self._thread = threading.Thread(
            target=self._loop,
            name=f"heartbeat-{run_id}",
            args=(run_id, worker_id, interval),
            daemon=True,
        )
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        self._thread.join(timeout=1)

    def _loop(self, run_id: int, worker_id: str | None, interval: float) -> None:
        while not self._stop.wait(interval):
            try:
                owned = record_heartbeat(run_id, worker_id)
            except Exception:
                logger.exception("heartbeat update failed for run %s", run_id)
                continue
            if not owned:
                return


def recover_stale_runs(*, actor: str = "worker") -> list[int]:
    """Fail or requeue running runs whose heartbeat has timed out.

    Called on API startup, worker startup, and each worker poll. A heartbeat
    that is still fresh is left running. Returns the run ids that changed.
    """
    settings = get_settings()
    timeout = settings.worker_stale_timeout_seconds
    if timeout < 0:
        timeout = 0
    cutoff = utcnow() - timedelta(seconds=timeout)
    requeue = bool(settings.worker_stale_requeue)
    with immediate_transaction() as tx:
        changed = _recover_locked(
            tx.session,
            cutoff=cutoff,
            requeue=requeue,
            actor=actor,
        )
        tx.commit()
        return changed


def _recover_locked(
    session: Session,
    *,
    cutoff: datetime,
    requeue: bool,
    actor: str,
) -> list[int]:
    run_ids = list(
        session.scalars(
            select(Run.id).where(Run.status == RunStatus.RUNNING).order_by(Run.id.asc())
        ).all()
    )
    changed: list[int] = []
    for run_id in run_ids:
        run = session.get(Run, run_id)
        if run is None or as_status(run.status) is not RunStatus.RUNNING:
            continue
        if not _is_stale(run.heartbeat_at, cutoff):
            continue
        if requeue and int(run.requeue_count or 0) < _STALE_REQUEUE_LIMIT:
            if _requeue(session, run, actor):
                changed.append(run_id)
            continue
        if _fail(session, run, actor):
            changed.append(run_id)
    return changed


def _is_stale(heartbeat_at: datetime | None, cutoff: datetime) -> bool:
    """Missing heartbeats are stale. Aware timestamps are compared as naive UTC."""
    if heartbeat_at is None:
        return True
    observed = heartbeat_at
    if observed.tzinfo is not None:
        observed = observed.astimezone(timezone.utc).replace(tzinfo=None)
    return observed < cutoff


def _requeue(session: Session, run: Run, actor: str) -> bool:
    run_id = run.id
    current = as_status(run.status)
    previous_worker = run.worker_id
    previous_heartbeat = run.heartbeat_at
    count = int(run.requeue_count or 0) + 1
    result = session.execute(
        update(Run)
        .where(Run.id == run_id, Run.status == current)
        .values(
            status=RunStatus.QUEUED,
            worker_id=None,
            heartbeat_at=None,
            started_at=None,
            finished_at=None,
            requeue_count=count,
        )
    )
    if result.rowcount != 1:
        return False
    session.execute(
        update(Attempt)
        .where(Attempt.run_id == run_id, Attempt.read_only.is_(False))
        .values(status=RunStatus.QUEUED)
    )
    append_audit(
        session,
        actor=actor,
        action=STALE_REQUEUE,
        resource_type="run",
        resource_id=str(run_id),
        detail={
            "cause": "stale_heartbeat",
            "worker_id": previous_worker,
            "heartbeat_at": _iso(previous_heartbeat),
            "requeue_count": count,
            "status": RunStatus.QUEUED.value,
        },
    )
    session.flush()
    session.expire_all()
    logger.info("stale run %s requeued (count=%s)", run_id, count)
    return True


def _fail(session: Session, run: Run, actor: str) -> bool:
    run_id = run.id
    current = as_status(run.status)
    previous_worker = run.worker_id
    previous_heartbeat = run.heartbeat_at
    requeues = int(run.requeue_count or 0)
    try:
        updated = transition_run(session, run, RunStatus.FAILED)
    except InvalidTransition as exc:
        if exc.lost_update:
            logger.info("stale run %s changed before it could be failed", run_id)
            return False
        session.expire_all()
        fresh = session.get(Run, run_id)
        if fresh is None or as_status(fresh.status) is not RunStatus.FAILED:
            logger.info("stale run %s changed before it could be failed", run_id)
            return False
        updated = fresh
    append_audit(
        session,
        actor=actor,
        action=STALE_FAILED,
        resource_type="run",
        resource_id=str(updated.id),
        detail={
            "cause": "stale_heartbeat",
            "worker_id": previous_worker,
            "heartbeat_at": _iso(previous_heartbeat),
            "requeue_count": requeues,
            "status": RunStatus.FAILED.value,
            "previous_status": current.value,
        },
    )
    logger.info("stale run %s marked failed", updated.id)
    return True


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.isoformat()
