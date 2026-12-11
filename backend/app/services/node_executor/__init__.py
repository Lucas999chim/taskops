"""Node-level execution: activation, claims, control lane, and finalizer.

The feature flag ``NODE_LEVEL_CONCURRENCY`` (default 0) decides which runs use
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

from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait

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
    # tick
    "node_tick",
]


def node_tick(worker_id: str | None = None) -> int | None:
    """One node-mode maintenance pass with ``WORKER_NODE_SLOTS`` slots.

    Activates queued node runs, evaluates ready control nodes inline, then
    keeps up to ``WORKER_NODE_SLOTS`` executable node groups running in
    parallel. A slot claims the next ready node (any run) when it frees, so
    independent nodes of one DAG overlap and a wide DAG cannot exceed the
    per-run or global cap. The call returns after no ready or owned node is
    left, which keeps ``poll_once`` and ``--once`` deterministic; the long
    operator itself still blocks this worker's later polls, exactly as a
    saturated slot pool does in the ADR.

    ``worker_id`` is for tests that simulate more than one worker; production
    uses this process's identity.
    """
    identity = current_worker_id() if worker_id is None else worker_id
    slots = max(1, int(get_settings().worker_node_slots))
    try:
        # A crashed worker can leave the advisory counter high; reconcile before
        # claiming so capacity is never permanently lost.
        facade("reconcile_runtime_counter")()
    except Exception:
        logger.exception("runtime counter reconciliation failed")
    started: int | None = None
    for _ in range(slots):
        activated = facade("activate_queued_node_run")(identity)
        if activated is None:
            break
        if started is None:
            started = activated
    last: int | None = started
    attempted: set[int] = set()
    pending: set[Future[str]] = set()
    # A parked attempt can become due while sibling slots are still running.
    try:
        facade("expire_due_timeouts")()
    except Exception:
        logger.exception("reschedule timeout sweep failed")
    try:
        facade("wake_due_reschedules")()
    except Exception:
        logger.exception("reschedule wake sweep failed")
    with ThreadPoolExecutor(
        max_workers=slots,
        thread_name_prefix="node-slot",
    ) as executor:
        while True:
            try:
                facade("evaluate_ready_control_nodes")()
            except Exception:
                logger.exception("control lane failed")
            while len(pending) < slots:
                attempt_id = facade("_next_owned_running")(attempted, identity)
                if attempt_id is None:
                    attempt_id = facade("claim_next_ready_executable_node")(identity)
                if attempt_id is None:
                    break
                attempted.add(attempt_id)
                last = attempt_id
                pending.add(executor.submit(execute_claimed_node, attempt_id, identity))
            if not pending:
                break
            # A short wait lets a due Wait wake while long nodes still hold
            # every slot; the normal case has no extra database work.
            done, pending = wait(pending, timeout=1.0, return_when=FIRST_COMPLETED)
            try:
                facade("wake_due_reschedules")()
            except Exception:
                logger.exception("reschedule wake sweep failed")
            for future in done:
                try:
                    future.result()
                except Exception:
                    logger.exception("node slot failed")
            try:
                facade("evaluate_ready_control_nodes")()
            except Exception:
                logger.exception("control lane failed")
    try:
        facade("finalize_completed_node_runs")()
    except Exception:
        logger.exception("node run finalization failed")
    try:
        facade("reconcile_runtime_counter")()
    except Exception:
        logger.exception("runtime counter reconciliation failed")
    return last
