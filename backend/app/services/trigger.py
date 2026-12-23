"""User/API trigger lock for ``concurrency``.

``concurrency`` is the maximum number of queued or running formal runs.
Debug, try-run, and dry-run do not occupy a slot. This is not the worker
job-claim lock. A conflict does not start work and does not change the holder
run. It appends ``trigger_rejected`` and raises ``ConcurrencyConflict`` after
committing that audit row.

The check and the insert share one immediate transaction guarded by a
transaction-scoped PostgreSQL advisory lock, so two triggers cannot interleave.
"""

from __future__ import annotations

import logging
import threading
from datetime import datetime, timezone

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.database import get_session_factory, immediate_transaction
from app.errors import (
    BranchGraphError,
    ConcurrencyConflict,
    DagNotFound,
    DagVersionActive,
    DagVersionArchived,
    DagVersionMissing,
    DagVersionNotFound,
    DagVersionNotPublished,
    DisplayNameRequired,
    EmptyGraph,
    InputSchemaInvalid,
    Occupancy,
    RunNotFound,
    TaskDisabled,
    TriggerRuleInvalid,
)
from app.models.attempt import LOG_PATH_TEMPLATE, Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.access import AccessDenied, can_select_run_version
from app.services.audit_log import (
    TRIGGER,
    TRIGGER_REJECTED,
    VERSION_ACTIVATED,
    append_audit,
)
from app.services.connection_scope import connection_access_error
from app.services.connection_gate import connection_waits
from app.services.debug_retention import prune_debug_attempts
from app.services.execution import execute_claimed_run
from app.services.external_task_refs import (
    external_task_access_error,
    trigger_task_access_error,
)
from app.services.graph import (
    branch_edge_error,
    control_timeout_error,
    display_name_error,
    is_empty_graph,
    isolate_operator_node,
    limits_error,
    retry_settings_error,
)
from app.services.html_sanitize import sanitize_definition_html
from app.services.job_claim import claim_queued_run
from app.services.lifecycle import (
    active_formal_runs,
    load_attempts,
    status_value,
    utcnow,
)
from app.services.node_runs import node_mode_enabled
from app.services.rbac import Actor
from app.services.run_inputs import PinnedInputs, accept_inputs, input_schema_error
from app.services.serialization import run_payload
from app.services.trigger_rules import trigger_rule_error

logger = logging.getLogger("task_orchestrator.api")

_ON_DEMAND_POLL_SECONDS = 0.1


def trigger_locked_run(
    session: Session,
    dag_id: int,
    triggered_by: str,
    *,
    scheduled: bool = False,
    schedule_fire_key: str | None = None,
    scheduled_for: datetime | None = None,
    audit_conflict: bool = True,
    inputs: object = None,
    parent_run_id: int | None = None,
    trigger_depth: int | None = None,
    dag_version_id: int | None = None,
) -> dict:
    """Queue one formal run. The caller owns the immediate transaction.

    Scheduled fires pass ``schedule_fire_key`` and the fire's ``scheduled_for``.
    A repeated key is rejected by the unique column. ``audit_conflict`` is false
    when that fire was already recorded as blocked, so a retry does not append
    another rejection. ``inputs`` None is an empty object. Validation runs
    before the concurrency check. ``parent_run_id`` / ``trigger_depth`` record a
    ``trigger_task`` child's lineage; ``dag_version_id`` pins the active
    published version when the caller already resolved it.
    """
    return _trigger_locked(
        session,
        dag_id,
        triggered_by,
        dag_version_id,
        scheduled=scheduled,
        schedule_fire_key=schedule_fire_key,
        scheduled_for=scheduled_for,
        audit_conflict=audit_conflict,
        inputs=inputs,
        parent_run_id=parent_run_id,
        trigger_depth=trigger_depth,
    )


def trigger_dag(
    *,
    dag_id: int,
    triggered_by: str,
    dag_version_id: int | None = None,
    inputs: object = None,
    actor: Actor | None = None,
) -> dict:
    with immediate_transaction() as tx:
        try:
            payload = _trigger_locked(
                tx.session,
                dag_id,
                triggered_by,
                dag_version_id,
                inputs=inputs,
                actor=actor,
            )
        except ConcurrencyConflict:
            tx.commit()
            raise
        except TaskDisabled:
            tx.commit()
            raise
        tx.commit()
        return payload


