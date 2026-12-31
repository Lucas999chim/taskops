"""Node-level execution: activation, claims, control lane, and finalizer.

The feature flag ``NODE_LEVEL_CONCURRENCY`` (default 1) decides which runs use
this package. A formal/scheduled run snapshots ``node_mode=1`` when it is
queued; debug, try-run, and dry-run stay on the sequential executor.

The implementation is split by responsibility into cohesive submodules:

* :mod:`.activation` - queue activation and malformed-run repair
* :mod:`.control` - inline ``start``/``branch``/``empty`` evaluation and pruning
* :mod:`.claiming` - executable claims and the global runtime counter
* :mod:`.execution` - child process groups, leases, and attempt watching
* :mod:`.transitions` - terminal transitions, retries, and XCom publishing
* :mod:`.finalizer` - stale recovery, run finalization, and cancellation
* :mod:`.common` - shared helpers and process-local active-attempt state

Every helper is re-exported here so existing imports and monkeypatches on
``app.services.node_executor`` keep their original module-lookup semantics.
"""

from __future__ import annotations

import time
from collections.abc import Callable

from app.config import get_settings
from app.services.heartbeat import current_worker_id
from app.services.reschedule import expire_due_timeouts, wake_due_reschedules

from ._lookup import facade
from .activation import _activation_run_cap, _fail_direct, activate_queued_node_run
from .claiming import (
    _ensure_counter_row,
    _is_executable_node,
    _next_owned_running,
    _next_ready_executable,
    _release_global_slot,
    _run_cap,
    _running_executable_count,
    _take_global_slot,
    claim_next_ready_executable_node,
    node_mode_work_pending,
    reconcile_runtime_counter,
    runnable_node_work_pending,
)
from .common import (
    _ACTIVE_ATTEMPTS,
    _ACTIVE_LOCK,
    _CONTROL,
    _aware_now,
    _current_attempts,
    _decisions,
    _decisions_from,
    _finalize_quietly,
    _naive,
    _ready_with_operator,
    _touch_run_progress,
    logger,
)
from .control import (
    _evaluate_control,
    _next_ready_of_class,
    _prune_after_python_branch,
    _prune_unreachable,
    evaluate_ready_control_nodes,
)
from .execution import (
    _ExecutionContext,
    _context_failure,
    _execute_claimed_node,
    _execute_in_child,
    _group_alive,
    _load_execution_context,
    _read_result,
    _spawn_node_runner,
    context_run_id,
    execute_claimed_node,
    terminate_process_group,
)
from .leasing import _aware, _refresh_lease, _run_status, _watch_attempt
from .pool import NodeSlotPool
from .finalizer import (
    _cleanup_terminal_node_runs,
    _decide,
    _stalled,
    _TERMINAL,
    cancel_node_mode_run,
    finalize_completed_node_runs,
    finalize_run_if_done,
    recover_stale_nodes,
)
from .transitions import (
    _apply_failure,
    _apply_skip,
    _cancel_pending,
    _fail_with_retry,
    _publish_success,
    _retry_limit,
    _terminal_attempt,
)

__all__ = [
    # activation
    "_activation_run_cap",
    "activate_queued_node_run",
    "_fail_direct",
    # control
    "evaluate_ready_control_nodes",
    "_next_ready_of_class",
    "_evaluate_control",
    "_prune_unreachable",
    "_prune_after_python_branch",
    # claiming
    "claim_next_ready_executable_node",
    "_next_ready_executable",
    "_is_executable_node",
    "_run_cap",
    "_ensure_counter_row",
    "_take_global_slot",
    "_release_global_slot",
    "reconcile_runtime_counter",
    "_running_executable_count",
    "node_mode_work_pending",
    "runnable_node_work_pending",
    "_next_owned_running",
    # execution
    "execute_claimed_node",
    "_execute_claimed_node",
    "_ExecutionContext",
    "context_run_id",
    "_context_failure",
    "_load_execution_context",
    "_execute_in_child",
    "_spawn_node_runner",
    "_read_result",
    "_watch_attempt",
    "_run_status",
    "_aware",
    "_refresh_lease",
    "terminate_process_group",
    "_group_alive",
    # transitions
    "_terminal_attempt",
    "_cancel_pending",
    "_retry_limit",
    "_fail_with_retry",
    "_apply_failure",
    "_apply_skip",
    "_publish_success",
    # finalizer
    "recover_stale_nodes",
    "finalize_run_if_done",
    "_decide",
    "_stalled",
    "finalize_completed_node_runs",
    "_cleanup_terminal_node_runs",
    "cancel_node_mode_run",
    # common
    "_aware_now",
    "_naive",
    "_touch_run_progress",
    "_finalize_quietly",
    "_ready_with_operator",
    "_current_attempts",
    "_decisions_from",
    "_decisions",
    "_ACTIVE_ATTEMPTS",
    "_ACTIVE_LOCK",
    "_CONTROL",
    "_TERMINAL",
    "wake_due_reschedules",
    "expire_due_timeouts",
    # tick and persistent pool
    "node_tick",
    "node_pool_tick",
    "NodeSlotPool",
]


