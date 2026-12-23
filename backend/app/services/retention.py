"""Retention sweep for XCom rows, attempt log files, and finished run history.

Scope is those three. Each setting is days, 0 keeps that side forever:
``ATTEMPT_XCOM_RETENTION_DAYS`` and ``ATTEMPT_LOG_RETENTION_DAYS`` default to
30; ``RUN_HISTORY_RETENTION_DAYS`` defaults to 0 so run history is kept until
opted in. Audits are never cleaned here; their own purge policy governs them.
Only finished runs (success, failed, cancelled) are touched; a queued or
running run is never cleaned.

The worker sweeps once at startup and at most once an hour after that;
``python -m app.worker --sweep-retention`` runs one sweep and exits. Row
deletes go in short batches so one sweep cannot hold the write lock for a
full table: about 500 XCom rows, and 200 runs with all of their child rows.
Deleting expired debug/try-run runs also removes the unpublished snapshot
``dag_versions`` rows they leave orphaned once no remaining run references
them and no task points at them as its active version. The same sweep also
removes pre-existing unpublished snapshot versions older than the run-history
cutoff that are no longer referenced by any run and are not pinned as a task's
active version, in bounded batches.
A sweep that removes only empty directories writes no audit row; one that
removes rows, log files, or runs writes a single ``retention_sweep`` audit
with every cutoff and count.

Empty directories are pruned only below the log root and only when the run
they belong to has finished: a queued or running run's empty directory, and
one whose run id cannot be read or has no run row, stays. Dag-level
directories stay too. When run history retention deletes a run, its whole
log directory and its shared run artifact directory are removed as well, so
no attempt logs or files remain. Artifacts of runs that are still kept are
never removed by this sweep.

After XCom rows expire, a Clear that re-runs only downstream nodes fails on
the missing key, and after a log file expires the run page still lists the
attempt but its log opens empty. Both are expected.
"""

from __future__ import annotations

import logging
import os
import re
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path

from sqlalchemy import delete, or_, select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import (
    allow_run_history_purge,
    get_session_factory,
    immediate_transaction,
)
from app.models.attempt import Attempt
from app.models.attempt_xcom import AttemptXcom
from app.models.connection_slot import ConnectionSlot
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.models.run_input_file import RunInputFile
from app.models.run_node_dep import RunNodeDep
from app.models.schedule_fire import ScheduleFire
from app.services.audit_log import RETENTION_SWEEP, append_audit
from app.services.lifecycle import as_status, utcnow
from app.services.logs import log_root
from app.services.run_files import remove_run_directory

logger = logging.getLogger("task_orchestrator.worker")

# Rows deleted per batch, so one transaction stays short.
BATCH_ROWS = 500
# Runs deleted per batch together with their child rows.
RUN_BATCH_ROWS = 200
# Unreferenced unpublished snapshots deleted per legacy orphan batch.
VERSION_BATCH_ROWS = 200
# Only these run statuses may be cleaned.
FINISHED_STATUSES = (RunStatus.SUCCESS, RunStatus.FAILED, RunStatus.CANCELLED)
_LOG_NAME = re.compile(r"\A\d+\.log\Z")