def debug_dag(
    *,
    dag_id: int,
    triggered_by: str,
    definition: dict | None = None,
    dag_version_id: int | None = None,
    inputs: object = None,
    actor: Actor | None = None,
) -> dict:
    """Create a debug run and execute it in this request.

    An explicit ``dag_version_id`` runs that stored version. Otherwise a
    ``definition`` is snapshotted unpublished. With neither, the latest
    published non-archived version is used. An empty graph does not insert a run.
    The run is not left queued for the worker poll. Formal trigger still is.
    """
    if dag_version_id is None and definition is not None and is_empty_graph(definition):
        raise EmptyGraph()
    if definition is not None:
        _require_branch_edges(definition)
        _require_control_timeouts(definition)
        _require_display_names(definition)
        _require_input_schema(definition)
        _require_trigger_rules(definition)
        _require_limits(definition)
        _require_retry_settings(definition)
    with immediate_transaction() as tx:
        dag = tx.session.get(Dag, dag_id)
        if dag is None:
            raise DagNotFound(dag_id)
        version = _debug_version(tx.session, dag.id, definition, dag_version_id)
        _require_external_targets(tx.session, actor, dag.id, version.definition)
        _require_connection_scope(tx.session, actor, version.definition)
        pinned = accept_inputs(version.definition, inputs, try_node_id=None)
        payload = _queue_run(
            tx.session,
            dag,
            version,
            triggered_by,
            debug=True,
            inputs=pinned,
        )
        run_id = int(payload["id"])
        tx.commit()
    return _execute_on_demand(run_id)


def dry_run_dag(
    *,
    dag_id: int,
    triggered_by: str,
    definition: dict | None = None,
    dag_version_id: int | None = None,
    inputs: object = None,
    actor: Actor | None = None,
) -> dict:
    """Create a dry-run and execute it in this request. Operators are not started.

    Version choice matches debug: an explicit ``dag_version_id``, otherwise a
    ``definition`` snapshot, otherwise the latest published non-archived
    version. The run is marked ``dry_run`` and stays on the debug path so it
    does not count toward ``concurrency`` or enter formal history.
    """
    if dag_version_id is None and definition is not None and is_empty_graph(definition):
        raise EmptyGraph()
    if definition is not None:
        _require_branch_edges(definition)
        _require_control_timeouts(definition)
        _require_display_names(definition)
        _require_input_schema(definition)
        _require_trigger_rules(definition)
        _require_limits(definition)
        _require_retry_settings(definition)
    with immediate_transaction() as tx:
        dag = tx.session.get(Dag, dag_id)
        if dag is None:
            raise DagNotFound(dag_id)
        version = _debug_version(tx.session, dag.id, definition, dag_version_id)
        _require_external_targets(tx.session, actor, dag.id, version.definition)
        _require_connection_scope(tx.session, actor, version.definition)
        pinned = accept_inputs(version.definition, inputs, try_node_id=None)
        payload = _queue_run(
            tx.session,
            dag,
            version,
            triggered_by,
            debug=True,
            dry_run=True,
            inputs=pinned,
        )
        run_id = int(payload["id"])
        tx.commit()
    return _execute_on_demand(run_id)


