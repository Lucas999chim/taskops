"""Execute attempts for a run the worker already claimed.

Claim (queued → running) stays in ``app.services.job_claim``. This module runs
the writable node attempts in topological order and finishes the run with
``transition_run``. A background heartbeat refreshes ``heartbeat_at`` for the
claiming worker. If that worker loses the run, it stops without cancelling
attempts unless the run itself is ``cancelled``.

``pass_output_to_downstream`` defaults to false. When the dag flag or the
node flag is true, a successful node publishes ``XCOM {json}`` lines from its
attempt log as a key/value dict for this run. The values are stored in
``attempt_xcom`` for the run, so a later Clear that re-runs only downstream
nodes can still read them. A direct child reads one key with
``{{ xcom.<node_id>.<key> }}`` in ``command``, ``code``, or ``sql``.
Stdout is not copied into env or stdin. Clear does not read the flag.

Every executable operator runs through the catalog. An id with no binding
fails and does not open a SQL connection. Python is inline source only. ssh
uses a host launch from ``app.services.credentials`` and does not read the
plaintext secret. timedelta waits for ``config.seconds`` in its own process
group. branch compares one upstream pass_output field with a literal and then
runs only the matching ``true`` or ``false`` edge. A ``start`` or ``empty``
node succeeds immediately, and a ``start`` with no upstream runs before the
other roots. A graph with no nodes fails instead of staying running.

A dry-run uses the same order and only checks config and connection
resolution. It does not start bash, python, ssh, sql, or timedelta.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Never

from app.database import get_session_factory, immediate_transaction
from app.errors import InvalidTransition, RunNotFound
from app.models.attempt import LOG_PATH_TEMPLATE, Attempt, AttemptStatus
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.audit_log import EXECUTE, RUN_COMPLETED, append_audit
from app.services.cancel_watch import CancelWatch
from app.services.connection_scope import (
    node_connection_scope_error,
    run_connection_team_ids,
)
from app.services.heartbeat import Heartbeat, record_heartbeat
from app.services.cascade import TraversalError, plan_clear_nodes
from app.services.connection_gate import (
    GATE_POLL_SECONDS,
    Busy,
    RunGate,
    Seat,
    targets_for,
)
from app.services.dry_run import check_node, graph_reason
from app.services.graph import (
    START_OPERATOR,
    direct_downstream,
    direct_parents,
    node_map,
    outgoing_labels,
    reachable_node_ids,
    skip_reason,
    start_node_id,
)
from app.services.lifecycle import (
    as_status,
    load_attempts,
    notify_failed_run,
    set_attempt_status,
    status_value,
    transition_run,
)
from app.services.logs import (
    append_log,
    attempt_error_summary,
    attempt_log_file,
    bounded_error_summary,
)
from app.services.node_runs import materialize_run_node_deps, materialize_run_nodes
from app.services.run_files import run_dir_path
from app.services.timeouts import effective_timeout
from app.services.run_inputs import open_scope, task_local_variables
from app.services.retry_policy import compute_retry_delay_seconds, node_retry_limit
from app.services.trigger_rules import cancelled_by_rule, evaluate, trigger_rule_of
from app.services.operators.binding import AttemptCtx
from app.services.operators.catalog import expand_sites, run_operator
from app.services.operators.log_text import (
    connection_seat_line,
    connection_waiting_line,
    refused,
    started_message,
)
from app.services.operators.types import OperatorOutcome
from app.services.secrets import CredentialError
from app.services.xcom import (
    TemplateError,
    TemplateScope,
    XcomError,
    parse_xcom_log,
    parse_xcom_typed,
    render_templates,
)
from app.services.xcom_store import load_run_xcom, store_attempt_xcom

logger = logging.getLogger("task_orchestrator.worker")


@dataclass(frozen=True)
class _NodeAttempt:
    id: int
    node_id: str
    retry_index: int = 0
    wait_seconds: int = 0


def execute_claimed_run(run_id: int, *, worker_process: bool = False) -> str:
    """Run operators for a claimed run. Returns the status after this call.

    ``worker_process`` marks a call from the worker loop. Only that path
    refreshes ``worker_heartbeats`` while a long legacy run blocks the poll
    lane; an API on-demand debug or try-run must not create a worker liveness
    row for the API process.
    """
    try:
        return _execute(run_id, worker_process=worker_process)
    except Exception:
        logger.exception("execution failed for run %s", run_id)
        _fail_quietly(run_id)
        raise


def _execute(run_id: int, *, worker_process: bool = False) -> str:
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        if run is None:
            raise RunNotFound(run_id)
        if as_status(run.status) is not RunStatus.RUNNING:
            return status_value(run.status)
        version = session.get(DagVersion, run.dag_version_id)
        dag = session.get(Dag, run.dag_id)
        if version is None or dag is None:
            return _finish(run_id, RunStatus.FAILED, {"cause": "missing_version"})
        definition = version.definition
        dag_pass = bool(dag.pass_output_to_downstream)
        dag_id = run.dag_id
        dry_run = bool(run.dry_run)
        preview = bool(run.debug or run.try_node_id)
        scheduled_for = run.scheduled_for
        run_created_at = run.created_at
        from app.services.external_task_refs import run_actor_identity

        run_triggered_by, run_scheduled_flag = run_actor_identity(session, run)
        connection_team_ids = run_connection_team_ids(
            session,
            triggered_by=run_triggered_by,
            scheduled=run_scheduled_flag,
            run=run,
        )
        owner = run.worker_id
        writable = [
            attempt
            for attempt in load_attempts(session, run.id)
            if not attempt.read_only and attempt.node_id
        ]
        existing = [
            _NodeAttempt(
                id=attempt.id,
                node_id=attempt.node_id or "",
                retry_index=int(attempt.retry_index or 0),
            )
            for attempt in writable
        ]
        xcom, typed = load_run_xcom(session, run.id)

    if not existing:
        nodes = _node_map(definition)
        if not nodes:
            logger.info("run %s has no nodes; failing instead of leaving it running", run_id)
            _note_empty(run_id, dag_id)
            return _finish(run_id, RunStatus.FAILED, {"cause": "empty_graph"})
        try:
            order = _prefer_start(
                definition,
                plan_clear_nodes(definition, cascade=True, node_id=None),
            )
        except TraversalError as exc:
            return _finish(
                run_id,
                RunStatus.FAILED,
                _graph_failure(run_id, dag_id, exc.cause, dry_run=dry_run),
            )
        existing = _materialize(run_id, dag_id, order, definition)
    else:
        try:
            order = _prefer_start(
                definition,
                _order_subset(definition, [item.node_id for item in existing]),
            )
        except TraversalError as exc:
            return _finish(
                run_id,
                RunStatus.FAILED,
                _graph_failure(run_id, dag_id, exc.cause, dry_run=dry_run),
            )
        nodes = _node_map(definition)
        known = {item.node_id for item in existing}
        missing = [node_id for node_id in known if node_id not in nodes]
        if missing:
            return _finish(
                run_id,
                RunStatus.FAILED,
                _graph_failure(run_id, dag_id, "node_not_in_graph", dry_run=dry_run),
            )
        by_id = {item.node_id: item for item in existing}
        existing = [by_id[node_id] for node_id in order]

    beat = Heartbeat(run_id, owner, touch_worker=worker_process)
    watch = CancelWatch(run_id)
    gate = RunGate(run_id, owner)
    decisions: dict[str, str | tuple[str, ...]] = {}
    in_run = {item.node_id for item in existing}
    scan = _Scan(
        pending=list(existing),
        finished=set(),
        statuses={},
        parents={
            item.node_id: _direct_parents(definition, item.node_id) & in_run
            for item in existing
        },
        noted=set(),
    )
    failed: dict[str, object] | None = None
    try:
        try:
            with open_scope(run_id, definition, dry_run=dry_run) as scope:
                while scan.pending:
                    pending = [later.id for later in scan.pending]
                    released = _unowned_status(
                        run_id, owner, pending, node_id=scan.pending[0].node_id, when="before"
                    )
                    if released is not None:
                        return released
                    item = _pick(
                        scan,
                        definition=definition,
                        decisions=decisions,
                        nodes=nodes,
                        gate=gate,
                        dry_run=dry_run,
                        dag_id=dag_id,
                        run_id=run_id,
                    )
                    if item is None:
                        if scan.pending:
                            watch.wait(GATE_POLL_SECONDS)
                        continue
                    if not _touch_heartbeat(run_id, owner):
                        pending = [later.id for later in scan.pending]
                        released = _unowned_status(
                            run_id, owner, pending, node_id=item.node_id, when="before"
                        )
                        if released is not None:
                            return released
                    node = nodes[item.node_id]
                    pending_entry = item
                    # A transient failure may be retried in place. The retry
                    # gets its own attempt row (retry_index + 1) so the log,
                    # history, and taskops.get_context() match node mode.
                    while True:
                        pending = [
                            later.id
                            for later in scan.pending
                            if later.node_id != item.node_id
                        ]
                        pending.append(item.id)
                        if not _move(item.id, RunStatus.RUNNING):
                            released = _unowned_status(
                                run_id,
                                owner,
                                pending,
                                node_id=item.node_id,
                                when="before",
                            )
                            if released is not None:
                                return released
                            _cancel_ids(pending)
                            return RunStatus.CANCELLED.value
                        try:
                            outcome = _run_node(
                                run_id=run_id,
                                dag_id=dag_id,
                                item=item,
                                node=node,
                                definition=definition,
                                dag_pass=dag_pass,
                                watch=watch,
                                xcom=xcom,
                                typed=typed,
                                parents=_direct_parents(definition, item.node_id),
                                dry_run=dry_run,
                                scope=scope,
                                preview=preview,
                                run_scheduled_for=scheduled_for,
                                run_created_at=run_created_at,
                                run_triggered_by=run_triggered_by,
                                run_scheduled=run_scheduled_flag,
                                connection_team_ids=connection_team_ids,
                            )
                        finally:
                            gate.give_back(item.id)
                        retry = None
                        if (
                            outcome.status == "failed"
                            and outcome.retryable
                            and not dry_run
                            and not watch.cancelled
                        ):
                            retry = _queue_retry(
                                run_id=run_id,
                                dag_id=dag_id,
                                item=item,
                                node=node,
                                cause=outcome.message or None,
                                apply_delay=not preview,
                            )
                        if retry is None:
                            break
                        item = retry
                        if item.wait_seconds > 0 and not _wait_retry_delay(
                            item.wait_seconds,
                            run_id=run_id,
                            owner=owner,
                            watch=watch,
                        ):
                            break
                    scan.pending.remove(pending_entry)
                    scan.finished.add(item.node_id)
                    later = [later_item.id for later_item in scan.pending]
                    rest = [item.id, *later]
                    released = _unowned_status(
                        run_id, owner, rest, node_id=item.node_id, when="during"
                    )
                    if released is not None:
                        return released
                    if outcome.status == "cancelled" or watch.cancelled:
                        _move(item.id, RunStatus.CANCELLED)
                        _cancel_ids(later)
                        logger.info("run %s cancelled during node %s", run_id, item.node_id)
                        return RunStatus.CANCELLED.value
                    if outcome.status == "failed":
                        # Airflow semantics: a failure never cancels an
                        # independent parallel branch. Only the failed node's
                        # own downstream is affected, and ``_pick`` settles each
                        # of those by its trigger rule (``all_done`` still
                        # runs). The run ends failed once nothing is left.
                        _move(
                            item.id,
                            RunStatus.FAILED,
                            error_summary=outcome.message or None,
                        )
                        scan.statuses[item.node_id] = "failed"
                        logger.info("run %s failed on node %s", run_id, item.node_id)
                        if failed is None:
                            failed = {
                                "cause": "operator_failed",
                                "node_id": item.node_id,
                            }
                            if dry_run and outcome.message:
                                failed["reason"] = outcome.message
                        continue
                    if outcome.status == "skipped":
                        if not _move(
                            item.id,
                            AttemptStatus.SKIPPED,
                            failure_cause=(
                                "timeout" if outcome.message == "timeout" else None
                            ),
                        ):
                            released = _unowned_status(
                                run_id, owner, later, node_id=item.node_id, when="during"
                            )
                            if released is not None:
                                return released
                            _cancel_ids(later)
                            return RunStatus.CANCELLED.value
                        scan.statuses[item.node_id] = "skipped"
                        logger.info("run %s skipped node %s", run_id, item.node_id)
                        continue
                    if not _move(item.id, RunStatus.SUCCESS):
                        released = _unowned_status(
                            run_id, owner, later, node_id=item.node_id, when="during"
                        )
                        if released is not None:
                            return released
                        _cancel_ids(later)
                        return RunStatus.CANCELLED.value
                    scan.statuses[item.node_id] = "success"
                    if outcome.selected_edge in {"true", "false"}:
                        decisions[item.node_id] = outcome.selected_edge
                    if outcome.selected_downstream is not None:
                        _store_selected_nodes(item.id, outcome.selected_downstream)
                        decisions[item.node_id] = tuple(outcome.selected_downstream)
                if failed is not None:
                    logger.info("run %s finished with a failed node", run_id)
                    return _finish(run_id, RunStatus.FAILED, failed)
                logger.info("run %s operators succeeded", run_id)
                return _finish(run_id, RunStatus.SUCCESS, {})
        except CredentialError:
            _cancel_ids([item.id for item in existing])
            return _finish(run_id, RunStatus.FAILED, {"cause": "inputs_decrypt_failed"})
        except TemplateError as exc:
            _cancel_ids([item.id for item in existing])
            return _finish(
                run_id,
                RunStatus.FAILED,
                {"cause": "operator_failed", "reason": exc.reason},
            )
    finally:
        gate.close()
        beat.close()
        watch.close()


@dataclass
class _Scan:
    pending: list[_NodeAttempt]
    finished: set[str]
    # node id -> terminal status ("success" / "failed" / "cancelled")
    statuses: dict[str, str]
    parents: dict[str, set[str]]
    noted: set[int]


def _pick(
    scan: _Scan,
    *,
    definition: object,
    decisions: dict[str, str | tuple[str, ...]],
    nodes: dict[str, dict],
    gate: RunGate,
    dry_run: bool,
    dag_id: int,
    run_id: int,
) -> _NodeAttempt | None:
    live = reachable_node_ids(definition, decisions)
    for item in list(scan.pending):
        if live is not None and item.node_id not in live:
            _settle_trigger_node(
                scan,
                item,
                dag_id=dag_id,
                run_id=run_id,
                target=AttemptStatus.SKIPPED,
                reason=skip_reason(definition, decisions, item.node_id),
            )
            continue
        parent_ids = scan.parents[item.node_id]
        statuses = [
            scan.statuses[parent]
            for parent in parent_ids
            if parent in scan.statuses
        ]
        rule = trigger_rule_of(nodes[item.node_id])
        if cancelled_by_rule(rule, statuses):
            _settle_trigger_node(
                scan,
                item,
                dag_id=dag_id,
                run_id=run_id,
                target=AttemptStatus.CANCELLED,
                reason=f"trigger rule {rule} is not satisfied",
            )
            continue
        if not parent_ids <= scan.finished:
            continue
        decision = evaluate(rule, statuses)
        if decision == "cancel":
            _settle_trigger_node(
                scan,
                item,
                dag_id=dag_id,
                run_id=run_id,
                target=AttemptStatus.CANCELLED,
                reason=f"trigger rule {rule} is not satisfied",
            )
            continue
        if decision == "skip":
            _settle_trigger_node(
                scan,
                item,
                dag_id=dag_id,
                run_id=run_id,
                target=AttemptStatus.SKIPPED,
                reason=f"trigger rule {rule} is not satisfied",
            )
            continue
        if decision != "run":
            continue
        targets = targets_for(nodes[item.node_id], dry_run=dry_run)
        if not targets:
            return item
        log_path = attempt_log_file(dag_id, run_id, item.id)
        match gate.try_take(item.id, targets):
            case Seat(in_use=in_use, limit=limit, target=held):
                first = held or targets[0]
                append_log(
                    log_path,
                    connection_seat_line(first.name, in_use, limit),
                    level="INFO",
                )
                return item
            case Busy(in_use=in_use, limit=limit, target=busy):
                blocked = busy or targets[0]
                if item.id not in scan.noted:
                    scan.noted.add(item.id)
                    append_log(
                        log_path,
                        connection_waiting_line(blocked.name, in_use, limit),
                        level="INFO",
                    )
            case _ as unreachable:
                _never: Never = unreachable
                raise AssertionError(_never)
    return None


def _settle_trigger_node(
    scan: _Scan,
    item: _NodeAttempt,
    *,
    dag_id: int,
    run_id: int,
    target: AttemptStatus,
    reason: str,
) -> None:
    """Settle one node as skipped or cancelled without executing it.

    The settled node is terminal for its children, so the next ``_pick`` pass
    decides them by their own trigger rule. That propagates a branch skip or an
    unsatisfied rule through the graph without ever waiting for a timeout.
    """
    label = "skipped" if target is AttemptStatus.SKIPPED else "cancelled"
    append_log(
        attempt_log_file(dag_id, run_id, item.id),
        f"{label}: {reason}",
        level="INFO",
    )
    _move(item.id, target)
    scan.pending.remove(item)
    scan.finished.add(item.node_id)
    scan.statuses[item.node_id] = target.value


def _queue_retry(
    *,
    run_id: int,
    dag_id: int,
    item: _NodeAttempt,
    node: dict,
    cause: str | None = None,
    apply_delay: bool = True,
) -> _NodeAttempt | None:
    """Mark this attempt failed and queue its retry, or return None.

    The sequential executor keeps the run claimed and sleeps for the configured
    retry delay (cancel-aware) before executing the retry. The row shape is
    identical to node mode: same attempt_number (the Clear generation),
    retry_index + 1, and its own log path. The failed intermediate row persists
    the operator message now, because the retry log line alone disappears with
    the log file. Debug and try-run previews skip the delay so an API request
    never blocks for a long retry wait.
    """
    limit = node_retry_limit(node)
    old_log_path = attempt_log_file(dag_id, run_id, item.id)
    with get_session_factory()() as session:
        attempt = session.get(Attempt, item.id)
        if attempt is None or attempt.read_only:
            return None
        current_index = int(attempt.retry_index or 0)
        if current_index >= limit:
            return None
        summary = attempt_error_summary(
            dag_id, run_id, item.id, fallback=cause or "operator_failed"
        )
        try:
            set_attempt_status(
                session,
                attempt,
                RunStatus.FAILED,
                error_summary=summary,
            )
        except InvalidTransition:
            session.rollback()
            return None
        new_index = current_index + 1
        retry = Attempt(
            run_id=run_id,
            node_id=item.node_id,
            attempt_number=attempt.attempt_number,
            retry_index=new_index,
            status=RunStatus.QUEUED,
            read_only=False,
        )
        session.add(retry)
        session.flush()
        retry.log_path = LOG_PATH_TEMPLATE.format(
            dag_id=dag_id,
            run_id=run_id,
            attempt_id=retry.id,
        )
        retry_id = retry.id
        session.commit()
    configured_delay = compute_retry_delay_seconds(node, new_index)
    delay = configured_delay if apply_delay else 0
    if configured_delay <= 0:
        append_log(old_log_path, f"retry {new_index}/{limit} queued", level="WARN")
    elif not apply_delay:
        append_log(
            old_log_path,
            f"retry {new_index}/{limit} queued (retry delay skipped for debug/try-run)",
            level="WARN",
        )
    else:
        append_log(
            old_log_path,
            f"retry {new_index}/{limit} queued after {delay}s retry delay",
            level="WARN",
        )
        append_log(
            attempt_log_file(dag_id, run_id, retry_id),
            f"Waiting {delay}s before retry {new_index + 1}/{limit + 1}",
            level="INFO",
        )
    return _NodeAttempt(
        id=retry_id,
        node_id=item.node_id,
        retry_index=new_index,
        wait_seconds=delay,
    )


def _wait_retry_delay(
    seconds: int,
    *,
    run_id: int,
    owner: str | None,
    watch: CancelWatch,
) -> bool:
    """Sleep for a sequential retry without ignoring cancel or losing the run.

    Returns False when the run was cancelled or this worker no longer owns it.
    """
    deadline = time.monotonic() + max(0, seconds)
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return True
        if watch.wait(min(remaining, 0.25)):
            return False
        if not _touch_heartbeat(run_id, owner):
            return False


def _run_node(
    *,
    run_id: int,
    dag_id: int,
    item: _NodeAttempt,
    node: dict,
    definition: object,
    dag_pass: bool,
    watch: CancelWatch,
    xcom: dict[str, dict[str, str]],
    typed: dict[str, dict[str, object]],
    parents: set[str],
    scope: TemplateScope,
    dry_run: bool = False,
    preview: bool = False,
    run_scheduled_for: datetime | None = None,
    run_created_at: datetime | None = None,
    run_triggered_by: str | None = None,
    run_scheduled: bool = False,
    connection_team_ids: frozenset[int] | None = None,
) -> OperatorOutcome:
    log_path = attempt_log_file(dag_id, run_id, item.id)
    outgoing = _outgoing_labels(definition, item.node_id)
    if dry_run:
        return check_node(
            node,
            parents=parents,
            log_path=log_path,
            outgoing=outgoing,
            scope=scope,
            allowed_connection_team_ids=connection_team_ids,
            run_id=run_id,
        )
    operator = node.get("operator")
    node_label = node.get("display_name") or node.get("label")
    node_name = node_label if isinstance(node_label, str) and node_label else item.node_id
    if operator == START_OPERATOR:
        append_log(log_path, started_message("start"), level="INFO")
        append_log(log_path, "running start", level="INFO")
        append_log(log_path, "start completed", level="INFO")
        return OperatorOutcome("success", "")
    config = node.get("config") if isinstance(node.get("config"), dict) else {}
    node_pass = bool(node.get("pass_output_to_downstream", False))
    requested = dag_pass or node_pass
    if requested:
        append_log(log_path, "pass_output_to_downstream is true", level="INFO")
    else:
        append_log(log_path, "pass_output_to_downstream is false", level="INFO")
    raw = dict(config)
    try:
        sites = expand_sites(operator)
        config = render_templates(raw, sites=sites, parents=parents, xcom=xcom, scope=scope)
        visible = render_templates(raw, sites=sites, parents=parents, xcom=xcom, scope=scope.for_log())
    except TemplateError as exc:
        return refused(log_path, operator, exc.reason)
    append_log(log_path, f"operator {operator} node {item.node_id}", level="INFO")
    operator_id = operator if isinstance(operator, str) else ""
    with get_session_factory()() as session:
        scope_problem = node_connection_scope_error(
            session,
            connection_team_ids,
            node_id=item.node_id,
            operator=operator,
            config=config,
        )
        attempt = session.get(Attempt, item.id)
        sensor_state = dict(attempt.sensor_state or {}) if attempt is not None else {}
        first_started_at = attempt.first_started_at if attempt is not None else None
    if scope_problem is not None:
        return refused(log_path, operator_id, scope_problem)
    outcome = run_operator(
        AttemptCtx(
            operator=operator_id,
            run_id=run_id,
            dag_id=dag_id,
            attempt_id=item.id,
            node_id=item.node_id,
            node_name=node_name,
            config=config,
            visible=visible,
            log_path=log_path,
            cancel=watch,
            timeout_seconds=effective_timeout(config),
            run_dir=run_dir_path(dag_id, run_id),
            parents=parents,
            typed=typed,
            outgoing=tuple(outgoing),
            downstream=direct_downstream(definition, item.node_id),
            attempt=item.retry_index + 1,
            retry_index=item.retry_index,
            sensor_state=sensor_state,
            node_mode=False,
            preview=preview,
            first_started_at=first_started_at,
            run_scheduled_for=run_scheduled_for,
            run_created_at=run_created_at,
            run_triggered_by=run_triggered_by,
            run_scheduled=run_scheduled,
            allowed_connection_team_ids=connection_team_ids,
            local_variables=task_local_variables(definition),
            macros=scope.macros,
        )
    )
    if outcome.status == "reschedule":
        if preview:
            append_log(
                log_path,
                "preview: reschedule requested; debug/try run does not wait",
                level="INFO",
            )
            return OperatorOutcome("success", outcome.message)
        append_log(
            log_path,
            "reschedule is not supported by the sequential executor",
            level="ERROR",
        )
        return OperatorOutcome("failed", "reschedule is not supported", retryable=False)
    return _publish(
        run_id=run_id,
        attempt_id=item.id,
        log_path=log_path,
        node_id=item.node_id,
        requested=requested,
        xcom=xcom,
        typed=typed,
        outcome=outcome,
    )


def _publish(
    *,
    run_id: int,
    attempt_id: int,
    log_path,
    node_id: str,
    requested: bool,
    xcom: dict[str, dict[str, str]],
    typed: dict[str, dict[str, object]],
    outcome: OperatorOutcome,
) -> OperatorOutcome:
    """After success, store this node's XCOM lines when the flag is on."""
    if outcome.status != "success" or not requested:
        return outcome
    text = ""
    if log_path.is_file():
        text = log_path.read_text(encoding="utf-8", errors="replace")
    try:
        pushed = parse_xcom_log(text)
        typed_pushed = parse_xcom_typed(text)
    except XcomError as exc:
        append_log(log_path, exc.reason, level="ERROR")
        return OperatorOutcome("failed", exc.reason)
    try:
        store_attempt_xcom(
            run_id=run_id,
            node_id=node_id,
            attempt_id=attempt_id,
            values=pushed,
            typed=typed_pushed,
        )
    except Exception:
        logger.exception("could not store xcom for run %s node %s", run_id, node_id)
        append_log(log_path, "xcom store failed", level="ERROR")
        return OperatorOutcome("failed", "xcom store failed")
    xcom[node_id] = pushed
    typed[node_id] = typed_pushed
    if pushed:
        append_log(log_path, "xcom pushed " + ",".join(sorted(pushed)), level="INFO")
    else:
        append_log(log_path, "xcom pushed none", level="INFO")
    return outcome