def node_pool_tick(pool: NodeSlotPool, *, claim: bool = True) -> int | None:
    """One non-blocking node-mode pass for a persistent :class:`NodeSlotPool`.

    The pass sweeps due timeouts/reschedules, collects finished futures,
    evaluates ready control nodes, and (when ``claim`` is true) submits new
    nodes into free slots. It never waits for a node to finish, so the worker
    poll lane stays responsive while long operators run. The next poll reaps
    their futures and finalizes the runs they complete.
    """
    # A parked attempt can become due while sibling slots are still running.
    try:
        facade("expire_due_timeouts")()
    except Exception:
        logger.exception("reschedule timeout sweep failed")
    try:
        facade("wake_due_reschedules")()
    except Exception:
        logger.exception("reschedule wake sweep failed")
    pool.reap()
    try:
        facade("evaluate_ready_control_nodes")()
    except Exception:
        logger.exception("control lane failed")
    claimed = pool.fill() if claim else None
    # A run activated by the fill above can start with control nodes only;
    # evaluate them now so executable children can claim the next free slot.
    try:
        facade("evaluate_ready_control_nodes")()
    except Exception:
        logger.exception("control lane failed")
    if claim:
        again = pool.fill()
        if claimed is None:
            claimed = again
    try:
        facade("finalize_completed_node_runs")()
    except Exception:
        logger.exception("node run finalization failed")
    try:
        facade("reconcile_runtime_counter")()
    except Exception:
        logger.exception("runtime counter reconciliation failed")
    return claimed


# Backoff before re-checking runnable work that two empty fills could not
# claim because a competing worker or transaction briefly held the row lock.
_PENDING_WORK_RETRY_SECONDS = 0.05


def node_tick(
    worker_id: str | None = None,
    should_stop: Callable[[], bool] | None = None,
) -> int | None:
    """One blocking node-mode maintenance pass with ``WORKER_NODE_SLOTS`` slots.

    Activates queued node runs, evaluates ready control nodes inline, then
    keeps up to ``WORKER_NODE_SLOTS`` executable node groups running in
    parallel. A slot claims the next ready node (any run) when it frees, so
    independent nodes of one DAG overlap and a wide DAG cannot exceed the
    per-run or global cap. The call returns only after no ready or owned node
    is left, which keeps ``poll_once()`` without a pool and ``--once``
    deterministic. ``run_loop()`` uses :func:`node_pool_tick` instead so long
    nodes do not block the poll lane.

    ``worker_id`` is for tests that simulate more than one worker; production
    uses this process's identity. ``should_stop`` is checked before every new
    claim so a SIGTERM during a blocking drain never starts another node.
    """
    identity = current_worker_id() if worker_id is None else worker_id
    slots = max(1, int(get_settings().worker_node_slots))
    try:
        # A crashed worker can leave the advisory counter high; reconcile before
        # claiming so capacity is never permanently lost.
        facade("reconcile_runtime_counter")()
    except Exception:
        logger.exception("runtime counter reconciliation failed")
    # A parked attempt can become due while sibling slots are still running.
    try:
        facade("expire_due_timeouts")()
    except Exception:
        logger.exception("reschedule timeout sweep failed")
    try:
        facade("wake_due_reschedules")()
    except Exception:
        logger.exception("reschedule wake sweep failed")
    pool = NodeSlotPool(worker_id=identity, slots=slots, should_stop=should_stop)
    try:
        while True:
            try:
                facade("evaluate_ready_control_nodes")()
            except Exception:
                logger.exception("control lane failed")
            pool.reap()
            last_activated = pool.last_activated
            claimed = pool.fill()
            activated = pool.last_activated != last_activated
            if pool.in_flight == 0:
                # A fill can activate a run whose first nodes are control
                # nodes. Evaluate them and try once more before declaring the
                # lane drained.
                try:
                    facade("evaluate_ready_control_nodes")()
                except Exception:
                    logger.exception("control lane failed")
                again = pool.fill()
                activated = activated or pool.last_activated != last_activated
                if (
                    pool.in_flight == 0
                    and claimed is None
                    and again is None
                    and not activated
                ):
                    if should_stop is not None and should_stop():
                        break
                    try:
                        pending_work = facade("runnable_node_work_pending")()
                    except Exception:
                        logger.exception("pending node work check failed")
                        break
                    if not pending_work:
                        break
                    # Two empty fills can be transient SKIP LOCKED misses while
                    # a queued run or ready executable attempt still waits.
                    time.sleep(_PENDING_WORK_RETRY_SECONDS)
                continue
            # A short wait lets a due Wait wake while long nodes still hold
            # every slot; the normal case has no extra database work.
            pool.wait(1.0)
            try:
                facade("wake_due_reschedules")()
            except Exception:
                logger.exception("reschedule wake sweep failed")
    finally:
        pool.shutdown()
    try:
        facade("finalize_completed_node_runs")()
    except Exception:
        logger.exception("node run finalization failed")
    try:
        facade("reconcile_runtime_counter")()
    except Exception:
        logger.exception("runtime counter reconciliation failed")
    return pool.last_claimed or pool.last_activated