def try_run_node(
    *,
    dag_id: int,
    triggered_by: str,
    node_id: str,
    definition: dict | None = None,
    dag_version_id: int | None = None,
    inputs: object = None,
    actor: Actor | None = None,
) -> dict:
    """Queue a debug run of one operator node.

    The start node is refused. The single-node snapshot is unpublished, so the
    run stays on the debug path and does not count toward ``concurrency``. An explicit
    ``dag_version_id`` wins over ``definition``. With neither, the node is taken
    from the latest published non-archived version.
    """
    with immediate_transaction() as tx:
        dag = tx.session.get(Dag, dag_id)
        if dag is None:
            raise DagNotFound(dag_id)
        if definition is not None and dag_version_id is None:
            _require_display_names(definition)
            _require_input_schema(definition)
        graph, source_id = _try_source(tx.session, dag.id, definition, dag_version_id)
        isolated = isolate_operator_node(graph, node_id)
        if definition is not None and dag_version_id is None:
            _require_limits(isolated)
            _require_retry_settings(isolated)
        _require_external_targets(tx.session, actor, dag.id, isolated)
        _require_connection_scope(tx.session, actor, isolated)
        _require_trigger_rules(isolated)
        pinned = accept_inputs(isolated, inputs, try_node_id=node_id)
        version = append_version(tx.session, dag.id, isolated, published=False)
        payload = _queue_run(
            tx.session,
            dag,
            version,
            triggered_by,
            debug=True,
            try_node_id=node_id,
            source_version_id=source_id,
            inputs=pinned,
        )
        prune_debug_attempts(
            tx.session,
            dag_id=dag.id,
            node_id=node_id,
            actor=triggered_by,
        )
        tx.commit()
        return payload


def _require_branch_edges(definition: object) -> None:
    problem = branch_edge_error(definition)
    if problem:
        raise BranchGraphError(problem)


def _require_control_timeouts(definition: object) -> None:
    """Control nodes are inline and cannot carry a deadline."""
    problem = control_timeout_error(definition)
    if problem:
        raise BranchGraphError(problem)


def _require_limits(definition: object) -> None:
    """A new definition is refused before it can carry an unusable timeout."""
    problem = limits_error(definition)
    if problem:
        raise BranchGraphError(problem)


def _require_retry_settings(definition: object) -> None:
    """Refuse invalid retry delay/backoff settings before a definition runs."""
    problem = retry_settings_error(definition)
    if problem:
        raise BranchGraphError(problem)


def _require_trigger_rules(definition: object) -> None:
    """Only the three Airflow-style rules are accepted."""
    problem = trigger_rule_error(definition)
    if problem:
        raise TriggerRuleInvalid(problem)


def _require_display_names(definition: object) -> None:
    problem = display_name_error(definition)
    if problem:
        raise DisplayNameRequired(problem)


def _require_external_targets(
    session: Session,
    actor: Actor | None,
    dag_id: int,
    definition: object,
) -> None:
    """Refuse a manual debug/dry/try/trigger whose actor cannot use a target.

    Scheduled and other actor-less callers keep the authorization recorded when
    the version was published; only a current actor is re-checked here.
    """
    if actor is None:
        return
    problem = external_task_access_error(session, actor, definition)
    if problem is not None:
        raise AccessDenied(403, problem)
    problem = trigger_task_access_error(session, actor, definition, dag_id=dag_id)
    if problem is not None:
        raise AccessDenied(403, problem)


def _require_connection_scope(
    session: Session,
    actor: Actor | None,
    definition: object,
) -> None:
    """Refuse an execution that resolves a connection the actor may not use.

    This runs against the live team scope for every debug, dry-run, try-run,
    and manual trigger, including stored published versions. Scheduled runs
    have no actor and keep the authorization recorded when published. The
    worker repeats the check on the final rendered reference before execution.
    """
    if actor is None:
        return
    problem = connection_access_error(session, actor, definition)
    if problem is not None:
        raise AccessDenied(403, problem)


def _require_input_schema(definition: object) -> None:
    problem = input_schema_error(definition)
    if not problem:
        return
    where, separator, reason = problem.partition(": ")
    if not separator:
        where, reason = "inputs", problem
    raise InputSchemaInvalid(where, reason)


def next_version_number(session: Session, dag_id: int) -> int:
    """Next version number across all rows, including unpublished snapshots."""
    current = session.scalar(
        select(func.max(DagVersion.version)).where(DagVersion.dag_id == dag_id)
    )
    return int(current or 0) + 1


def append_version(
    session: Session,
    dag_id: int,
    definition: dict,
    *,
    published: bool,
) -> DagVersion:
    version = DagVersion(
        dag_id=dag_id,
        version=next_version_number(session, dag_id),
        definition=sanitize_definition_html(definition),
        published=published,
    )
    session.add(version)
    session.flush()
    return version