def _prefer_start(definition: object, order: list[str]) -> list[str]:
    """Begin at the start node when it is a root."""
    start_id = start_node_id(definition)
    if start_id and start_id in order and not _direct_parents(definition, start_id):
        return [start_id, *[node_id for node_id in order if node_id != start_id]]
    return order


def _graph_failure(
    run_id: int,
    dag_id: int,
    cause: str,
    *,
    dry_run: bool,
) -> dict[str, object]:
    detail: dict[str, object] = {"cause": cause}
    if not dry_run:
        return detail
    reason = graph_reason(cause)
    detail["reason"] = reason
    _note_dry_reason(run_id, dag_id, reason)
    return detail


def _note_dry_reason(run_id: int, dag_id: int, reason: str) -> None:
    with get_session_factory()() as session:
        for attempt in load_attempts(session, run_id):
            if attempt.read_only or attempt.node_id:
                continue
            append_log(
                attempt_log_file(dag_id, run_id, attempt.id),
                f"dry-run: {reason}",
                level="ERROR",
            )


def _note_empty(run_id: int, dag_id: int) -> None:
    with get_session_factory()() as session:
        for attempt in load_attempts(session, run_id):
            if attempt.read_only or attempt.node_id:
                continue
            append_log(
                attempt_log_file(dag_id, run_id, attempt.id),
                "empty graph: no nodes to run",
                level="ERROR",
            )


