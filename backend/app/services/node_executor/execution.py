"""Running one claimed executable node in a child process group."""

from __future__ import annotations

import json
import logging
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

from sqlalchemy import select

from app.config import BACKEND_ROOT, get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.connection_gate import GATE_POLL_SECONDS, Busy, RunGate, targets_for
from app.services.graph import node_map
from app.services.heartbeat import current_worker_id
from app.services.lifecycle import as_attempt_status, as_status
from app.services.logs import append_log, attempt_log_file
from app.services.operators.log_text import (
    cancelled_message,
    connection_waiting_line,
    failed_message,
    skipped_message,
)
from app.services.operators.process_group import Budget, rlimit_preexec
from app.services.reschedule import (
    SensorStateTooLarge,
    parse_wake_at,
    park_running_attempt,
    remaining_timeout,
    timeout_target,
)
from app.services.timeouts import effective_timeout

from ._lookup import facade
from .common import _ACTIVE_ATTEMPTS, _ACTIVE_LOCK

logger = logging.getLogger("task_orchestrator.worker")


def execute_claimed_node(attempt_id: int, worker_id: str | None = None) -> str:
    """Run one claimed executable node in a child process group and finalize.

    The attempt id stays marked active for the duration so a concurrent worker
    tick in this process cannot adopt and run the same node twice.
    """
    with _ACTIVE_LOCK:
        _ACTIVE_ATTEMPTS.add(attempt_id)
    try:
        return facade("_execute_claimed_node")(attempt_id, worker_id)
    finally:
        with _ACTIVE_LOCK:
            _ACTIVE_ATTEMPTS.discard(attempt_id)


def _execute_claimed_node(attempt_id: int, worker_id: str | None = None) -> str:
    identity = current_worker_id() if worker_id is None else worker_id
    context = facade("_load_execution_context")(attempt_id, identity)
    if context is None:
        return "skipped"
    if isinstance(context, str):
        run_id = facade("context_run_id")(attempt_id)
        target, cause = facade("_context_failure")(attempt_id, context)
        facade("_terminal_attempt")(attempt_id, identity, target, cause)
        facade("_touch_run_progress")(run_id)
        facade("_finalize_quietly")(run_id)
        return target.value

    gate: RunGate | None = None
    # Node mode is per-attempt: several executable nodes of one run may hold a
    # seat at the same time. Passing attempt_id keeps sweep/close scoped to this
    # node and never deletes a sibling's held seat.
    targets = targets_for(context.node, dry_run=False)
    config = (
        context.node.get("config") if isinstance(context.node.get("config"), dict) else {}
    )
    timeout = effective_timeout(config)
    # The deadline counts from the attempt's first start, never from this wake.
    remaining = remaining_timeout(context.first_started_at, timeout)
    if timeout is not None and remaining is not None and remaining <= 0:
        target = timeout_target(config, context.sensor_state)
        if target is AttemptStatus.SKIPPED:
            append_log(
                context.log_path,
                skipped_message("timeout; deadline reached before wake"),
                level="INFO",
            )
            facade("_apply_skip")(attempt_id, identity, "timeout")
            facade("_touch_run_progress")(context.run_id)
            facade("_finalize_quietly")(context.run_id)
            return "skipped"
        append_log(
            context.log_path,
            failed_message("node", "timeout; deadline reached before wake"),
            level="ERROR",
        )
        facade("_terminal_attempt")(
            attempt_id,
            identity,
            RunStatus.FAILED,
            "timeout",
        )
        facade("_touch_run_progress")(context.run_id)
        facade("_finalize_quietly")(context.run_id)
        return "failed"
    deadline = (
        None if remaining is None else time.monotonic() + remaining
    )
    if targets:
        gate = RunGate(context.run_id, identity, attempt_id=attempt_id)
        noted = False
        while True:
            seat = gate.try_take(attempt_id, targets)
            if not isinstance(seat, Busy):
                break
            if not noted:
                noted = True
                blocked = seat.target or targets[0]
                append_log(
                    context.log_path,
                    connection_waiting_line(blocked.name, seat.in_use, seat.limit),
                    level="INFO",
                )
            if deadline is not None and time.monotonic() >= deadline:
                target = timeout_target(config, context.sensor_state)
                if target is AttemptStatus.SKIPPED:
                    append_log(
                        context.log_path,
                        skipped_message("timeout; soft_fail"),
                        level="INFO",
                    )
                    facade("_apply_skip")(attempt_id, identity, "timeout")
                    gate.give_back(attempt_id)
                    facade("_touch_run_progress")(context.run_id)
                    facade("_finalize_quietly")(context.run_id)
                    return "skipped"
                append_log(
                    context.log_path,
                    failed_message("node", "timeout; process group killed"),
                    level="ERROR",
                )
                facade("_terminal_attempt")(
                    attempt_id,
                    identity,
                    RunStatus.FAILED,
                    "timeout",
                )
                gate.give_back(attempt_id)
                facade("_touch_run_progress")(context.run_id)
                facade("_finalize_quietly")(context.run_id)
                return "failed"
            watch = facade("_watch_attempt")(context.run_id, attempt_id, identity)
            if watch is None:
                gate.give_back(attempt_id)
                return "lost_lease"
            if watch == "cancel":
                append_log(context.log_path, cancelled_message("node"), level="WARN")
                facade("_terminal_attempt")(attempt_id, identity, RunStatus.CANCELLED, "cancelled")
                gate.give_back(attempt_id)
                facade("_touch_run_progress")(context.run_id)
                facade("_finalize_quietly")(context.run_id)
                return "cancelled"
            facade("_refresh_lease")(attempt_id, identity)
            poll = min(
                GATE_POLL_SECONDS,
                max(get_settings().node_cancel_poll_ms / 1000.0, 0.05),
            )
            time.sleep(poll)

    try:
        result = facade("_execute_in_child")(
            attempt_id,
            identity,
            context,
            timeout=remaining,
            deadline=deadline,
        )
    finally:
        if gate is not None:
            gate.give_back(attempt_id)
    facade("_touch_run_progress")(context.run_id)
    facade("_finalize_quietly")(context.run_id)
    return result


