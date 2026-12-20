"""Debug attempt retention for one (task, node) pair.

Every ``Test this node`` click creates a fresh try-run. Unlike formal runs,
debug history is disposable: the Design drawer only needs the latest ten
attempts for the node it is testing. Creating an eleventh attempt prunes the
oldest finished run for the same ``(dag_id, try_node_id)`` together with its
attempts, XCom values, dependency rows, input files, log files, and the
unpublished snapshot version that no other run references.

A queued or running debug run is never pruned; the cap is enforced as soon as
enough of the older rows are terminal. Formal runs, full-task debug runs, and
dry-runs are outside this module.
"""

from __future__ import annotations

import shutil
from datetime import datetime

from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session

from app.database import allow_run_history_purge
from app.models.attempt import Attempt
from app.models.attempt_xcom import AttemptXcom
from app.models.connection_slot import ConnectionSlot
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.models.run_input_file import RunInputFile
from app.models.run_node_dep import RunNodeDep
from app.models.schedule_fire import ScheduleFire
from app.services.audit_log import DEBUG_PRUNE, append_audit
from app.services.logs import log_root
from app.services.run_files import remove_run_directory

# One node keeps this many debug attempts. Older finished rows are removed.
DEBUG_ATTEMPT_LIMIT = 10

_TERMINAL = (RunStatus.SUCCESS, RunStatus.FAILED, RunStatus.CANCELLED)


def prune_debug_attempts(
    session: Session,
    *,
    dag_id: int,
    node_id: str,
    actor: str,
    keep: int = DEBUG_ATTEMPT_LIMIT,
    now: datetime | None = None,
) -> dict:
    """Delete the oldest finished try-runs beyond ``keep`` for one node.

    The caller owns the transaction. Runs are ordered newest first by id, so
    the run that was just queued is always retained. An active run still
    counts toward the limit, but is skipped rather than deleted.
    """
    if keep < 1:
        raise ValueError("keep must be at least 1")
    rows = list(
        session.scalars(
            select(Run)
            .where(
                Run.dag_id == dag_id,
                Run.try_node_id == node_id,
                Run.debug.is_(True),
                Run.dry_run.is_(False),
            )
            .order_by(Run.id.desc())
        ).all()
    )
    pruned_runs: list[int] = []
    pruned_attempts = 0
    for run in rows[keep:]:
        if run.status not in _TERMINAL:
            continue
        pruned_attempts += _delete_run(session, run)
        pruned_runs.append(run.id)
    if pruned_runs:
        append_audit(
            session,
            actor=actor,
            action=DEBUG_PRUNE,
            resource_type="dag",
            resource_id=str(dag_id),
            detail={
                "node_id": node_id,
                "keep": keep,
                "pruned_run_ids": pruned_runs,
                "pruned_attempts": pruned_attempts,
            },
        )
    return {
        "pruned_run_ids": pruned_runs,
        "pruned_attempts": pruned_attempts,
    }


def _delete_run(session: Session, run: Run) -> int:
    """Remove one finished run and everything that hangs off it."""
    run_id = int(run.id)
    dag_id = int(run.dag_id)
    version_id = int(run.dag_version_id)
    attempt_ids = list(
        session.scalars(select(Attempt.id).where(Attempt.run_id == run_id)).all()
    )
    session.execute(delete(ConnectionSlot).where(ConnectionSlot.run_id == run_id))
    session.execute(delete(AttemptXcom).where(AttemptXcom.run_id == run_id))
    session.execute(delete(RunNodeDep).where(RunNodeDep.run_id == run_id))
    allow_run_history_purge(session)
    session.execute(delete(RunInputFile).where(RunInputFile.run_id == run_id))
    # Debug runs are never scheduled, but the foreign key still has to be
    # cleared on databases that reused an id for a schedule fire.
    session.execute(
        update(ScheduleFire)
        .where(ScheduleFire.run_id == run_id)
        .values(run_id=None)
    )
    session.execute(delete(Attempt).where(Attempt.run_id == run_id))
    session.execute(delete(Run).where(Run.id == run_id))
    session.flush()
    _drop_unused_snapshot(session, version_id)
    _remove_files(dag_id, run_id)
    return len(attempt_ids)


def _drop_unused_snapshot(session: Session, version_id: int) -> None:
    """Delete the unpublished version a pruned try-run created, when orphaned."""
    version = session.get(DagVersion, version_id)
    if version is None or version.published:
        return
    remaining = session.scalar(
        select(Run.id).where(Run.dag_version_id == version_id).limit(1)
    )
    if remaining is not None:
        return
    session.execute(delete(DagVersion).where(DagVersion.id == version_id))


def _remove_files(dag_id: int, run_id: int) -> None:
    """Best-effort cleanup of operator files and attempt logs."""
    remove_run_directory(dag_id, run_id)
    try:
        shutil.rmtree(log_root() / str(dag_id) / str(run_id))
    except OSError:
        # The log directory is already gone or unreadable. Row state is the
        # source of truth for history, so cleanup never fails a trigger.
        pass