def _outgoing_labels(definition: object, node_id: str) -> list[object]:
    return outgoing_labels(definition, node_id)


def _direct_parents(definition: object, node_id: str) -> set[str]:
    return direct_parents(definition, node_id)


def _materialize(
    run_id: int, dag_id: int, order: list[str], definition: object
) -> list[_NodeAttempt]:
    """Create the first attempt generation through the shared helper.

    Phase 2 exposes ``materialize_run_nodes`` for the readiness query and the
    property test. The sequential executor uses the same function so the two
    paths cannot drift. ``order`` is kept for the call site's contract; the
    shared helper computes the same topological order.
    """
    del order
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        if run is None:
            raise RunNotFound(run_id)
        created = materialize_run_nodes(session, run, definition)
        session.flush()
        result = [
            _NodeAttempt(
                id=attempt.id,
                node_id=attempt.node_id or "",
                retry_index=int(attempt.retry_index or 0),
            )
            for attempt in created
        ]
        session.commit()
    return result


def _move(
    attempt_id: int,
    target: RunStatus | AttemptStatus,
    *,
    error_summary: str | None = None,
    failure_cause: str | None = None,
) -> bool:
    target_value = status_value(target)
    with get_session_factory()() as session:
        attempt = session.get(Attempt, attempt_id)
        if attempt is None or attempt.read_only:
            return False
        now = datetime.now(timezone.utc)
        if status_value(attempt.status) == target_value:
            changed = False
            if target_value == "running":
                if attempt.first_started_at is None:
                    attempt.first_started_at = now
                    changed = True
                if attempt.started_at is None:
                    attempt.started_at = now
                    changed = True
            elif target_value in {"failed", "cancelled"}:
                if attempt.finished_at is None:
                    attempt.finished_at = now
                    changed = True
                if attempt.error_summary is None:
                    attempt.error_summary = _move_error_summary(
                        session, attempt, target_value, error_summary
                    )
                    changed = True
            elif target_value in {"success", "skipped"} and attempt.finished_at is None:
                attempt.finished_at = now
                changed = True
            if changed:
                session.commit()
            return True
        try:
            moved = set_attempt_status(session, attempt, target)
            if target_value == "running" and moved.first_started_at is None:
                moved.first_started_at = now
            if failure_cause is not None:
                moved.failure_cause = failure_cause
            if target_value in {"failed", "cancelled"}:
                if moved.error_summary is None:
                    moved.error_summary = _move_error_summary(
                        session, moved, target_value, error_summary
                    )
            elif target_value in {"success", "skipped"}:
                moved.error_summary = None
        except InvalidTransition:
            session.rollback()
            return False
        session.commit()
        return True


