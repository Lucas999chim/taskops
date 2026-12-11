"""Worker loop. Separate process, no Celery.

Each poll claims at most one queued run and moves it to running, then executes
``bash``, ``sql_execute``, ``ssh``, ``python``, ``timedelta``, and ``branch``
attempts in topological order. A branch node runs only the outgoing edge
labeled ``true`` or ``false`` that matches its comparison. A start node
succeeds immediately. A graph with no nodes fails instead of staying running.

The claim lock is ``app.services.job_claim``. It is not the API concurrency
trigger lock: this process does not return 409 and does not write
``trigger_rejected``.

Each poll also ticks published task schedules. A due fire queues one formal
run and is not a debug run or a dry-run. The tick is idempotent for a fire
that was already queued. There is no Celery scheduler.

Each poll also recovers running runs whose heartbeat is older than the
configured timeout. Those runs are marked failed; there is no automatic
requeue, so a node that already succeeded is not run again. Use Clear to pick
the nodes to retry.

Retention is separate from the poll: the worker sweeps expired
``attempt_xcom`` rows and attempt log files of finished runs once at startup
and at most once an hour after that. ``--sweep-retention`` runs one sweep and
exits. See ``app.services.retention``.
"""

from __future__ import annotations

import logging
import sys
import time

from app.config import get_settings
from app.database import init_db
from app.services.connection_gate import sweep_dead_slots
from app.services.execution import execute_claimed_run
from app.services.heartbeat import recover_stale_runs
from app.services.job_claim import claim_next_job
from app.services.node_executor import (
    node_mode_work_pending,
    node_tick,
    recover_stale_nodes,
)
from app.services.retention import sweep_retention
from app.services.run_files import sweep_idle_run_directories
from app.services.schedule import tick_schedules

logger = logging.getLogger("task_orchestrator.worker")

# While the loop runs, retention sweeps at most this often.
SWEEP_INTERVAL_SECONDS = 3600.0

# Last run-directory sweep (time.monotonic). The sweep walks the filesystem and
# asks the database for running runs, so it cannot change between two polls.
_run_directory_sweep_at = 0.0


def sweep_run_directories_if_due(now: float | None = None) -> bool:
    """Sweep idle run directories when ``RUN_DIRECTORY_SWEEP_SECONDS`` passed.

    The first call after a worker start always sweeps, which is also the
    startup cleanup. Setting the interval to 0 restores a sweep on every poll.
    """
    global _run_directory_sweep_at
    seconds = float(getattr(get_settings(), "run_directory_sweep_seconds", 60.0))
    moment = time.monotonic() if now is None else now
    if (
        seconds > 0
        and _run_directory_sweep_at
        and moment - _run_directory_sweep_at < seconds
    ):
        return False
    _run_directory_sweep_at = moment
    sweep_idle_run_directories()
    return True


def poll_once() -> int | None:
    """Claim and execute at most one unit of work.

    Schema creation and migrations belong to startup only. Running ``init_db``
    on every two-second poll takes AccessExclusiveLock on ``runs`` and
    ``attempts`` while the API inserts new runs, which can deadlock a trigger
    under load.
    """
    try:
        tick_schedules()
    except Exception:
        logger.exception("schedule tick failed")
    node_work: int | None = None
    # The flag decides only whether *new* formal runs snapshot node_mode=1.
    # Existing node-mode runs must drain even after it is turned back to 0.
    flag_on = get_settings().node_level_concurrency_enabled
    try:
        drain_nodes = flag_on or node_mode_work_pending()
    except Exception:
        # A database error here must not stop the legacy lane; the loop retries.
        logger.exception("could not check for pending node work")
        drain_nodes = flag_on
    if drain_nodes:
        try:
            recover_stale_nodes()
        except Exception:
            logger.exception("stale node lease sweep failed")
        try:
            node_work = node_tick()
        except Exception:
            # One malformed legacy node must never stop the legacy lane below
            # from claiming queued runs.
            logger.exception("node tick failed")
            node_work = None
    recover_stale_runs()
    try:
        sweep_dead_slots()
    except Exception:
        logger.exception("dead connection-slot sweep failed")
    sweep_run_directories_if_due()
    claimed = claim_next_job()
    if claimed is None:
        return node_work
    execute_claimed_run(claimed)
    return claimed


def sweep_retention_logged() -> dict:
    """One retention sweep; a failure is logged and never kills the loop.

    The caller ensures the schema exists; this function never runs DDL.
    """
    swept = sweep_retention()
    if swept["xcom_rows"] or swept["log_files"]:
        logger.info(
            "retention sweep removed %s xcom rows and %s log files",
            swept["xcom_rows"],
            swept["log_files"],
        )
    return swept


def run_loop() -> None:
    settings = get_settings()
    logger.info(
        "worker starting (poll=%ss, retry=%ss)",
        settings.worker_poll_interval_seconds,
        settings.worker_retry_seconds,
    )
    if settings.worker_stale_timeout_seconds <= settings.worker_heartbeat_interval_seconds:
        logger.warning(
            "WORKER_STALE_TIMEOUT_SECONDS (%s) should be greater than "
            "WORKER_HEARTBEAT_INTERVAL_SECONDS (%s)",
            settings.worker_stale_timeout_seconds,
            settings.worker_heartbeat_interval_seconds,
        )
    logger.info(
        "heartbeat every %ss; stale after %ss; stale runs always fail",
        settings.worker_heartbeat_interval_seconds,
        settings.worker_stale_timeout_seconds,
    )
    init_db()
    try:
        sweep_retention_logged()
    except Exception:
        logger.exception("retention sweep failed")
    next_sweep = time.monotonic() + SWEEP_INTERVAL_SECONDS
    while True:
        try:
            claimed = poll_once()
            if claimed is None:
                logger.info("no queued run to claim")
            else:
                logger.info("claimed run %s", claimed)
            if time.monotonic() >= next_sweep:
                try:
                    sweep_retention_logged()
                except Exception:
                    logger.exception("retention sweep failed")
                next_sweep = time.monotonic() + SWEEP_INTERVAL_SECONDS
            time.sleep(settings.worker_poll_interval_seconds)
        except Exception:
            logger.exception("worker loop failed; retrying")
            time.sleep(settings.worker_retry_seconds)


def main(argv: list[str] | None = None) -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    args = sys.argv[1:] if argv is None else argv
    try:
        if "--sweep-retention" in args:
            init_db()
            swept = sweep_retention_logged()
            logger.info(
                "retention sweep done: %s xcom rows, %s log files removed",
                swept["xcom_rows"],
                swept["log_files"],
            )
            return
        if "--once" in args:
            init_db()
            claimed = poll_once()
            if claimed is None:
                logger.info("no queued run to claim")
            else:
                logger.info("claimed run %s", claimed)
            return
        run_loop()
    except KeyboardInterrupt:
        logger.info("worker stopped")


if __name__ == "__main__":
    main()