def archive_version(session: Session, dag_id: int, dag_version_id: int) -> DagVersion:
    """Mark one published version archived. The row and its runs stay.

    Already archived is a no-op. Unpublished debug snapshots are refused.
    The currently active version is refused; switch active first. Older and
    newer non-active versions can be archived. There is no unarchive.
    """
    dag = session.get(Dag, dag_id)
    if dag is None:
        raise DagNotFound(dag_id)
    version = session.get(DagVersion, dag_version_id)
    if version is None or version.dag_id != dag_id:
        raise DagVersionNotFound(dag_version_id)
    if not version.published:
        raise DagVersionNotPublished(dag_version_id)
    if version.archived:
        return version
    active = resolve_active_version(session, dag)
    if active is not None and active.id == version.id:
        raise DagVersionActive(dag_version_id)
    version.archived = True
    session.flush()
    return version


def resolve_active_version(session: Session, dag: Dag) -> DagVersion | None:
    """Return the active published non-empty version, or the legacy fallback.

    A legacy database has ``active_version_id IS NULL``; it falls back to the
    newest published non-archived non-empty version so upgrades do not change
    what runs. An explicit pointer that is stale, archived, empty, or belongs
    to another task falls back the same way.
    """
    if dag.active_version_id is not None:
        active = session.get(DagVersion, dag.active_version_id)
        if (
            active is not None
            and active.dag_id == dag.id
            and active.published
            and not active.archived
            and not is_empty_graph(active.definition)
        ):
            return active
    return _latest_selectable(session, dag.id, published_only=True)


def activate_version(
    session: Session,
    dag_id: int,
    version_id: int,
    *,
    actor_name: str,
) -> DagVersion:
    """Promote one published, non-archived, non-empty version to active."""
    dag = session.get(Dag, dag_id)
    if dag is None:
        raise DagNotFound(dag_id)
    version = session.get(DagVersion, version_id)
    if version is None or version.dag_id != dag_id:
        raise DagVersionNotFound(version_id)
    if version.archived:
        raise DagVersionArchived(version_id)
    if not version.published:
        raise DagVersionNotPublished(version_id)
    if is_empty_graph(version.definition):
        raise EmptyGraph()
    previous_active_id = dag.active_version_id
    dag.active_version_id = version.id
    session.flush()
    append_audit(
        session,
        actor=actor_name,
        action=VERSION_ACTIVATED,
        resource_type="dag",
        resource_id=str(dag.id),
        detail={
            "dag_id": dag.id,
            "dag_version_id": version.id,
            "version": version.version,
            "previous_active_version_id": previous_active_id,
        },
    )
    return version


def _debug_version(
    session: Session,
    dag_id: int,
    definition: dict | None,
    dag_version_id: int | None,
) -> DagVersion:
    if dag_version_id is not None:
        version = resolve_run_version(session, dag_id, dag_version_id, published_only=False)
    elif definition is not None:
        return append_version(session, dag_id, definition, published=False)
    else:
        version = resolve_run_version(session, dag_id, None, published_only=True)
    if is_empty_graph(version.definition):
        raise EmptyGraph()
    return version


def _try_source(
    session: Session,
    dag_id: int,
    definition: dict | None,
    dag_version_id: int | None,
) -> tuple[object, int | None]:
    if dag_version_id is not None:
        version = resolve_run_version(session, dag_id, dag_version_id, published_only=False)
        return version.definition, version.id
    if definition is not None:
        return definition, None
    version = resolve_run_version(session, dag_id, None, published_only=True)
    return version.definition, version.id