def _move_error_summary(
    session,
    attempt: Attempt,
    target_value: str,
    reason: str | None,
) -> str | None:
    """Persist one failure line without making the read path open the log."""
    fallback = reason or (
        "operator_failed" if target_value == "failed" else "cancelled"
    )
    run = session.get(Run, attempt.run_id)
    if run is None:
        return bounded_error_summary(fallback)
    return attempt_error_summary(
        run.dag_id, run.id, attempt.id, fallback=fallback
    )


def _store_selected_nodes(attempt_id: int, selected: tuple[str, ...]) -> None:
    with get_session_factory()() as session:
        attempt = session.get(Attempt, attempt_id)
        if attempt is None or attempt.read_only:
            return
        attempt.selected_nodes = list(selected)
        session.commit()


def _cancel_ids(attempt_ids: list[int]) -> None:
    for attempt_id in attempt_ids:
        _move(attempt_id, RunStatus.CANCELLED)


def _finish(run_id: int, target: RunStatus, detail: dict[str, object]) -> str:
    with immediate_transaction() as tx:
        run = tx.session.get(Run, run_id)
        if run is None:
            raise RunNotFound(run_id)
        if as_status(run.status) is not RunStatus.RUNNING:
            return status_value(run.status)
        if bool(run.dry_run):
            detail = {**detail, "dry_run": True}
        summary = None
        if target is RunStatus.FAILED:
            summary = str(detail.get("reason") or detail.get("cause") or "failed")
        elif target is RunStatus.CANCELLED:
            summary = "cancelled"
        try:
            updated = transition_run(
                tx.session,
                run,
                target,
                error_summary=summary,
            )
        except InvalidTransition:
            tx.session.rollback()
            fresh = tx.session.get(Run, run_id)
            return status_value(fresh.status) if fresh is not None else target.value
        attempts = load_attempts(tx.session, run_id)
        append_audit(
            tx.session,
            actor="worker",
            action=EXECUTE,
            resource_type="run",
            resource_id=str(run_id),
            detail={
                **detail,
                "status": status_value(updated.status),
                "attempt_ids": [
                    attempt.id for attempt in attempts if not attempt.read_only
                ],
            },
        )
        append_audit(
            tx.session,
            actor="worker",
            action=RUN_COMPLETED,
            resource_type="run",
            resource_id=str(run_id),
            detail={
                "dag_id": updated.dag_id,
                "from_status": RunStatus.RUNNING.value,
                "status": status_value(updated.status),
            },
        )
        tx.commit()
        final_status = status_value(updated.status)
        failed = as_status(updated.status) is RunStatus.FAILED
    if failed:
        notify_failed_run(run_id, fallback_error=summary)
    return final_status