def sweep_retention(*, actor: str = "worker", now: datetime | None = None) -> dict:
    """Delete expired XCom rows, log files, and (when opted in) run history.

    Returns the counts so callers can log them and tests can assert them.
    Idempotent: a second sweep with the same cutoffs finds nothing left.
    """
    settings = get_settings()
    xcom_days = settings.attempt_xcom_retention_days
    log_days = settings.attempt_log_retention_days
    run_days = settings.run_history_retention_days
    moment = utcnow() if now is None else now
    xcom_cutoff = moment - timedelta(days=xcom_days) if xcom_days > 0 else None
    log_cutoff = moment - timedelta(days=log_days) if log_days > 0 else None
    run_cutoff = moment - timedelta(days=run_days) if run_days > 0 else None
    xcom_rows = _delete_expired_xcom_rows(xcom_cutoff)
    session = get_session_factory()()
    try:
        log_files, log_dirs = _delete_expired_log_files(log_cutoff, session)
    finally:
        session.close()
    deleted_runs, deleted_versions, deleted_run_dirs = _delete_expired_runs(run_cutoff)
    deleted_versions += _delete_legacy_orphan_versions(run_cutoff)
    if xcom_rows or log_files or deleted_runs or deleted_versions:
        _append_sweep_audit(
            actor=actor,
            xcom_cutoff=xcom_cutoff,
            log_cutoff=log_cutoff,
            run_cutoff=run_cutoff,
            xcom_rows=xcom_rows,
            log_files=log_files,
            log_dirs=log_dirs,
            deleted_runs=deleted_runs,
            deleted_dag_versions=deleted_versions,
            run_dirs=deleted_run_dirs,
        )
    return {
        "xcom_rows": xcom_rows,
        "log_files": log_files,
        "log_dirs_removed": log_dirs,
        "deleted_runs": deleted_runs,
        "deleted_dag_versions": deleted_versions,
        "run_dirs_removed": deleted_run_dirs,
        "xcom_cutoff": xcom_cutoff,
        "log_cutoff": log_cutoff,
        "run_history_cutoff": run_cutoff,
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


def _delete_expired_runs(cutoff: datetime | None) -> tuple[int, int, int]:
    """Delete finished runs older than ``cutoff`` in bounded batches.

    Only success, failed, or cancelled runs that have a finished_at older
    than the cutoff are selected. Child rows are removed before the run row
    so every foreign key stays satisfied: connection slots, XCom rows,
    dependency rows, input files, and schedule fires, then attempts and the
    run itself. Unpublished snapshot versions orphaned by the deleted runs
    are removed in the same transaction. Each batch commits before its log
    and run artifact directories are removed. Returns
    ``(deleted_runs, deleted_dag_versions, removed_run_directories)``.
    """
    if cutoff is None:
        return 0, 0, 0
    deleted = 0
    deleted_versions = 0
    deleted_run_dirs = 0
    while True:
        with immediate_transaction() as tx:
            rows = tx.session.execute(
                select(Run.id, Run.dag_id, Run.dag_version_id)
                .where(Run.status.in_(FINISHED_STATUSES))
                .where(Run.finished_at.is_not(None))
                .where(Run.finished_at < cutoff)
                .order_by(Run.finished_at.asc(), Run.id.asc())
                .limit(RUN_BATCH_ROWS)
            ).all()
            if not rows:
                tx.commit()
                return deleted, deleted_versions, deleted_run_dirs
            run_ids = [int(row.id) for row in rows]
            version_ids = sorted({int(row.dag_version_id) for row in rows})
            pairs = [(int(row.dag_id), int(row.id)) for row in rows]
            _delete_run_children(tx.session, run_ids)
            result = tx.session.execute(delete(Run).where(Run.id.in_(run_ids)))
            deleted += int(result.rowcount or 0)
            deleted_versions += _delete_orphan_debug_versions(
                tx.session, version_ids
            )
            tx.commit()
        for dag_id, run_id in pairs:
            _remove_run_log_directory(dag_id, run_id)
            if remove_run_directory(dag_id, run_id):
                deleted_run_dirs += 1


def _delete_orphan_debug_versions(session: Session, version_ids: list[int]) -> int:
    """Remove unpublished snapshot versions left with no run and no active pointer."""
    if not version_ids:
        return 0
    active_ids = select(Dag.active_version_id).where(Dag.active_version_id.is_not(None))
    referenced_ids = select(Run.dag_version_id).where(
        Run.dag_version_id.in_(version_ids)
    )
    result = session.execute(
        delete(DagVersion).where(
            DagVersion.id.in_(version_ids),
            DagVersion.published.is_(False),
            DagVersion.id.not_in(active_ids),
            DagVersion.id.not_in(referenced_ids),
        )
    )
    return int(result.rowcount or 0)


def _delete_legacy_orphan_versions(cutoff: datetime | None) -> int:
    """Remove old pre-existing unreferenced unpublished snapshots in batches.

    Run-history retention used to clean only snapshots orphaned by the runs it
    deleted in the same pass, so debug/try-run snapshots that were already
    orphaned before retention was enabled survived forever. Candidates must be
    unpublished, older than ``cutoff``, not pinned by any task's
    ``active_version_id``, and not referenced by any remaining run (whatever
    its status).
    """
    if cutoff is None:
        return 0
    deleted = 0
    while True:
        with immediate_transaction() as tx:
            active_ids = select(Dag.active_version_id).where(
                Dag.active_version_id.is_not(None)
            )
            referenced_ids = select(Run.dag_version_id)
            ids = list(
                tx.session.scalars(
                    select(DagVersion.id)
                    .where(
                        DagVersion.published.is_(False),
                        DagVersion.created_at < cutoff,
                        DagVersion.id.not_in(active_ids),
                        DagVersion.id.not_in(referenced_ids),
                    )
                    .order_by(DagVersion.id.asc())
                    .limit(VERSION_BATCH_ROWS)
                ).all()
            )
            if not ids:
                tx.commit()
                return deleted
            result = tx.session.execute(
                delete(DagVersion).where(
                    DagVersion.id.in_(ids),
                    DagVersion.published.is_(False),
                    DagVersion.created_at < cutoff,
                    DagVersion.id.not_in(active_ids),
                    DagVersion.id.not_in(referenced_ids),
                )
            )
            removed = int(result.rowcount or 0)
            tx.commit()
        deleted += removed
        if removed == 0 or len(ids) < VERSION_BATCH_ROWS:
            return deleted


def _delete_run_children(session: Session, run_ids: list[int]) -> None:
    """Delete every row that references the runs before the runs themselves."""
    attempt_ids = select(Attempt.id).where(Attempt.run_id.in_(run_ids))
    session.execute(
        delete(ConnectionSlot).where(
            or_(
                ConnectionSlot.run_id.in_(run_ids),
                ConnectionSlot.attempt_id.in_(attempt_ids),
            )
        )
    )
    session.execute(
        delete(AttemptXcom).where(
            or_(
                AttemptXcom.run_id.in_(run_ids),
                AttemptXcom.attempt_id.in_(attempt_ids),
            )
        )
    )
    session.execute(delete(RunNodeDep).where(RunNodeDep.run_id.in_(run_ids)))
    allow_run_history_purge(session)
    session.execute(delete(RunInputFile).where(RunInputFile.run_id.in_(run_ids)))
    session.execute(delete(ScheduleFire).where(ScheduleFire.run_id.in_(run_ids)))
    session.execute(delete(Attempt).where(Attempt.run_id.in_(run_ids)))


def _remove_run_log_directory(dag_id: int, run_id: int) -> None:
    """Best-effort removal of one deleted run's log directory."""
    path = log_root() / str(dag_id) / str(run_id)
    try:
        if path.is_symlink():
            path.unlink(missing_ok=True)
            return
        if path.exists():
            shutil.rmtree(path)
    except OSError:
        logger.warning("could not remove log directory %s/%s", dag_id, run_id)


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
    run_cutoff: datetime | None,
    xcom_rows: int,
    log_files: int,
    log_dirs: int,
    deleted_runs: int,
    deleted_dag_versions: int,
    run_dirs: int,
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
                "run_history_cutoff": _iso(run_cutoff),
                "xcom_rows_deleted": xcom_rows,
                "log_files_deleted": log_files,
                "log_dirs_removed": log_dirs,
                "deleted_runs": deleted_runs,
                "dag_versions_deleted": deleted_dag_versions,
                "run_dirs_removed": run_dirs,
            },
        )
        tx.commit()


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.isoformat()