def _trigger_locked(
    session: Session,
    dag_id: int,
    triggered_by: str,
    dag_version_id: int | None,
    *,
    scheduled: bool = False,
    schedule_fire_key: str | None = None,
    scheduled_for: datetime | None = None,
    audit_conflict: bool = True,
    inputs: object = None,
    actor: Actor | None = None,
    parent_run_id: int | None = None,
    trigger_depth: int | None = None,
) -> dict:
    dag = session.get(Dag, dag_id)
    if dag is None:
        raise DagNotFound(dag_id)
    if not dag.is_enabled:
        detail: dict[str, object] = {"reason": "task_disabled"}
        if scheduled:
            detail["scheduled"] = True
        if schedule_fire_key is not None:
            detail["fire_key"] = schedule_fire_key
        append_audit(
            session,
            actor=triggered_by,
            action=TRIGGER_REJECTED,
            resource_type="dag",
            resource_id=str(dag.id),
            detail=detail,
        )
        raise TaskDisabled(dag.id)
    version = resolve_run_version(session, dag.id, dag_version_id, published_only=True)
    if (
        dag_version_id is not None
        and actor is not None
        and not can_select_run_version(session, actor, dag.id)
    ):
        active = resolve_active_version(session, dag)
        if active is None or version.id != active.id:
            raise AccessDenied(
                403, "Only admins and editors can run a non-active version."
            )
    _require_external_targets(session, actor, dag.id, version.definition)
    _require_connection_scope(session, actor, version.definition)
    _require_control_timeouts(version.definition)
    if is_empty_graph(version.definition):
        if dag_version_id is None:
            raise DagVersionMissing(dag_id)
        raise EmptyGraph()
    pinned = accept_inputs(version.definition, inputs, try_node_id=None)
    occupants = active_formal_runs(session, dag.id)
    if len(occupants) >= dag.concurrency:
        holder = occupants[0]
        occupancy = Occupancy(
            run_id=holder.id,
            status=status_value(holder.status),
            triggered_by=holder.triggered_by,
        )
        if audit_conflict:
            detail: dict[str, object] = {
                "reason": "concurrency",
                "concurrency": dag.concurrency,
                "holder": occupancy.as_dict(),
            }
            if schedule_fire_key is not None:
                detail["scheduled"] = True
                detail["fire_key"] = schedule_fire_key
            append_audit(
                session,
                actor=triggered_by,
                action=TRIGGER_REJECTED,
                resource_type="dag",
                resource_id=str(dag.id),
                detail=detail,
            )
        raise ConcurrencyConflict(occupancy)
    return _queue_run(
        session,
        dag,
        version,
        triggered_by,
        debug=False,
        scheduled=scheduled,
        schedule_fire_key=schedule_fire_key,
        scheduled_for=scheduled_for,
        inputs=pinned,
        parent_run_id=parent_run_id,
        trigger_depth=trigger_depth,
    )


def is_formally_published(session: Session, dag_id: int) -> bool:
    rows = session.scalars(
        select(DagVersion).where(
            DagVersion.dag_id == dag_id,
            DagVersion.published.is_(True),
            DagVersion.archived.is_(False),
        )
    ).all()
    return any(not is_empty_graph(row.definition) for row in rows)


def resolve_run_version(
    session: Session,
    dag_id: int,
    dag_version_id: int | None,
    *,
    published_only: bool,
) -> DagVersion:
    if dag_version_id is not None:
        version = session.get(DagVersion, dag_version_id)
        if version is None or version.dag_id != dag_id:
            raise DagVersionNotFound(dag_version_id)
        if version.archived:
            raise DagVersionArchived(dag_version_id)
        if published_only and not version.published:
            raise DagVersionNotPublished(dag_version_id)
        return version
    if published_only:
        dag = session.get(Dag, dag_id)
        version = resolve_active_version(session, dag) if dag is not None else None
    else:
        version = _latest_selectable(session, dag_id, published_only=False)
    if version is None:
        raise DagVersionMissing(dag_id)
    return version


def _latest_selectable(
    session: Session,
    dag_id: int,
    *,
    published_only: bool,
) -> DagVersion | None:
    query = select(DagVersion).where(
        DagVersion.dag_id == dag_id,
        DagVersion.archived.is_(False),
    )
    if published_only:
        query = query.where(DagVersion.published.is_(True))
    rows = session.scalars(
        query.order_by(DagVersion.version.desc(), DagVersion.id.desc())
    ).all()
    for row in rows:
        if not is_empty_graph(row.definition):
            return row
    return None