def _fail_quietly(run_id: int) -> None:
    try:
        _finish(run_id, RunStatus.FAILED, {"cause": "internal"})
    except Exception:
        logger.exception("could not mark run %s failed", run_id)


def _run_owner(run_id: int) -> tuple[RunStatus | None, str | None]:
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        if run is None:
            return None, None
        return as_status(run.status), run.worker_id


def _unowned_status(
    run_id: int,
    owner: str | None,
    pending_ids: list[int],
    *,
    node_id: str,
    when: str,
) -> str | None:
    released = _release_if_unowned(run_id, owner, pending_ids)
    if released == RunStatus.CANCELLED.value:
        logger.info("run %s cancelled %s node %s", run_id, when, node_id)
    return released


def _release_if_unowned(run_id: int, owner: str | None, pending_ids: list[int]) -> str | None:
    """Stop when this worker no longer owns a running run.

    Attempts are cancelled only when the run itself was cancelled. A stale
    requeue or stale failure must not mark the attempts cancelled, or the next
    claim cannot execute them.
    """
    status, worker_id = _run_owner(run_id)
    if status is RunStatus.RUNNING and worker_id == owner:
        return None
    if status is RunStatus.CANCELLED:
        _cancel_ids(pending_ids)
        return RunStatus.CANCELLED.value
    if status is None:
        return RunStatus.FAILED.value
    logger.info("run %s no longer owned by %s (status=%s)", run_id, owner, status.value)
    return status.value


def _touch_heartbeat(run_id: int, owner: str | None) -> bool:
    """Refresh the claim. False means this worker no longer owns the run.

    A database error is not lost ownership; the caller keeps executing.
    """
    try:
        return record_heartbeat(run_id, owner)
    except Exception:
        logger.exception("heartbeat update failed for run %s", run_id)
        return True


def _node_map(definition: object) -> dict[str, dict]:
    return node_map(definition)


def _order_subset(definition: object, node_ids: list[str]) -> list[str]:
    wanted = set(node_ids)
    if not isinstance(definition, dict):
        raise TraversalError("malformed_definition")
    raw_nodes = definition.get("nodes", [])
    raw_edges = definition.get("edges", [])
    subset = {
        "nodes": [
            node
            for node in raw_nodes
            if isinstance(node, dict) and node.get("id") in wanted
        ],
        "edges": [
            edge
            for edge in raw_edges
            if isinstance(edge, dict)
            and edge.get("source") in wanted
            and edge.get("target") in wanted
        ],
    }
    return plan_clear_nodes(subset, cascade=True, node_id=None)
