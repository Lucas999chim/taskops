"""Phase 3 node-level execution: activation, claim, control lane, finalizer.

The feature flag ``NODE_LEVEL_CONCURRENCY`` (default 0) decides which runs use
this module. A formal/scheduled run snapshots ``node_mode=1`` when it is queued;
debug, try-run, and dry-run stay on the sequential executor.

Design boundaries for Phase 3:

* one executable node per run at a time (``node_max_parallel`` is clamped to 1);
* control nodes (``start``, ``branch``) are evaluated inline in a short
  transaction and never take a lease, a slot, a child process, or a timeout;
* executable nodes are claimed with a skippable row lock, written with a lease,
  and executed in a child process group that owns the operator tree;
* the API writes ``runs.status='cancelled'`` and ``cancel_requested_at``; the
  slot polls every ``NODE_CANCEL_POLL_MS`` and kills the group itself;
* a stale lease fails the node (no automatic requeue); the finalizer then
  advances the run;
* global caps, fail-fast of running siblings, retries, and multi-slot per-run
  parallelism are Phase 4 and deliberately absent here.
"""

from __future__ import annotations

import json
import logging
import os
import signal
import subprocess
import sys
import time
from collections.abc import Mapping
from datetime import datetime, timedelta, timezone
from pathlib import Path

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.config import BACKEND_ROOT, get_settings
from app.database import get_session_factory, immediate_transaction
from app.errors import InvalidTransition, RunNotFound
from app.models.attempt import Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.audit_log import EXECUTE, append_audit
from app.services.connection_gate import Busy, RunGate, target_for
from app.services.graph import (
    BRANCH_OPERATOR,
    START_OPERATOR,
    direct_parents,
    node_map,
    operator_map,
    ou…tx.rollback()
            return False
        session.expire_all()
        session.execute(
            update(Run).where(Run.id == run.id).values(last_progress_at=_aware_now())
        )
        if target is RunStatus.SUCCESS and selected_edge in {"true", "false"}:
            _prune_unreachable(session, run, definition)
        tx.commit()
        return True


def _prune_unreachable(session: Session, run: Run, definition: object) -> None:
    """Cancel queued attempts that the persisted branch decisions exclude."""
    decisions = _decisions(session, run.id, definition)
    reachable = reachable_node_ids(definition, decisions)
    if reachable is None:
        return
    current = _current_attempts(session, run.id)
    for node_id, attempt in current.items():
        if node_id in reachable:
            continue
        if as_status(attempt.status) is RunStatus.QUEUED:
            session.execute(
                update(Attempt)
                .where(
                    Attempt.id == attempt.id,
                    Attempt.read_only.is_(False),
                    Attempt.status == RunStatus.QUEUED,
                )
                .values(status=RunStatus.CANCELLED)
            )


# ---------------------------------------------------------------------------
# Executable claim
# ---------------------------------------------------------------------------


def claim_next_ready_executable_node(worker_id: str | None = None) -> int | None:
    """Claim one ready executable attempt, or return ``None``.

    The run row is locked first, matching the finalizer's lock order, then the
    attempt row is locked with ``SKIP LOCKED``. The per-run cap is fixed at 1 for
    Phase 3; two workers can never run two executable nodes of one run.
    """
    identity = current_worker_id() if worker_id is None else worker_id
    candidate = _next_ready_executable()
    if candidate is None:
        return None
    with immediate_transaction() as tx:
        session = tx.session
…interval = max(settings.node_heartbeat_interval_seconds, 1)
    next_heartbeat = started + heartbeat_interval
    lost_lease = False
    try:
        while True:
            code = process.poll()
            if code is not None:
                break
            now = time.monotonic()
            if deadline is not None and now >= deadline:
                terminate_process_group(
                    process.pid,
                    settings.timeout_kill_grace_seconds,
                    process=process,
                )
                override = (RunStatus.FAILED, "timeout")
                append_log(
                    context.log_path,
                    failed_message("node", "timeout; process group killed"),
                    level="ERROR",
                )
                break
            watch = _watch_attempt(context.run_id, attempt_id, identity)
            if watch is None:
                terminate_process_group(
                    process.pid,
                    settings.cancel_kill_grace_seconds,
                    process=process,
                )
                lost_lease = True
                break
            if watch == "cancel":
                terminate_process_group(
                    process.pid,
                    settings.cancel_kill_grace_seconds,
                    process=process,
                )
                override = (RunStatus.CANCELLED, "cancelled")
                append_log(
                    context.log_path,
                    cancelled_message("node"),
                    level="WARN",
                )
                break
            if time.monotonic() >= next_heartbeat:
                _refresh_lease(attempt_id, identity)
                next_heartbeat = time.monotonic() + heartbeat_interval
            time.sleep(poll_seconds)
    except Exception:
        logger.exception("node monitor failed for attempt %s", attempt_id)
        if process.poll() is None:
            terminate_process_group(proc…de-mode claims carry a lease. A legacy sequential
                # running attempt has no lease and must not be swept.
                Attempt.lease_owner.is_not(None),
            )
            .with_for_update(skip_locked=True)
        ).all()
        for attempt in rows:
            expiry = _aware(attempt.lease_expires_at)
            if expiry is not None and expiry > now:
                continue
            run = session.get(Run, attempt.run_id)
            if run is None:
                continue
            if as_status(run.status) is RunStatus.RUNNING:
                session.execute(
                    update(Attempt)
                    .where(Attempt.id == attempt.id, Attempt.status == RunStatus.RUNNING)
                    .values(
                        status=RunStatus.FAILED,
                        failure_cause="stale_lease",
                        lease_owner=None,
                        lease_expires_at=None,
                        heartbeat_at=None,
                    )
                )
                session.execute(
                    update(Run)
                    .where(Run.id == run.id)
                    .values(last_progress_at=now)
                )
                touched.add(run.id)
            elif as_status(run.status) is RunStatus.CANCELLED:
                session.execute(
                    update(Attempt)
                    .where(Attempt.id == attempt.id, Attempt.status == RunStatus.RUNNING)
                    .values(
                        status=RunStatus.CANCELLED,
                        failure_cause="cancelled",
                        lease_owner=None,
                        lease_expires_at=None,
                        heartbeat_at=None,
                    )
                )
            else:
                session.execute(
                    update(Attempt)
                    .where(Attempt.id == attempt.id, Attempt.status == RunStatus.RUNNING)
                    .values(
                      …e_claimed_node(attempt_id)
    finalize_completed_node_runs()
    if last is not None:
        return last
    return started


# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------


def _touch_run_progress(run_id: int) -> None:
    if not run_id:
        return
    with get_session_factory()() as session:
        session.execute(
            update(Run).where(Run.id == run_id).values(last_progress_at=_aware_now())
        )
        session.commit()


def _finalize_quietly(run_id: int) -> None:
    if not run_id:
        return
    try:
        finalize_run_if_done(run_id)
    except Exception:
        logger.exception("finalize failed for node run %s", run_id)


def _ready_with_operator(session: Session) -> list[tuple[int, str]]:
    """Ready attempt ids paired with their operator, oldest first."""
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
    result: list[tuple[int, str]] = []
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
 …