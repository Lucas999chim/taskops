"""Worker heartbeat and stale ``running`` recovery.

The queue stays in PostgreSQL. There is no Celery and no Redis.

Claim writes ``worker_id`` and ``heartbeat_at``. While that worker executes the
run it refreshes ``heartbeat_at``. A running row whose heartbeat is missing or
older than ``WORKER_STALE_TIMEOUT_SECONDS`` is no longer owned and is marked
failed through ``transition_run`` with ``cause=stale_heartbeat``. There is no
automatic requeue: a live node that already succeeded is not run again. Use
Clear to pick the nodes to retry.

``WORKER_STALE_REQUEUE`` is ignored. Old ``.env`` files that still set it keep
loading because unknown settings are ignored.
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
from app.models.run import Run, RunStatus
from app.services.audit_log import STALE_FAILED, append_audit
from app.services.lifecycle import as_status, transition_run, utcnow

logger = logging.getLogger("task_orchestrator.worker")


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
            stmt…