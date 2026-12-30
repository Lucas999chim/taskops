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

Each poll also runs one bounded SLA warning sweep (``app.services.sla_alerts``)
for active formal runs whose task sets ``sla_seconds``. An alert never changes
the run status.

Retention is separate from the poll: the worker sweeps expired
``attempt_xcom`` rows and attempt log files of finished runs once at startup
and at most once an hour after that. ``--sweep-retention`` runs one sweep and
exits. See ``app.services.retention``.
"""

from __future__ import annotations

import logging
import os
import signal
import sys
import threading
import time

from app.config import (
    get_settings,
    log_insecure_cors_warning,
    validate_secret_key,
)
from app.database import init_db
from app.services.connection_gate import sweep_dead_slots
from app.services.execution import execute_claimed_run
from app.services.heartbeat import (
    current_worker_id,
    record_worker_heartbeat,
    recover_stale_runs,
)
from app.services.job_claim import claim_next_job
from app.services.node_executor import (
    NodeSlotPool,
    node_mode_work_pending,
    node_pool_tick,
    node_tick,
    recover_stale_nodes,
)
from app.services.retention import sweep_retention
from app.services.run_files import (
    sweep_idle_run_directories,
    sweep_orphan_staging_directories,
)
from app.services.schedule import tick_schedules
from app.services.sla_alerts import sweep_sla_alerts
from app.services.sql_driver import init_oracle_thick_mode_if_configured

logger = logging.getLogger("task_orchestrator.worker")

# While the loop runs, retention sweeps at most this often.
SWEEP_INTERVAL_SECONDS = 3600.0

# Last run-directory sweep (time.monotonic). The sweep walks the filesystem and
# asks the database for running runs, so it cannot change between two polls.
_run_directory_sweep_at = 0.0

# Set by SIGTERM/SIGINT. A poll still finishes what it already owns, but it
# never claims new work once this is set.
_stop_event = threading.Event()


def stop_requested() -> bool:
    """True once a shutdown signal asked this process to stop claiming work."""
    return _stop_event.is_set()


def _record_worker_heartbeat(pool: NodeSlotPool | None) -> None:
    """Upsert this worker's liveness row.

    A database hiccup must never stop the poll lane or the shutdown path, so
    the failure is logged and swallowed here rather than raised to the loop.
    """
    try:
        if pool is not None:
            active_slots, max_slots = pool.in_flight, pool.slots
        else:
            active_slots = 0
            max_slots = int(getattr(get_settings(), "worker_node_slots", 4))
        record_worker_heartbeat(
            current_worker_id(),
            active_slots=active_slots,
            max_slots=max_slots,
        )
    except Exception:
        logger.exception("worker heartbeat update failed")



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


def poll_once(pool: NodeSlotPool | None = None) -> int | None:
    """One poll with a liveness heartbeat on each side of it.

    The first write keeps the worker visible while a long legacy run blocks
    this poll; the second makes ``last_seen_at`` current when the poll returns.
    """
    _record_worker_heartbeat(pool)
    try:
        return _poll_once(pool)
    finally:
        _record_worker_heartbeat(pool)


def _poll_once(pool: NodeSlotPool | None = None) -> int | None:
    """Claim and execute at most one unit of work.

    With a :class:`NodeSlotPool` the node lane is non-blocking: the poll submits
    ready nodes into free slots and returns without waiting for them. Without a
    pool the legacy deterministic ``node_tick()`` drains every ready/owned node,
    which keeps ``--once`` and direct test calls unchanged.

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
        pending_nodes = node_mode_work_pending()
    except Exception:
        # A database error here must not stop the legacy lane; the loop retries.
        logger.exception("could not check for pending node work")
        pending_nodes = flag_on
    drain_nodes = flag_on or pending_nodes
    if stop_requested():
        # SIGTERM arrived between the schedule tick and the claim: do not pick
        # up new node work on the way out.
        logger.info("shutdown requested; skipping node claims")
        return None
    if drain_nodes:
        try:
            recover_stale_nodes()
        except Exception:
            logger.exception("stale node lease sweep failed")
        try:
            if pool is None:
                node_work = node_tick(should_stop=stop_requested)
            else:
                node_work = node_pool_tick(pool)
        except Exception:
            # One malformed legacy node must never stop the legacy lane below
            # from claiming queued runs.
            logger.exception("node tick failed")
            node_work = None
    elif pool is not None and pool.in_flight:
        # The flag or the run set changed while attempts are still draining.
        # Keep reaping their futures and finalizing them, but claim nothing.
        try:
            node_work = node_pool_tick(pool, claim=False)
        except Exception:
            logger.exception("node tick failed")
            node_work = None
    recover_stale_runs()
    try:
        sweep_dead_slots()
    except Exception:
        logger.exception("dead connection-slot sweep failed")
    sweep_run_directories_if_due()
    try:
        sweep_sla_alerts()
    except Exception:
        logger.exception("SLA alert sweep failed")
    # The legacy lane (debug/try-run/dry-run, which always stay sequential)
    # blocks until its run finishes. With a pool, never start it while node
    # work is queued or running, or the non-blocking poll lane would stall
    # again. Without a pool the blocking node_tick() has already drained the
    # node lane, so the legacy claim keeps its original semantics.
    if pool is not None and (pool.in_flight or pending_nodes):
        return node_work
    if stop_requested():
        # Same guard for the legacy lane: no fresh run after SIGTERM.
        return node_work
    claimed = claim_next_job()
    if claimed is None:
        return node_work
    execute_claimed_run(claimed, worker_process=True)
    return claimed