def context_run_id(attempt_id: int) -> int:
    with get_session_factory()() as session:
        row = session.execute(select(Attempt.run_id).where(Attempt.id == attempt_id)).first()
    return int(row[0]) if row else 0


def _context_failure(attempt_id: int, cause: str) -> tuple[RunStatus, str]:
    with get_session_factory()() as session:
        run_id = session.scalar(select(Attempt.run_id).where(Attempt.id == attempt_id))
        status = (
            session.scalar(select(Run.status).where(Run.id == run_id))
            if run_id is not None
            else None
        )
    if status is not None and as_status(status) in (
        RunStatus.CANCELLED,
        RunStatus.FAILED,
    ):
        # The run was cancelled, or a sibling failed fast while this attempt was
        # claimed but before its operator started. A claimed sibling is part of
        # the fail-fast set: it ends cancelled, not failed, and releases its
        # global slot through the same terminal transition.
        return RunStatus.CANCELLED, "cancelled"
    return RunStatus.FAILED, cause


class _ExecutionContext:
    __slots__ = (
        "run_id",
        "dag_id",
        "node_id",
        "node",
        "definition",
        "dag_pass",
        "log_path",
        "first_started_at",
        "sensor_state",
    )

    def __init__(
        self,
        *,
        run_id: int,
        dag_id: int,
        node_id: str,
        node: dict,
        definition: object,
        dag_pass: bool,
        log_path: Path,
        first_started_at=None,
        sensor_state=None,
    ) -> None:
        self.run_id = run_id
        self.dag_id = dag_id
        self.node_id = node_id
        self.node = node
        self.definition = definition
        self.dag_pass = dag_pass
        self.log_path = log_path
        self.first_started_at = first_started_at
        self.sensor_state = sensor_state or {}