def _execute_on_demand(run_id: int) -> dict:
    """Claim this debug or dry-run and execute it before the response returns."""
    claimed = claim_queued_run(run_id)
    if claimed is None:
        return _reload_run_payload(run_id)

    def execute() -> None:
        try:
            execute_claimed_run(claimed)
        except Exception:
            logger.exception("on-demand execution failed for run %s", run_id)

    worker = threading.Thread(target=execute, name=f"on-demand-run-{run_id}", daemon=True)
    worker.start()
    while True:
        worker.join(_ON_DEMAND_POLL_SECONDS)
        if not worker.is_alive() or _parked(run_id):
            return _reload_run_payload(run_id)


def _parked(run_id: int) -> bool:
    with get_session_factory()() as session:
        return bool(connection_waits(session, run_id))


def _naive_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def _reload_run_payload(run_id: int) -> dict:
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        if run is None:
            raise RunNotFound(run_id)
        version = session.get(DagVersion, run.dag_version_id)
        return run_payload(
            run,
            load_attempts(session, run.id),
            version,
            connection_waits(session, run.id),
            session=session,
        )


def _queue_run(
    session: Session,
    dag: Dag,
    version: DagVersion,
    triggered_by: str,
    *,
    debug: bool,
    inputs: PinnedInputs,
    try_node_id: str | None = None,
    source_version_id: int | None = None,
    dry_run: bool = False,
    scheduled: bool = False,
    schedule_fire_key: str | None = None,
    scheduled_for: datetime | None = None,
    parent_run_id: int | None = None,
    trigger_depth: int | None = None,
) -> dict:
    depth = 0 if trigger_depth is None else int(trigger_depth)
    run = Run(
        dag_id=dag.id,
        dag_version_id=version.id,
        status=RunStatus.QUEUED,
        triggered_by=triggered_by,
        created_at=utcnow(),
        debug=debug,
        try_node_id=try_node_id,
        dry_run=dry_run,
        scheduled=scheduled,
        schedule_fire_key=schedule_fire_key,
        scheduled_for=_naive_utc(scheduled_for),
        parent_run_id=parent_run_id,
        trigger_depth=depth,
        # Snapshot the flag when the run is queued. Debug, try-run, and
        # dry-run stay sequential regardless of the flag. NODE_LEVEL_CONCURRENCY
        # defaults to 1, so a formal run is node-mode unless it is set to 0.
        node_mode=(not debug and not dry_run and node_mode_enabled()),
    )
    session.add(run)
    inputs.attach(session, run)
    attempt = Attempt(
        run_id=run.id,
        node_id=None,
        attempt_number=1,
        status=RunStatus.QUEUED,
        created_at=utcnow(),
    )
    session.add(attempt)
    session.flush()
    attempt.log_path = LOG_PATH_TEMPLATE.format(
        dag_id=dag.id,
        run_id=run.id,
        attempt_id=attempt.id,
    )
    session.flush()
    detail: dict[str, object] = {
        "dag_id": dag.id,
        "status": RunStatus.QUEUED.value,
        "dag_version_id": version.id,
    }
    if debug:
        detail["debug"] = True
    if dry_run:
        detail["dry_run"] = True
    if scheduled:
        detail["scheduled"] = True
    if schedule_fire_key is not None:
        detail["fire_key"] = schedule_fire_key
    if try_node_id is not None:
        detail["try_run"] = True
        detail["node_id"] = try_node_id
    if source_version_id is not None:
        detail["source_dag_version_id"] = source_version_id
    if inputs.names:
        detail["inputs"] = inputs.names
    if parent_run_id is not None:
        detail["parent_run_id"] = parent_run_id
        detail["trigger_depth"] = depth
    append_audit(
        session,
        actor=triggered_by,
        action=TRIGGER,
        resource_type="run",
        resource_id=str(run.id),
        detail=detail,
    )
    return run_payload(
        run,
        load_attempts(session, run.id),
        version,
        connection_waits(session, run.id),
        session=session,
    )
