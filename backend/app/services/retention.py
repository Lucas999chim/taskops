"""Retention sweep for XCom rows and attempt log files.

Scope is exactly those two. Run and attempt history, audits, and everything
else are not cleaned here. Only finished runs (success, failed, cancelled)
are touched; a queued or running run is never cleaned. Each setting is days,
defaults to 30, and 0 keeps that side forever.

The worker sweeps once at startup and at most once an hour after that;
``python -m app.worker --sweep-retention`` runs one sweep and exits. Row
deletes go in batches of about 500 so one sweep cannot hold the write lock
for a full table. A sweep that removes only empty directories writes no
audit row; one that removes rows or log files writes a single
``retention_sweep`` audit with both cutoffs and counts.

Empty directories are pruned only below the log root and only when the run
they belong to has finished: a queued or running run's empty directory, and
one whose run id cannot be read or has no run row, stays. Dag-level
directories stay too.

After XCom rows expire, a Clear that re-runs only downstream nodes fails on
the missing key, and after a log file expires the run page still lists the
attempt but its log opens empty. Both are expected.
"""

from __future__ import annotations

import logging
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_session_factory, immediate_transaction
from app.models.attempt_xcom import AttemptXcom
from app.models.run import Run, RunStatus
from app.services.audit_log import RETENTION_SWEEP, append_audit
from app.services.lifecycle import as_status, utcnow
from app.services.logs import log_root

logger = logging.getLogger("task_orchestrator.worker")

# Rows deleted per batch, so one transaction stays short.
BATCH_ROWS = 500
# Only these run statuses may be cleaned.
FINISHED_STATUSES = (RunStatus.SUCCESS, RunStatus.FAILED, RunStatus.CANCELLED)
_LOG_NAME = re.compile(r"\A\d+\.log\Z")


def sweep_retention(*, actor: str = "worker", now: datetime | None = None) -> dict:
    """Delete expired XCom rows and attempt log files of finished runs.

    Returns the counts so callers can log them and tests can assert them.
    Idempotent: a second sweep with the same cutoffs finds nothing left.
    """
    settings = get_settings()
    xcom_days = settings.attempt_xcom_retention_days
    log_days = settings.attempt_log_retention_days
    moment = utcnow() if now is None else now
    xcom_cutoff = moment - timedelta(days=xcom_days) if xcom_days > 0 else None
    log_cutoff = moment - timedelta(days=log_days) if log_days > 0 else None
    xcom_rows = _delete_expired_xcom_rows(xcom_cutoff)
    session = get_session_factory()()
    try:
        log_files, log_dirs = _delete_expired_log_files(log_cutoff, session)
    finally:
        session.close()
    if xcom_rows or log_files:
        _append_sweep_audit(
            actor=actor,
            xcom_cutoff=xcom_cutoff,
            log_cutoff=log_cutoff,
            xcom_rows=xcom_rows,
            log_files=log_files,
            log_dirs=log_dirs,
        )
    return {
        "xcom_rows": xcom_rows,
        "log_files": log_files,
        "log_dirs_removed": log_dirs,
        "xcom_cutoff": xcom_cutoff,
        "log_cutoff": log_cutoff,
    }


def _delete_expired_xcom_rows(cutoff: datetime | None) -> int:
    """Delete finished runs' rows older than ``cutoff`` in short batches."""
    if cutoff is None:
        return 0
    deleted = 0
    while True:
        with immediate_transaction() as tx:
            ids = tx.session.scalars(
                select(AttemptXcom.id)
                .join(Run, Run.id == AttemptXcom.run_id)
                .where(Run.status.in_(FINISHED_STATUSES))
                .where(AttemptXcom.created_at < cutoff)
                .order_by(AttemptXcom.id.asc())
                .limit(BATCH_ROWS)
            ).all()
            if not ids:
                tx.commit()
                return deleted
            tx.session.execute(delete(AttemptXcom).where(AttemptXcom.id.in_(ids)))
            tx.commit()
            deleted += len(ids)