def _load_execution_context(attempt_id: int, identity: str) -> _ExecutionContext | str | None:
    with get_session_factory()() as session:
        attempt = session.get(Attempt, attempt_id)
        if (
            attempt is None
            or attempt.read_only
            or attempt.node_id is None
            or as_attempt_status(attempt.status) is not AttemptStatus.RUNNING
            or attempt.lease_owner != identity
        ):
            return None
        run = session.get(Run, attempt.run_id)
        if run is None or as_status(run.status) is not RunStatus.RUNNING or not run.node_mode:
            return "run_not_running"
        version = session.get(DagVersion, run.dag_version_id)
        dag = session.get(Dag, run.dag_id)
        if version is None or dag is None:
            return "missing_version"
        node = node_map(version.definition).get(attempt.node_id)
        if node is None:
            return "node_not_in_graph"
        return _ExecutionContext(
            run_id=run.id,
            dag_id=run.dag_id,
            node_id=attempt.node_id,
            node=node,
            definition=version.definition,
            dag_pass=bool(dag.pass_output_to_downstream),
            log_path=attempt_log_file(run.dag_id, run.id, attempt.id),
            first_started_at=attempt.first_started_at,
            sensor_state=dict(attempt.sensor_state or {}),
        )


def _execute_in_child(
    attempt_id: int,
    identity: str,
    context: _ExecutionContext,
    *,
    timeout: float | None,
    deadline: float | None,
) -> str:
    append_log(
        context.log_path,
        "no deadline" if timeout is None else f"deadline {timeout:g}s",
        level="INFO",
    )
    read_fd, write_fd = os.pipe()
    process: subprocess.Popen[bytes] | None = None
    try:
        process = facade("_spawn_node_runner")(attempt_id, write_fd)
    except OSError:
        os.close(write_fd)
        os.close(read_fd)
        append_log(context.log_path, "failed to start node runner", level="ERROR")
        return facade("_apply_failure")(attempt_id, identity, "operator_failed")
    finally:
        if process is not None:
            os.close(write_fd)

    override: tuple[RunStatus | AttemptStatus, str] | None = None
    settings = get_settings()
    started = time.monotonic()
    poll_seconds = max(settings.node_cancel_poll_ms / 1000.0, 0.05)
    heartbeat_interval = max(settings.node_heartbeat_interval_seconds, 1)
    next_heartbeat = started + heartbeat_interval
    lost_lease = False
    try:
        while True:
            code = process.poll()
            if code is not None:
                break
            now = time.monotonic()
            if deadline is not None and now >= deadline:
                facade("terminate_process_group")(
                    process.pid,
                    # A timed-out node holds its worker slot; never wait longer
                    # than one second for SIGTERM before SIGKILL.
                    min(settings.timeout_kill_grace_seconds, 1.0),
                    process=process,
                )
                target = timeout_target(
                    context.node.get("config")
                    if isinstance(context.node.get("config"), dict)
                    else {},
                    context.sensor_state,
                )
                if target is AttemptStatus.SKIPPED:
                    override = (AttemptStatus.SKIPPED, "timeout")
                    append_log(
                        context.log_path,
                        skipped_message("timeout; soft_fail"),
                        level="INFO",
                    )
                else:
                    override = (RunStatus.FAILED, "timeout")
                    append_log(
                        context.log_path,
                        failed_message("node", "timeout; process group killed"),
                        level="ERROR",
                    )
                break
            watch = facade("_watch_attempt")(context.run_id, attempt_id, identity)
            if watch is None:
                facade("terminate_process_group")(
                    process.pid,
                    settings.cancel_kill_grace_seconds,
                    process=process,
                )
                lost_lease = True
                break
            if watch == "cancel":
                facade("terminate_process_group")(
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
                facade("_refresh_lease")(attempt_id, identity)
                next_heartbeat = time.monotonic() + heartbeat_interval
            time.sleep(poll_seconds)
    except Exception:
        logger.exception("node monitor failed for attempt %s", attempt_id)
        if process.poll() is None:
            facade("terminate_process_group")(process.pid, 0, process=process)
        return facade("_apply_failure")(attempt_id, identity, "internal")
    finally:
        payload = facade("_read_result")(read_fd)

    if lost_lease:
        return "lost_lease"
    if override is not None:
        target, cause = override
        if target is AttemptStatus.SKIPPED:
            result = facade("_apply_skip")(attempt_id, identity, cause)
            if result == "cancelled":
                append_log(context.log_path, cancelled_message("node"), level="WARN")
            return result
        if target in (RunStatus.CANCELLED, AttemptStatus.CANCELLED):
            facade("_terminal_attempt")(attempt_id, identity, RunStatus.CANCELLED, cause)
            return "cancelled"
        return facade("_apply_failure")(attempt_id, identity, cause)

    if payload is None:
        append_log(context.log_path, "node runner returned no result", level="ERROR")
        return facade("_apply_failure")(attempt_id, identity, "operator_failed")
    status = payload.get("status")
    if status == "reschedule":
        wake_at = parse_wake_at(payload.get("wake_at"))
        sensor_state = payload.get("sensor_state")
        summary = payload.get("summary")
        if wake_at is None or not isinstance(sensor_state, dict):
            append_log(
                context.log_path,
                "reschedule result is missing wake_at or sensor_state",
                level="ERROR",
            )
            return facade("_apply_failure")(
                attempt_id, identity, "operator_failed", retryable=False
            )
        try:
            parked = park_running_attempt(
                attempt_id=attempt_id,
                identity=identity,
                wake_at=wake_at,
                operator_state=sensor_state,
                summary=summary if isinstance(summary, str) else "",
                log_path=context.log_path,
                soft_fail=payload.get("soft_fail") is True,
            )
        except SensorStateTooLarge as exc:
            append_log(context.log_path, str(exc), level="ERROR")
            return facade("_apply_failure")(
                attempt_id, identity, "sensor_state_limit", retryable=False
            )
        if parked == "parked":
            return "rescheduled"
        if parked == "cancelled":
            facade("_terminal_attempt")(
                attempt_id, identity, RunStatus.CANCELLED, "cancelled"
            )
            return "cancelled"
        return "lost_lease"
    if status == "success":
        # A finished node may still settle success when a user cancel arrived
        # while its result was being published. A fail-fast (the run is already
        # failed) is different: the sibling must end cancelled, never success.
        # A lost lease is still fatal.
        final = facade("_watch_attempt")(context.run_id, attempt_id, identity)
        if final is None:
            return "lost_lease"
        if facade("_run_status")(context.run_id) is RunStatus.FAILED:
            facade("_terminal_attempt")(attempt_id, identity, RunStatus.CANCELLED, "cancelled")
            return "cancelled"
        if not facade("_publish_success")(attempt_id, identity, context):
            return facade("_apply_failure")(attempt_id, identity, "operator_failed")
        # The run may be cancelled at this point; its queued attempts were
        # already cancelled in the cancel transaction, so no downstream node
        # can be claimed. The finished node keeps its success and XCom.
        if facade("_terminal_attempt")(
            attempt_id,
            identity,
            RunStatus.SUCCESS,
            None,
            selected_edge=payload.get("selected_edge"),
            selected_nodes=payload.get("selected_downstream"),
            allow_cancelled_run=True,
        ):
            append_log(context.log_path, "node succeeded", level="INFO")
            if (
                payload.get("selected_downstream") is not None
                or payload.get("selected_edge") in ("true", "false")
            ):
                # A Python Branch or SQL Branch decision prunes queued attempts
                # in the same slot, before the next claim pass can start an
                # unselected child. Control `branch` never reaches this module.
                facade("_prune_after_python_branch")(context.run_id, context.definition)
            return "success"
        # The success CAS can lose to a fail-fast that landed after the
        # ``_run_status`` check above. The lease is still ours, so settle the
        # sibling as cancelled and release its global slot now instead of
        # leaving it ``running`` until the lease TTL.
        if facade("_run_status")(context.run_id) is RunStatus.FAILED:
            if facade("_terminal_attempt")(
                attempt_id, identity, RunStatus.CANCELLED, "cancelled"
            ):
                append_log(context.log_path, cancelled_message("node"), level="WARN")
                return "cancelled"
        return "lost_lease"
    if status == "skipped":
        final = facade("_watch_attempt")(context.run_id, attempt_id, identity)
        if final is None:
            return "lost_lease"
        if final == "cancel" or facade("_run_status")(context.run_id) is RunStatus.FAILED:
            facade("_terminal_attempt")(
                attempt_id, identity, RunStatus.CANCELLED, "cancelled"
            )
            return "cancelled"
        message = payload.get("message")
        cause = (
            "timeout"
            if message == "timeout"
            else (
                payload.get("failure_cause")
                if isinstance(payload.get("failure_cause"), str)
                else None
            )
        )
        result = facade("_apply_skip")(attempt_id, identity, cause)
        if result == "cancelled":
            append_log(context.log_path, cancelled_message("node"), level="WARN")
        return result
    if status == "cancelled":
        facade("_terminal_attempt")(attempt_id, identity, RunStatus.CANCELLED, "cancelled")
        return "cancelled"
    cause = payload.get("failure_cause")
    final = facade("_watch_attempt")(context.run_id, attempt_id, identity)
    if final is None:
        return "lost_lease"
    if final == "cancel":
        facade("_terminal_attempt")(attempt_id, identity, RunStatus.CANCELLED, "cancelled")
        return "cancelled"
    return facade("_apply_failure")(
        attempt_id,
        identity,
        cause if isinstance(cause, str) and cause else "operator_failed",
        retryable=payload.get("retryable") is True,
    )


def _spawn_node_runner(attempt_id: int, result_fd: int) -> subprocess.Popen[bytes]:
    env = dict(os.environ)
    env["NODE_RUNNER_PROCESS_GROUP"] = "1"
    env["NODE_RESULT_FD"] = str(result_fd)
    root = str(BACKEND_ROOT)
    previous = env.get("PYTHONPATH")
    env["PYTHONPATH"] = root if not previous else root + os.pathsep + previous
    return subprocess.Popen(
        [sys.executable, "-m", "app.services.node_runner", str(attempt_id)],
        cwd=root,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        pass_fds=(result_fd,),
        preexec_fn=rlimit_preexec(Budget.start(None)),
    )


def _read_result(fd: int) -> dict | None:
    chunks: list[bytes] = []
    try:
        os.set_blocking(fd, False)
        while True:
            try:
                chunk = os.read(fd, 65536)
            except BlockingIOError:
                break
            except OSError:
                break
            if not chunk:
                break
            chunks.append(chunk)
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
    raw = b"".join(chunks).strip()
    if not raw:
        return None
    try:
        payload = json.loads(raw.decode("utf-8", errors="replace"))
    except (ValueError, TypeError):
        return None
    return payload if isinstance(payload, dict) else None



def terminate_process_group(
    pgid: int,
    grace_seconds: float,
    *,
    process: subprocess.Popen[bytes] | None = None,
) -> None:
    """SIGTERM the whole group, wait out the grace, then SIGKILL it.

    ``pgid`` is the node runner pid because it called ``start_new_session``.
    Operator children stay in that group in node mode, so the signal reaches
    bash/python/ssh descendants too.
    """
    try:
        os.killpg(pgid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass
    deadline = time.monotonic() + max(grace_seconds, 0)
    while time.monotonic() < deadline:
        # Reap an exited group leader so killpg(pgid, 0) does not count its
        # zombie as a live group member and wait out the whole grace period.
        if process is not None:
            process.poll()
        if not facade("_group_alive")(pgid):
            break
        time.sleep(0.05)
    try:
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    if process is not None:
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            logger.warning("node runner pid %s did not exit after SIGKILL", pgid)


def _group_alive(pgid: int) -> bool:
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True