def sweep_retention_logged() -> dict:
    """One retention sweep; a failure is logged and never kills the loop.

    The caller ensures the schema exists; this function never runs DDL.
    """
    swept = sweep_retention()
    if swept["xcom_rows"] or swept["log_files"] or swept.get("deleted_runs"):
        logger.info(
            "retention sweep removed %s xcom rows, %s log files and %s runs",
            swept["xcom_rows"],
            swept["log_files"],
            swept.get("deleted_runs", 0),
        )
    return swept


def _install_shutdown_handlers(stop: threading.Event) -> dict[int, object]:
    """Turn SIGTERM/SIGINT into a stop flag instead of an abrupt exit."""

    def request_stop(signum: int, _frame: object) -> None:
        logger.info("received signal %s; stopping after the current poll", signum)
        stop.set()

    previous: dict[int, object] = {}
    for signum in (signal.SIGTERM, signal.SIGINT):
        try:
            previous[signum] = signal.getsignal(signum)
            signal.signal(signum, request_stop)
        except (ValueError, OSError):
            # Tests can run the loop outside the main thread; the caller then
            # drives the stop event directly.
            logger.debug("cannot install a handler for signal %s", signum)
    return previous


def _restore_shutdown_handlers(previous: dict[int, object]) -> None:
    for signum, handler in previous.items():
        try:
            signal.signal(signum, handler)  # type: ignore[arg-type]
        except (ValueError, OSError):
            pass


def run_loop() -> None:
    settings = get_settings()
    # The worker signs sessions as well; refuse to start a real deployment with
    # the development key before touching the database or claiming work.
    validate_secret_key(settings)
    log_insecure_cors_warning(settings)
    init_oracle_thick_mode_if_configured(settings)
    stop = _stop_event
    stop.clear()
    previous_handlers = _install_shutdown_handlers(stop)
    pool = NodeSlotPool(should_stop=stop_requested)
    logger.info(
        "worker starting (poll=%ss, retry=%ss, node slots=%s)",
        settings.worker_poll_interval_seconds,
        settings.worker_retry_seconds,
        pool.slots,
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
    if not settings.node_level_concurrency_enabled:
        logger.warning(
            "NODE_LEVEL_CONCURRENCY=0 (legacy sequential mode): cross-task "
            "sensors (external_task_sensor) require at least two live workers, "
            "or blocking waits will fail fast to avoid deadlock"
        )
    try:
        init_db()
        try:
            sweep_orphan_staging_directories()
        except Exception:
            logger.exception("orphan staging directory sweep failed")
        _record_worker_heartbeat(pool)
        try:
            sweep_retention_logged()
        except Exception:
            logger.exception("retention sweep failed")
        next_sweep = time.monotonic() + SWEEP_INTERVAL_SECONDS
        while not stop.is_set():
            try:
                claimed = poll_once(pool)
                if claimed is None:
                    logger.info("no queued run to claim")
                else:
                    logger.info("claimed run %s", claimed)
                if stop.is_set():
                    break
                if time.monotonic() >= next_sweep:
                    try:
                        sweep_retention_logged()
                    except Exception:
                        logger.exception("retention sweep failed")
                    next_sweep = time.monotonic() + SWEEP_INTERVAL_SECONDS
                stop.wait(settings.worker_poll_interval_seconds)
            except Exception:
                logger.exception("worker loop failed; retrying")
                stop.wait(settings.worker_retry_seconds)
    finally:
        drained = pool.close(settings.worker_shutdown_grace_seconds)
        try:
            record_worker_heartbeat(
                current_worker_id(),
                active_slots=0,
                max_slots=pool.slots,
            )
        except Exception:
            logger.warning("could not record the shutdown heartbeat", exc_info=True)
        _restore_shutdown_handlers(previous_handlers)
        if not drained:
            logger.error(
                "node slots did not finish within %ss; exiting so their "
                "leases expire for the next worker",
                settings.worker_shutdown_grace_seconds,
            )
            logging.shutdown()
            os._exit(1)


def main(argv: list[str] | None = None) -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    args = sys.argv[1:] if argv is None else argv
    # --once and --sweep-retention bypass run_loop(), so validate every CLI
    # entry point before init_db() or any database access.
    validate_secret_key(get_settings())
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
            init_oracle_thick_mode_if_configured(get_settings())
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