def _delete_expired_log_files(cutoff: datetime | None, session: Session) -> tuple[int, int]:
    """Delete finished runs' old log files, then empty directories.

    Only ``{attempt_id}.log`` files inside the log root are considered, and a
    directory whose name is not a run id, or whose run is missing or not
    finished, is left alone. Empty directories are removed only below the
    log root; the root itself always stays.
    """
    if cutoff is None:
        return 0, 0
    root = log_root()
    if not root.is_dir():
        return 0, 0
    removed = 0
    for dag_dir in sorted(root.iterdir()):
        if dag_dir.is_symlink() or not dag_dir.is_dir():
            continue
        for run_dir in sorted(dag_dir.iterdir()):
            if run_dir.is_symlink() or not run_dir.is_dir():
                continue
            if _finished_run(session, run_dir.name) is None:
                continue
            removed += _unlink_expired_logs(run_dir, cutoff)
    dirs = _prune_empty_dirs(root, session)
    return removed, dirs


def _finished_run(session: Session, name: str) -> Run | None:
    try:
        run_id = int(name)
    except ValueError:
        return None
    run = session.get(Run, run_id)
    if run is None or as_status(run.status) not in FINISHED_STATUSES:
        return None
    return run


def _unlink_expired_logs(run_dir: Path, cutoff: datetime) -> int:
    removed = 0
    for entry in sorted(run_dir.iterdir()):
        if entry.is_symlink() or not entry.is_file():
            continue
        if _LOG_NAME.fullmatch(entry.name) is None:
            continue
        try:
            modified = datetime.fromtimestamp(
                entry.stat().st_mtime, timezone.utc
            ).replace(tzinfo=None)
        except OSError:
            continue
        if modified >= cutoff:
            continue
        try:
            entry.unlink()
        except OSError:
            continue
        removed += 1
    return removed


def _prune_empty_dirs(root: Path, session: Session) -> int:
    """Remove empty directories that belong to a finished run.

    Only a directory under ``{dag}/{run}`` can belong to one run. The run id
    is the second path component: a queued or running run's directory is
    kept (the run dir itself and anything below), and so is one whose run id
    cannot be read or has no run row. Dag-level directories are not owned by
    one run and stay. The root itself always stays.

    ``os.walk`` lists a directory's entries before its children are pruned,
    so a parent emptied in this pass is only caught by the next one. The loop
    makes that converge; depth is three, so it stops quickly.
    """
    removed = 0
    while True:
        pass_removed = 0
        for current, dirs, files in os.walk(root, topdown=False):
            path = Path(current)
            if path == root or dirs or files:
                continue
            if not _owned_by_finished_run(session, path, root):
                continue
            try:
                path.rmdir()
                pass_removed += 1
            except OSError:
                continue
        removed += pass_removed
        if pass_removed == 0:
            return removed


def _owned_by_finished_run(session: Session, path: Path, root: Path) -> bool:
    """True only when ``path`` sits under a run that has already finished."""
    parts = path.relative_to(root).parts
    if len(parts) < 2:
        return False
    try:
        run_id = int(parts[1])
    except ValueError:
        return False
    run = session.get(Run, run_id)
    if run is None or as_status(run.status) not in FINISHED_STATUSES:
        return False
    return True


def _append_sweep_audit(
    *,
    actor: str,
    xcom_cutoff: datetime | None,
    log_cutoff: datetime | None,
    xcom_rows: int,
    log_files: int,
    log_dirs: int,
) -> None:
    with immediate_transaction() as tx:
        append_audit(
            tx.session,
            actor=actor,
            action=RETENTION_SWEEP,
            resource_type="retention",
            resource_id=None,
            detail={
                "xcom_cutoff": _iso(xcom_cutoff),
                "log_cutoff": _iso(log_cutoff),
                "xcom_rows_deleted": xcom_rows,
                "log_files_deleted": log_files,
                "log_dirs_removed": log_dirs,
            },
        )
        tx.commit()


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.isoformat()
