"""Inline evaluation of ready control nodes and Wait attempts.

``start``, ``branch``, ``empty``, and ``timedelta`` never spawn a child in node
mode. Wait is evaluated here: due means success, not due stores a rescheduled
attempt with its wake time. The attempt keeps no lease and no executable slot.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session

from app.database import (
    get_session_factory,
    immediate_transaction,
    lock_trigger_section,
)
from app.errors import ConcurrencyConflict
from app.models.attempt import Attempt, AttemptStatus
from app.models.attempt_xcom import AttemptXcom
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.graph import (
    BRANCH_OPERATOR,
    EMPTY_OPERATOR,
    SHORT_CIRCUIT_OPERATOR,
    START_OPERATOR,
    branch_only_reachable,
    direct_downstream,
    direct_parents,
    node_map,
    operator_map,
    outgoing_labels,
    reachable_node_ids,
    short_circuit_mode,
)
from app.services.lifecycle import as_attempt_status, as_status, status_value
from app.services.logs import (
    append_log,
    attempt_error_summary,
    attempt_log_file,
    bounded_error_summary,
    redacting,
)
from app.services.operators.branch import run_branch
from app.services.operators.catalog import expand_sites
from app.services.operators.external_task_sensor import (
    OPERATOR as EXTERNAL_TASK_SENSOR_OPERATOR,
    ExternalSensorRejected,
    evaluate as evaluate_external_sensor,
    parse_spec as parse_external_sensor,
    wait_detail as external_sensor_detail,
    xcom_payload as external_sensor_xcom,
)
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    failed_message,
    running_message,
    skipped_message,
    started_message,
)
from app.services.operators.timedelta import (
    OPERATOR as WAIT_OPERATOR,
    WaitRejected,
    resolve_wait,
)
from app.services.operators.trigger_task import (
    OPERATOR as TRIGGER_TASK_OPERATOR,
    TriggerTaskRejected,
    parse_spec as parse_trigger_spec,
    trigger_child,
    xcom_payload as trigger_xcom_payload,
)
from app.services.operators.short_circuit import evaluate_inline as evaluate_short_circuit
from app.services.operators.types import OperatorOutcome
from app.services.reschedule import (
    SensorStateTooLarge,
    aware,
    park_control_attempt,
    remaining_timeout,
    timeout_target,
)
from app.services.run_inputs import open_scope
from app.services.timeouts import effective_timeout
from app.services.trigger_rules import (
    cancelled_by_rule,
    skipped_by_rule,
    trigger_rule_of,
)
from app.services.xcom import XcomError, render_templates, xcom_line
from app.services.xcom_store import load_run_xcom

from ._lookup import facade
from .common import _CONTROL

logger = logging.getLogger("task_orchestrator.worker")


def evaluate_ready_control_nodes(limit: int = 100) -> int:
    """Evaluate every ready inline attempt (control and Wait).

    No child process, slot, lease, heartbeat, or global counter is involved.
    Returns how many attempts this call settled or parked.
    """
    done = 0
    for _ in range(limit):
        candidate = facade("_next_ready_of_class")(_CONTROL)
        if candidate is None:
            break
        if facade("_evaluate_control")(candidate):
            done += 1
    return done


def _next_ready_of_class(wanted: frozenset[str]) -> int | None:
    with get_session_factory()() as session:
        for attempt_id, operator, inline in facade("_ready_with_operator")(session):
            if inline and operator in wanted:
                return attempt_id
    return None


def _evaluate_control(attempt_id: int) -> bool:
    run_id: int | None = None
    terminal = False
    failed = False
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        attempt = session.scalar(
            select(Attempt)
            .where(Attempt.id == attempt_id)
            .with_for_update(skip_locked=True)
        )
        if (
            attempt is None
            or attempt.read_only
            or attempt.node_id is None
            or as_attempt_status(attempt.status) is not AttemptStatus.QUEUED
        ):
            tx.commit()
            return False
        run = session.get(Run, attempt.run_id)
        if run is None or as_status(run.status) is not RunStatus.RUNNING or not run.node_mode:
            tx.commit()
            return False
        run_id = run.id
        version = session.get(DagVersion, run.dag_version_id)
        if version is None:
            tx.commit()
            return False
        definition = version.definition
        node = node_map(definition).get(attempt.node_id) or {}
        operator = operator_map(definition).get(attempt.node_id, "")
        log_path = attempt_log_file(run.dag_id, run.id, attempt.id)
        first_started_at: datetime | None = None
        extra: dict[str, object] = {}

        if operator == START_OPERATOR:
            append_log(log_path, started_message(START_OPERATOR), level="INFO")
            append_log(log_path, "running start", level="INFO")
            append_log(log_path, "start completed", level="INFO")
            selected_edge = None
            target = AttemptStatus.SUCCESS
            terminal = True
        elif operator == EMPTY_OPERATOR:
            append_log(log_path, started_message(EMPTY_OPERATOR), level="INFO")
            append_log(log_path, "running empty", level="INFO")
            append_log(log_path, "empty completed", level="INFO")
            selected_edge = None
            target = AttemptStatus.SUCCESS
            terminal = True
        elif operator == BRANCH_OPERATOR:
            config = node.get("config") if isinstance(node.get("config"), dict) else {}
            xcom, typed = load_run_xcom(session, run.id)
            append_log(log_path, started_message(BRANCH_OPERATOR), level="INFO")
            try:
                outcome = run_branch(
                    config=dict(config),
                    parents=direct_parents(definition, attempt.node_id),
                    values=typed,
                    outgoing=list(outgoing_labels(definition, attempt.node_id)),
                    log_path=log_path,
                )
            except Exception:
                logger.exception("control branch failed for attempt %s", attempt.id)
                append_log(log_path, failed_message(BRANCH_OPERATOR, "internal"), level="ERROR")
                outcome = OperatorOutcome("failed", "internal")
            selected_edge = outcome.selected_edge if outcome.status == "success" else None
            target = (
                AttemptStatus.SUCCESS
                if outcome.status == "success"
                else AttemptStatus.FAILED
            )
            terminal = True
            failed = target is AttemptStatus.FAILED
        elif operator == SHORT_CIRCUIT_OPERATOR:
            raw_config = node.get("config")
            if short_circuit_mode(raw_config) == "sql":
                # SQL mode is an executable node with a child process, slot,
                # timeout, retries, and a connection seat.
                tx.commit()
                return False
            result = _evaluate_short_circuit(
                session,
                run,
                definition,
                node,
                attempt,
                log_path,
            )
            target, first_started_at, extra, terminal, failed = result
            selected_edge = None
        elif operator == WAIT_OPERATOR:
            result = _evaluate_wait(
                session,
                run,
                definition,
                node,
                attempt,
                log_path,
            )
            if result is None:
                tx.commit()
                return True
            target, first_started_at, extra, terminal, failed = result
            selected_edge = None
        elif operator == EXTERNAL_TASK_SENSOR_OPERATOR:
            result = _evaluate_external_sensor(
                session,
                run,
                definition,
                node,
                attempt,
                log_path,
            )
            if result is None:
                tx.commit()
                return True
            target, first_started_at, extra, terminal, failed = result
            selected_edge = None
        elif operator == TRIGGER_TASK_OPERATOR:
            result = _evaluate_trigger_task(
                session,
                run,
                definition,
                node,
                attempt,
                log_path,
            )
            if result is None:
                tx.commit()
                return True
            target, first_started_at, extra, terminal, failed = result
            selected_edge = None
        else:
            tx.commit()
            return False

        if terminal:
            now = datetime.now(timezone.utc)
            values: dict[str, object] = {
                "status": target,
                "selected_edge": selected_edge,
                "failure_cause": (
                    None
                    if target in (AttemptStatus.SUCCESS, AttemptStatus.SKIPPED)
                    else "operator_failed"
                ),
                "started_at": func.coalesce(
                    Attempt.started_at, first_started_at or now
                ),
                "finished_at": now,
                **extra,
            }
            if target is AttemptStatus.SKIPPED:
                values["sensor_state"] = None
            if target in (AttemptStatus.SUCCESS, AttemptStatus.SKIPPED):
                values["error_summary"] = None
            else:
                values["error_summary"] = attempt_error_summary(
                    run.dag_id,
                    run.id,
                    attempt.id,
                    fallback=extra.get("failure_cause")
                    or ("operator_failed" if failed else "cancelled"),
                )
            if first_started_at is not None:
                values["first_started_at"] = first_started_at
            result = session.execute(
                update(Attempt)
                .where(
                    Attempt.id == attempt.id,
                    Attempt.read_only.is_(False),
                    Attempt.status == AttemptStatus.QUEUED,
                )
                .values(**values)
            )
            if result.rowcount != 1:
                tx.rollback()
                return False
            session.expire_all()
            if target is AttemptStatus.SUCCESS and (
                selected_edge in {"true", "false"}
                or extra.get("selected_nodes") is not None
            ):
                facade("_prune_unreachable")(session, run, definition)
        tx.commit()
    # Progress is touched after the attempt transaction commits so the control
    # lane never holds an attempt lock while waiting for the run row (claim and
    # finalizer lock run → attempt).
    if run_id is not None and terminal:
        facade("_touch_run_progress")(run_id)
        if failed:
            # A failed branch has no child process, but running executable
            # siblings must still be stopped: the finalizer writes their
            # cancel_requested_at and fails the run immediately.
            facade("_finalize_quietly")(run_id)
    return True


def _evaluate_short_circuit(
    session: Session,
    run: Run,
    definition: object,
    node: dict,
    attempt: Attempt,
    log_path,
) -> tuple[AttemptStatus, datetime, dict[str, object], bool, bool]:
    """Evaluate one inline short_circuit condition and settle its attempt."""
    now = datetime.now(timezone.utc)
    raw = node.get("config") if isinstance(node.get("config"), dict) else {}
    parents = direct_parents(definition, attempt.node_id or "")
    downstream = direct_downstream(definition, attempt.node_id or "")
    xcom, typed = load_run_xcom(session, run.id)
    started = aware(attempt.first_started_at) or now
    try:
        with open_scope(run.id, definition, dry_run=False) as scope:
            sites = expand_sites(SHORT_CIRCUIT_OPERATOR)
            config = render_templates(
                dict(raw),
                sites=sites,
                parents=parents,
                xcom=xcom,
                scope=scope,
            )
            with redacting(scope.secret_values()):
                outcome, proceed = evaluate_short_circuit(
                    config=config,
                    parents=parents,
                    typed=typed,
                    log_path=log_path,
                    downstream=downstream,
                )
    except Exception as exc:
        append_log(log_path, started_message(SHORT_CIRCUIT_OPERATOR), level="INFO")
        append_log(
            log_path,
            failed_message(SHORT_CIRCUIT_OPERATOR, str(exc)),
            level="ERROR",
        )
        return AttemptStatus.FAILED, started, {}, True, True
    if proceed is None or outcome.status != "success":
        return AttemptStatus.FAILED, started, {}, True, True
    extra: dict[str, object] = {
        "selected_nodes": list(outcome.selected_downstream or ()),
    }
    dag = session.get(Dag, run.dag_id)
    requested = bool(dag and dag.pass_output_to_downstream) or bool(
        node.get("pass_output_to_downstream", False)
    )
    if requested:
        _store_control_xcom(
            session,
            run_id=run.id,
            node_id=attempt.node_id or "",
            attempt_id=attempt.id,
            payload={"proceed": proceed},
        )
    return AttemptStatus.SUCCESS, started, extra, True, False


def _evaluate_wait(
    session: Session,
    run: Run,
    definition: object,
    node: dict,
    attempt: Attempt,
    log_path,
) -> tuple[AttemptStatus, datetime, dict[str, object], bool, bool] | None:
    """Resolve one Wait attempt; ``None`` means it was parked as rescheduled."""
    now = datetime.now(timezone.utc)
    raw = node.get("config") if isinstance(node.get("config"), dict) else {}
    xcom, _typed = load_run_xcom(session, run.id)
    try:
        with open_scope(run.id, definition, dry_run=False) as scope:
            sites = expand_sites(WAIT_OPERATOR)
            parents = direct_parents(definition, attempt.node_id or "")
            config = render_templates(
                dict(raw),
                sites=sites,
                parents=parents,
                xcom=xcom,
                scope=scope,
            )
            visible = render_templates(
                dict(raw),
                sites=sites,
                parents=parents,
                xcom=xcom,
                scope=scope.for_log(),
            )
    except Exception as exc:
        append_log(log_path, failed_message(WAIT_OPERATOR, str(exc)), level="ERROR")
        return AttemptStatus.FAILED, now, {}, True, True
    # A masked render means a secret Variable or sensitive input fed this Wait
    # config. Hide the displayed target regardless of how the resolved value
    # was formatted: UTC normalisation can differ textually from the secret.
    hide_wake = visible != config
    started = aware(attempt.first_started_at)
    first_log = started is None
    if started is None:
        started = now
    # Every log line written while resolving, parking, and waking this Wait
    # attempt passes through the template secret scope. The stored summary is
    # masked explicitly because it is persisted in sensor_state and returned
    # by the Run API (reschedule_summary) outside this thread's log scope.
    with redacting(scope.secret_values()):
        try:
            spec = resolve_wait(
                config,
                first_started_at=started,
                run_scheduled_for=run.scheduled_for,
                run_created_at=run.created_at,
                now=now,
                mask_target=hide_wake,
            )
        except WaitRejected as exc:
            append_log(log_path, failed_message(WAIT_OPERATOR, exc.reason), level="ERROR")
            return AttemptStatus.FAILED, started, {}, True, True
        except (OverflowError, ValueError) as exc:
            # A legacy snapshot with an out-of-range number must fail this one
            # attempt, never escape into node_tick or the worker loop.
            append_log(
                log_path,
                failed_message(WAIT_OPERATOR, f"wait target is out of range: {exc}"),
                level="ERROR",
            )
            return AttemptStatus.FAILED, started, {}, True, True
        detail = scope.mask_text(spec.detail)
        summary = scope.mask_text(spec.summary)
        if first_log:
            append_log(log_path, started_message(WAIT_OPERATOR), level="INFO")
            append_log(log_path, running_message(WAIT_OPERATOR, detail), level="INFO")
        timeout_seconds = effective_timeout(config)
        remaining = remaining_timeout(started, timeout_seconds, now=now)
        if remaining is not None and remaining <= 0:
            target = timeout_target(config, attempt.sensor_state)
            if target is AttemptStatus.SKIPPED:
                append_log(log_path, skipped_message("timeout; soft_fail"), level="INFO")
            elif target is AttemptStatus.CANCELLED:
                append_log(log_path, cancelled_message(WAIT_OPERATOR), level="WARN")
            else:
                append_log(
                    log_path,
                    failed_message(WAIT_OPERATOR, "timeout; deadline reached"),
                    level="ERROR",
                )
            return target, started, {"failure_cause": "timeout"}, True, target is AttemptStatus.FAILED
        if now >= spec.target:
            append_log(log_path, exited_message(WAIT_OPERATOR, 0, detail), level="INFO")
            return AttemptStatus.SUCCESS, started, {}, True, False
        try:
            park_control_attempt(
                session,
                attempt,
                run,
                wake_at=spec.target,
                operator_state={"summary": summary},
                summary=summary,
                log_path=log_path,
                first_started_at=started,
                soft_fail=config.get("soft_fail") is True,
                hide_wake=hide_wake,
            )
        except SensorStateTooLarge as exc:
            append_log(log_path, str(exc), level="ERROR")
            return AttemptStatus.FAILED, started, {"failure_cause": "sensor_state_limit"}, True, True
        return None


def _evaluate_external_sensor(
    session: Session,
    run: Run,
    definition: object,
    node: dict,
    attempt: Attempt,
    log_path,
) -> tuple[AttemptStatus, datetime, dict[str, object], bool, bool] | None:
    """Resolve one external-task wait; ``None`` means it was parked."""
    now = datetime.now(timezone.utc)
    raw = node.get("config") if isinstance(node.get("config"), dict) else {}
    xcom, _typed = load_run_xcom(session, run.id)
    try:
        with open_scope(run.id, definition, dry_run=False) as scope:
            sites = expand_sites(EXTERNAL_TASK_SENSOR_OPERATOR)
            parents = direct_parents(definition, attempt.node_id or "")
            config = render_templates(
                dict(raw),
                sites=sites,
                parents=parents,
                xcom=xcom,
                scope=scope,
            )
            visible = render_templates(
                dict(raw),
                sites=sites,
                parents=parents,
                xcom=xcom,
                scope=scope.for_log(),
            )
    except Exception as exc:
        append_log(
            log_path,
            failed_message(EXTERNAL_TASK_SENSOR_OPERATOR, str(exc)),
            level="ERROR",
        )
        return AttemptStatus.FAILED, now, {}, True, True
    # Masked render: a secret value shaped this sensor config. Stored detail
    # must not echo the resolved target id, even in a reformatted numeric form.
    hidden = visible != config
    started = aware(attempt.first_started_at)
    first_log = started is None
    if started is None:
        started = now
    # Template secrets resolved for this node (for example a secret
    # external_run_id) must not reach the log or the stored public summary.
    with redacting(scope.secret_values()):
        try:
            spec = parse_external_sensor(config)
        except ExternalSensorRejected as exc:
            append_log(
                log_path,
                failed_message(EXTERNAL_TASK_SENSOR_OPERATOR, exc.reason),
                level="ERROR",
            )
            return AttemptStatus.FAILED, started, {}, True, True
        timeout_seconds = effective_timeout(config)
        remaining = remaining_timeout(started, timeout_seconds, now=now)
        if remaining is not None and remaining <= 0:
            target = timeout_target(config, attempt.sensor_state)
            if target is AttemptStatus.SKIPPED:
                append_log(log_path, skipped_message("timeout; soft_fail"), level="INFO")
            elif target is AttemptStatus.CANCELLED:
                append_log(log_path, cancelled_message(EXTERNAL_TASK_SENSOR_OPERATOR), level="WARN")
            else:
                append_log(
                    log_path,
                    failed_message(EXTERNAL_TASK_SENSOR_OPERATOR, "timeout; deadline reached"),
                    level="ERROR",
                )
            return target, started, {"failure_cause": "timeout"}, True, target is AttemptStatus.FAILED
        if first_log:
            append_log(log_path, started_message(EXTERNAL_TASK_SENSOR_OPERATOR), level="INFO")
            append_log(
                log_path,
                running_message(
                    EXTERNAL_TASK_SENSOR_OPERATOR,
                    "waiting for external task"
                    if hidden
                    else scope.mask_text(external_sensor_detail(spec)),
                ),
                level="INFO",
            )
        from app.services.external_task_refs import run_actor_identity

        actor_triggered_by, actor_scheduled = run_actor_identity(session, run)
        decision = evaluate_external_sensor(
            session,
            spec,
            current_run_id=run.id,
            current_dag_id=run.dag_id,
            scheduled_for=run.scheduled_for,
            created_at=run.created_at,
            now=now,
            triggered_by=actor_triggered_by,
            scheduled=actor_scheduled,
        )
        if hidden and decision.kind == "wait":
            detail = "waiting for external task"
        else:
            detail = scope.mask_text(decision.detail)
        if decision.kind == "success":
            payload = external_sensor_xcom(spec, decision)
            if payload is not None and hidden:
                payload = {key: scope.mask_text(value) for key, value in payload.items()}
            if payload is not None:
                try:
                    append_log(log_path, xcom_line(payload), level="INFO")
                except XcomError as exc:
                    append_log(
                        log_path,
                        f"{EXTERNAL_TASK_SENSOR_OPERATOR} xcom skipped: {exc.reason}",
                        level="WARN",
                    )
                dag = session.get(Dag, run.dag_id)
                requested = bool(dag and dag.pass_output_to_downstream) or bool(
                    node.get("pass_output_to_downstream", False)
                )
                if requested:
                    _store_control_xcom(
                        session,
                        run_id=run.id,
                        node_id=attempt.node_id or "",
                        attempt_id=attempt.id,
                        payload=payload,
                    )
            append_log(
                log_path,
                exited_message(EXTERNAL_TASK_SENSOR_OPERATOR, 0, detail),
                level="INFO",
            )
            return AttemptStatus.SUCCESS, started, {}, True, False
        if decision.kind == "failed":
            append_log(
                log_path,
                failed_message(EXTERNAL_TASK_SENSOR_OPERATOR, detail),
                level="ERROR",
            )
            return AttemptStatus.FAILED, started, {}, True, True
        try:
            park_control_attempt(
                session,
                attempt,
                run,
                wake_at=now + timedelta(seconds=spec.poke_interval_seconds),
                operator_state={},
                summary=detail,
                log_path=log_path,
                first_started_at=started,
                soft_fail=spec.soft_fail,
                hide_wake=hidden,
            )
        except SensorStateTooLarge as exc:
            append_log(log_path, str(exc), level="ERROR")
            return AttemptStatus.FAILED, started, {"failure_cause": "sensor_state_limit"}, True, True
        return None


def _evaluate_trigger_task(
    session: Session,
    run: Run,
    definition: object,
    node: dict,
    attempt: Attempt,
    log_path,
) -> tuple[AttemptStatus, datetime, dict[str, object], bool, bool] | None:
    """Resolve one trigger_task evaluation; ``None`` means it was parked.

    The child run id is persisted in the parked attempt's ``sensor_state`` in
    the same transaction that inserts the child run, so a later wake polls the
    existing child and can never queue a duplicate.
    """
    now = datetime.now(timezone.utc)
    raw = node.get("config") if isinstance(node.get("config"), dict) else {}
    xcom, _typed = load_run_xcom(session, run.id)
    try:
        with open_scope(run.id, definition, dry_run=False) as scope:
            sites = expand_sites(TRIGGER_TASK_OPERATOR)
            parents = direct_parents(definition, attempt.node_id or "")
            config = render_templates(
                dict(raw),
                sites=sites,
                parents=parents,
                xcom=xcom,
                scope=scope,
            )
    except Exception as exc:
        append_log(
            log_path,
            failed_message(TRIGGER_TASK_OPERATOR, str(exc)),
            level="ERROR",
        )
        return AttemptStatus.FAILED, now, {}, True, True
    started = aware(attempt.first_started_at)
    first_log = started is None
    if started is None:
        started = now
    with redacting(scope.secret_values()):
        try:
            spec = parse_trigger_spec(config)
        except TriggerTaskRejected as exc:
            append_log(
                log_path,
                failed_message(TRIGGER_TASK_OPERATOR, exc.reason),
                level="ERROR",
            )
            return AttemptStatus.FAILED, started, {}, True, True
        timeout_seconds = effective_timeout(config)
        remaining = remaining_timeout(started, timeout_seconds, now=now)
        if remaining is not None and remaining <= 0:
            target_status = timeout_target(config, attempt.sensor_state)
            if target_status is AttemptStatus.SKIPPED:
                append_log(log_path, skipped_message("timeout; soft_fail"), level="INFO")
            elif target_status is AttemptStatus.CANCELLED:
                append_log(log_path, cancelled_message(TRIGGER_TASK_OPERATOR), level="WARN")
            else:
                append_log(
                    log_path,
                    failed_message(TRIGGER_TASK_OPERATOR, "timeout; deadline reached"),
                    level="ERROR",
                )
            return (
                target_status,
                started,
                {"failure_cause": "timeout"},
                True,
                target_status is AttemptStatus.FAILED,
            )
        if first_log:
            append_log(log_path, started_message(TRIGGER_TASK_OPERATOR), level="INFO")
            append_log(
                log_path,
                running_message(
                    TRIGGER_TASK_OPERATOR,
                    f"triggering task {spec.target_dag_id}",
                ),
                level="INFO",
            )
        state = attempt.sensor_state if isinstance(attempt.sensor_state, dict) else {}
        child_id = _as_child_run_id(state.get("child_run_id"))
        if child_id is None:
            # Take the same transaction-scoped advisory lock as API triggers
            # before checking the target's concurrency cap and inserting.
            lock_trigger_section(session)
            try:
                child_id, problem = trigger_child(
                    session,
                    run,
                    spec,
                    audit_conflict=not bool(state.get("conflict_audited")),
                )
            except ConcurrencyConflict:
                if spec.on_conflict == "wait":
                    detail = (
                        f"target task {spec.target_dag_id} is at its concurrency "
                        "limit; waiting to trigger"
                    )
                    parked = _park_trigger_attempt(
                        session,
                        attempt,
                        run,
                        now=now,
                        spec=spec,
                        detail=detail,
                        log_path=log_path,
                        started=started,
                        operator_state={"conflict_audited": True},
                    )
                    if parked:
                        return None
                    append_log(
                        log_path,
                        failed_message(TRIGGER_TASK_OPERATOR, "attempt changed while parking"),
                        level="ERROR",
                    )
                    return AttemptStatus.FAILED, started, {}, True, True
                detail = f"target task {spec.target_dag_id} concurrency limit reached"
                append_log(log_path, failed_message(TRIGGER_TASK_OPERATOR, detail), level="ERROR")
                return (
                    AttemptStatus.FAILED,
                    started,
                    {"failure_cause": "concurrency_conflict"},
                    True,
                    True,
                )
            if problem is not None or child_id is None:
                reason = problem or "target task cannot be triggered"
                append_log(
                    log_path,
                    failed_message(TRIGGER_TASK_OPERATOR, reason),
                    level="ERROR",
                )
                return AttemptStatus.FAILED, started, {}, True, True
            append_log(
                log_path,
                f"{TRIGGER_TASK_OPERATOR}: triggered task {spec.target_dag_id} run {child_id}",
                level="INFO",
            )
        child = session.get(Run, child_id)
        if child is None:
            detail = f"child run {child_id} not found"
            append_log(log_path, failed_message(TRIGGER_TASK_OPERATOR, detail), level="ERROR")
            return (
                AttemptStatus.FAILED,
                started,
                {
                    "sensor_state": {
                        "child_run_id": child_id,
                        "target_dag_id": spec.target_dag_id,
                        "child_status": "missing",
                    }
                },
                True,
                True,
            )
        child_status = status_value(child.status)
        payload = trigger_xcom_payload(child_id, spec.target_dag_id, child_status)
        state_out: dict[str, object] = {
            "child_run_id": child_id,
            "target_dag_id": spec.target_dag_id,
            "child_status": child_status,
        }
        if not spec.wait_for_completion:
            return _trigger_task_success(
                session,
                run,
                node,
                attempt,
                log_path,
                payload,
                state_out,
                started,
            )
        if child_status not in {"success", "failed", "cancelled"}:
            detail = (
                f"waiting for task {spec.target_dag_id} run {child_id} "
                f"to finish (status: {child_status})"
            )
            parked = _park_trigger_attempt(
                session,
                attempt,
                run,
                now=now,
                spec=spec,
                detail=detail,
                log_path=log_path,
                started=started,
                operator_state={
                    "child_run_id": child_id,
                    "target_dag_id": spec.target_dag_id,
                },
            )
            if parked:
                return None
            append_log(
                log_path,
                failed_message(TRIGGER_TASK_OPERATOR, "attempt changed while parking"),
                level="ERROR",
            )
            return AttemptStatus.FAILED, started, {}, True, True
        if child_status == "success" or not spec.propagate_failure:
            return _trigger_task_success(
                session,
                run,
                node,
                attempt,
                log_path,
                payload,
                state_out,
                started,
            )
        detail = f"target task {spec.target_dag_id} run {child_id} ended {child_status}"
        append_log(log_path, failed_message(TRIGGER_TASK_OPERATOR, detail), level="ERROR")
        return AttemptStatus.FAILED, started, {"sensor_state": state_out}, True, True


def _park_trigger_attempt(
    session: Session,
    attempt: Attempt,
    run: Run,
    *,
    now: datetime,
    spec,
    detail: str,
    log_path,
    started: datetime,
    operator_state: dict[str, object],
) -> bool:
    try:
        return park_control_attempt(
            session,
            attempt,
            run,
            wake_at=now + timedelta(seconds=spec.poke_interval_seconds),
            operator_state=operator_state,
            summary=detail,
            log_path=log_path,
            first_started_at=started,
            soft_fail=False,
            hide_wake=False,
        )
    except SensorStateTooLarge as exc:
        append_log(log_path, str(exc), level="ERROR")
        return False


def _trigger_task_success(
    session: Session,
    run: Run,
    node: dict,
    attempt: Attempt,
    log_path,
    payload: dict[str, str],
    state_out: dict[str, object],
    started: datetime,
) -> tuple[AttemptStatus, datetime, dict[str, object], bool, bool]:
    try:
        append_log(log_path, xcom_line(payload), level="INFO")
    except XcomError as exc:
        append_log(
            log_path,
            f"{TRIGGER_TASK_OPERATOR} xcom skipped: {exc.reason}",
            level="WARN",
        )
    dag = session.get(Dag, run.dag_id)
    requested = bool(dag and dag.pass_output_to_downstream) or bool(
        node.get("pass_output_to_downstream", False)
    )
    if requested:
        _store_control_xcom(
            session,
            run_id=run.id,
            node_id=attempt.node_id or "",
            attempt_id=attempt.id,
            payload=payload,
        )
    append_log(
        log_path,
        exited_message(
            TRIGGER_TASK_OPERATOR,
            0,
            f"triggered task {payload['target_dag_id']} run "
            f"{payload['child_run_id']} ({payload['child_status']})",
        ),
        level="INFO",
    )
    return AttemptStatus.SUCCESS, started, {"sensor_state": state_out}, True, False


def _as_child_run_id(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and value > 0:
        return value
    if isinstance(value, str) and value.strip().isdigit():
        parsed = int(value.strip())
        return parsed if parsed > 0 else None
    return None


def _store_control_xcom(
    session: Session,
    *,
    run_id: int,
    node_id: str,
    attempt_id: int,
    payload: dict[str, object],
) -> None:
    session.execute(
        delete(AttemptXcom).where(
            AttemptXcom.run_id == run_id,
            AttemptXcom.node_id == node_id,
        )
    )
    for key, value in payload.items():
        if isinstance(value, bool):
            text, typed_json = ("true" if value else "false"), json.dumps(value)
        elif isinstance(value, (int, float)):
            text, typed_json = str(value), json.dumps(value)
        elif isinstance(value, str):
            text, typed_json = value, None
        else:
            continue
        session.add(
            AttemptXcom(
                run_id=run_id,
                node_id=node_id,
                key=key,
                value=text,
                typed_json=typed_json,
                attempt_id=attempt_id,
            )
        )


def _prune_unreachable(session: Session, run: Run, definition: object) -> None:
    """Settle queued attempts that branch decisions or trigger rules exclude.

    A node is skipped when a branch decision makes it unreachable (along with
    any downstream node whose rule propagates the skip), and cancelled when a
    failed or cancelled parent makes its ``trigger_rule`` impossible.
    Settlement repeats until stable so a skipped parent can settle its own
    downstream nodes in the same pass instead of waiting for the 300 s stall
    guard. ``all_done`` nodes are never pruned: they still run after a skip or
    failure.
    """
    decisions = facade("_decisions")(session, run.id, definition)
    reachable = reachable_node_ids(definition, decisions)
    if reachable is None:
        return
    branch_reachable = branch_only_reachable(definition, decisions)
    nodes = node_map(definition)
    changed = True
    while changed:
        changed = False
        current = facade("_current_attempts")(session, run.id)
        for node_id, attempt in current.items():
            if as_attempt_status(attempt.status) is not AttemptStatus.QUEUED:
                continue
            target = AttemptStatus.CANCELLED
            if node_id not in reachable:
                target = AttemptStatus.SKIPPED
                reason = (
                    "short_circuit"
                    if branch_reachable is not None and node_id in branch_reachable
                    else "branch"
                )
            else:
                parents = direct_parents(definition, node_id)
                statuses = [
                    status_value(current[parent].status)
                    for parent in parents
                    if parent in current
                ]
                rule = trigger_rule_of(nodes.get(node_id, {}))
                if cancelled_by_rule(rule, statuses):
                    reason = f"trigger rule {rule} is not satisfied"
                elif skipped_by_rule(rule, statuses):
                    target = AttemptStatus.SKIPPED
                    reason = f"trigger rule {rule} is not satisfied"
                else:
                    reason = None
            if reason is None:
                continue
            label = "skipped" if target is AttemptStatus.SKIPPED else "cancelled"
            values: dict[str, object] = {
                "status": target,
                "finished_at": datetime.now(timezone.utc),
                "error_summary": None,
            }
            if target is AttemptStatus.CANCELLED:
                values["error_summary"] = bounded_error_summary(f"cancelled: {reason}")
            result = session.execute(
                update(Attempt)
                .where(
                    Attempt.id == attempt.id,
                    Attempt.read_only.is_(False),
                    Attempt.status == AttemptStatus.QUEUED,
                )
                .values(**values)
            )
            if result.rowcount == 1:
                append_log(
                    attempt_log_file(run.dag_id, run.id, attempt.id),
                    f"{label}: {reason}",
                    level="INFO",
                )
                changed = True
        if changed:
            session.expire_all()


def _prune_after_python_branch(run_id: int, definition: object) -> None:
    """Settle queued work excluded by a just-finished Python Branch."""
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        if run is None:
            return
        facade("_prune_unreachable")(session, run, definition)
        session.commit()
