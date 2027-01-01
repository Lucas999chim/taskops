"""Helpers shared by more than one API router module."""

from __future__ import annotations

from fastapi import HTTPException, Request
from sqlalchemy import func, or_, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.api.deps import (
    current_actor,
    require,
)
from app.api.pagination import PageParams, count_rows, page_payload
from app.database import immediate_transaction
from app.errors import (
    BranchGraphError,
    DagNotFound,
    DagVersionArchived,
    DagVersionMissing,
    DagVersionNotFound,
    DagVersionNotPublished,
    DisplayNameRequired,
    EmptyGraph,
    InputSchemaInvalid,
    InputsRejected,
    InvalidTransition,
    RunNotFound,
    StartNodeTryRun,
    TaskDisabled,
    TriggerRuleInvalid,
    TryNodeMissing,
    TryNodeNotOperator,
)
from app.models.access import (
    TaskFolder,
)
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import ListKind, Run, RunStatus
from app.services.access import (
    AccessDenied,
    can_select_run_version,
    can_view_run_dag,
    is_global_admin,
    is_service_account,
    require_task_perm,
    service_account_permissions,
    task_permissions,
    visible_dag_ids,
)
from app.services.audit_log import RUN_CANCELLED, RUN_COMPLETED, append_audit
from app.services.connection_gate import connection_waits
from app.services.failure_alerts import failure_alerts_payload
from app.services.graph import (
    is_empty_graph,
)
from app.services.lifecycle import as_status, load_attempts, transition_run
from app.services.manual_marks import manual_marks_by_run
from app.services.node_executor import cancel_node_mode_run
from app.services.rbac import Actor
from app.services.schedule import (
    summarize_schedule,
)
from app.services.serialization import (
    dag_payload,
    run_payload,
    run_summary_payload,
    strip_run_definition,
    strip_run_node_structure,
    strip_run_summary_node_ids,
    version_payload,
)
from app.services.service_accounts import granted_published_task
from app.services.trigger import (
    is_formally_published,
    next_version_number,
    resolve_active_version,
)

_TRANSITION_LOCK_TIMEOUT_MS = 2_000


def _raise_queue_error(exc: Exception) -> None:
    if isinstance(exc, AccessDenied):
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from None
    if isinstance(exc, DagNotFound):
        raise HTTPException(status_code=404, detail="dag not found") from None
    if isinstance(exc, TaskDisabled):
        raise HTTPException(status_code=409, detail="Task is disabled.") from None
    if isinstance(exc, DagVersionNotFound):
        raise HTTPException(status_code=404, detail="version not found") from None
    if isinstance(exc, DagVersionArchived):
        raise HTTPException(status_code=400, detail="version is archived") from None
    if isinstance(exc, DagVersionNotPublished):
        raise HTTPException(
            status_code=400,
            detail="This version is not published and cannot be run formally. You can debug or dry-run it.",
        ) from None
    if isinstance(exc, DagVersionMissing):
        raise HTTPException(
            status_code=400,
            detail="This task is unpublished. You can only edit, debug, and dry-run it.",
        ) from None
    if isinstance(exc, EmptyGraph):
        raise HTTPException(status_code=400, detail="empty graph") from None
    if isinstance(exc, BranchGraphError):
        raise HTTPException(status_code=400, detail=exc.detail) from None
    if isinstance(exc, DisplayNameRequired):
        raise HTTPException(status_code=400, detail=exc.detail) from None
    if isinstance(exc, TriggerRuleInvalid):
        raise HTTPException(status_code=422, detail=exc.detail) from None
    if isinstance(exc, InputsRejected):
        raise HTTPException(
            status_code=422,
            detail={
                "message": "inputs rejected",
                "reason": "inputs_invalid",
                "errors": [error.as_dict() for error in exc.errors],
            },
        ) from None
    if isinstance(exc, InputSchemaInvalid):
        if exc.reason == "node not found":
            raise HTTPException(status_code=404, detail="node not found") from None
        raise HTTPException(status_code=400, detail=str(exc)) from None
    if isinstance(exc, StartNodeTryRun):
        raise HTTPException(status_code=400, detail="start node cannot be try-run") from None
    if isinstance(exc, TryNodeMissing):
        raise HTTPException(status_code=400, detail="node not found") from None
    if isinstance(exc, TryNodeNotOperator):
        raise HTTPException(status_code=400, detail="node is not an operator") from None


def _dag_runs(
    dag_id: int,
    actor,
    session: Session,
    page: PageParams,
    *,
    debug: bool,
    dry_run: bool = False,
) -> dict:
    dag = session.get(Dag, dag_id)
    if dag is None:
        raise HTTPException(status_code=404, detail="dag not found")
    if dry_run:
        kind: ListKind = "dry"
    elif debug:
        kind = "debug"
    else:
        kind = "formal"
    query = (
        select(Run, DagVersion.version)
        .join(DagVersion, DagVersion.id == Run.dag_version_id)
        .where(Run.dag_id == dag_id, Run.listed_as(kind))
    )
    query = _visible_runs(query, actor, session, kind)
    ordered = query.order_by(Run.id.desc())
    total = count_rows(session, ordered)
    rows = session.execute(ordered.limit(page.limit).offset(page.offset)).all()
    permissions = task_permissions(session, actor, dag)
    show_node_ids = can_view_run_dag(actor, permissions)
    marks_by_run = manual_marks_by_run(session, [row.id for row, _number in rows])
    items = []
    for row, number in rows:
        item = run_summary_payload(
            row,
            version=number,
            manual_marks=marks_by_run.get(row.id),
        )
        if not show_node_ids:
            strip_run_summary_node_ids(item)
        items.append(item)
    return page_payload(items, total=total, limit=page.limit, offset=page.offset)


def _dag_body(
    dag: Dag,
    latest: Run | None,
    *,
    published: bool,
    version: int | None = None,
    permissions: frozenset[str] | None = None,
    folder_name: str | None = None,
    active_version_id: int | None = None,
    active_version: int | None = None,
    can_select_version: bool = False,
) -> dict:
    payload = dag_payload(dag, latest, published=published, version=version)
    payload.update(summarize_schedule(dag, published=published))
    payload["folder_id"] = dag.folder_id
    payload["folder_name"] = folder_name
    payload["permissions"] = sorted(permissions or ())
    payload["active_version_id"] = active_version_id
    payload["active_version"] = active_version
    payload["can_select_version"] = bool(can_select_version)
    return payload


def _one_dag_body(
    session: Session,
    dag: Dag,
    latest: Run | None,
    *,
    published: bool,
    permissions: frozenset[str] | None = None,
    folder_name: str | None = None,
    actor: Actor | None = None,
) -> dict:
    version = None
    if latest is not None:
        version = _version_numbers(session, [latest]).get(latest.dag_version_id)
    if folder_name is None and dag.folder_id is not None:
        folder = session.get(TaskFolder, dag.folder_id)
        folder_name = folder.name if folder is not None else None
    active = resolve_active_version(session, dag)
    payload = _dag_body(
        dag,
        latest,
        published=published,
        version=version,
        permissions=permissions,
        folder_name=folder_name,
        active_version_id=active.id if active is not None else None,
        active_version=active.version if active is not None else None,
        can_select_version=(
            can_select_run_version(session, actor, dag.id) if actor is not None else False
        ),
    )
    # Includes unpublished debug/try-run snapshots, so a Publish preview can
    # match the version number the next POST /dags/{id}/versions will create.
    payload["next_version"] = next_version_number(session, dag.id)
    if actor is not None and (
        is_global_admin(actor) or "task.edit" in (permissions or frozenset())
    ):
        payload["failure_alerts"] = failure_alerts_payload(dag)
    if (
        actor is not None
        and isinstance(payload.get("latest_run"), dict)
        and not can_view_run_dag(actor, permissions or ())
    ):
        strip_run_summary_node_ids(payload["latest_run"])
    return payload


def _active_versions_for(session: Session, dags: list[Dag]) -> dict[int, DagVersion | None]:
    """Resolve active versions for a list endpoint in one ordered query."""
    if not dags:
        return {}
    ids = [dag.id for dag in dags]
    rows = session.scalars(
        select(DagVersion)
        .where(
            DagVersion.dag_id.in_(ids),
            DagVersion.published.is_(True),
            DagVersion.archived.is_(False),
        )
        .order_by(DagVersion.version.desc(), DagVersion.id.desc())
    ).all()
    latest: dict[int, DagVersion] = {}
    valid_by_id: dict[int, DagVersion] = {}
    for row in rows:
        if is_empty_graph(row.definition):
            continue
        valid_by_id[row.id] = row
        latest.setdefault(row.dag_id, row)
    resolved: dict[int, DagVersion | None] = {}
    for dag in dags:
        explicit = (
            valid_by_id.get(dag.active_version_id)
            if dag.active_version_id is not None
            else None
        )
        if explicit is not None and explicit.dag_id == dag.id:
            resolved[dag.id] = explicit
        else:
            resolved[dag.id] = latest.get(dag.id)
    return resolved


def _can_select_with_permissions(
    actor: Actor,
    permissions: frozenset[str],
) -> bool:
    if is_global_admin(actor) or actor.role == "developer":
        return True
    return "task.select_version" in permissions


def _version_numbers(session: Session, runs: list[Run]) -> dict[int, int]:
    ids = {run.dag_version_id for run in runs}
    if not ids:
        return {}
    rows = session.execute(
        select(DagVersion.id, DagVersion.version).where(DagVersion.id.in_(ids))
    ).all()
    return {row.id: int(row.version) for row in rows}


def _visible_runs(query, actor, session: Session, kind: ListKind):
    if is_global_admin(actor):
        return query
    if actor.service_account_id is not None:
        return query.where(Run.triggered_by == actor.username)
    ids = visible_dag_ids(session, actor)
    if not ids:
        return query.where(False)
    return query.where(Run.dag_id.in_(ids))


def _formal_visible_to(owner: str):
    """Own formal runs, plus scheduled runs of tasks this user can read."""
    return or_(Run.triggered_by == owner, Run.scheduled.is_(True))


def _is_published(session: Session, dag_id: int) -> bool:
    return is_formally_published(session, dag_id)


def _require_service_task(
    session: Session,
    actor: Actor,
    dag_id: int,
    permission: str = "task.view",
) -> None:
    account_id = actor.service_account_id
    if account_id is None or not granted_published_task(session, account_id, dag_id):
        raise HTTPException(status_code=403, detail="forbidden")
    if permission not in service_account_permissions(session, account_id):
        raise HTTPException(status_code=403, detail="forbidden")


def _run_reader(request: Request) -> Actor:
    """Humans need read_runs. A service account is limited to runs it started."""
    actor = current_actor(request)
    if actor.service_account_id is not None:
        return actor
    return require(request, "read_runs")


def require_task_perm_new_session(
    dag_id: int, actor: Actor, permission: str
) -> frozenset[str]:
    """Check a task permission when the caller will open its own transaction."""
    from app.database import get_session_factory

    session = get_session_factory()()
    try:
        _dag, permissions = require_task_perm(session, actor, dag_id, permission)
        return permissions
    finally:
        session.close()


def apply_run_dag_visibility(
    payload: dict, actor: Actor, permissions: frozenset[str]
) -> dict:
    """Strip run graph details the caller is not allowed to see.

    Service accounts keep the existing machine boundary: the graph snapshot is
    always removed even when their bound role includes ``task.view_dag``. Human
    callers without an effective ``task.view_dag`` on the run's task lose the
    snapshot and every per-node attempt detail; Global Admins always keep both.
    """
    if actor.service_account_id is not None:
        return strip_run_definition(payload)
    if not can_view_run_dag(actor, permissions):
        return strip_run_node_structure(payload)
    return payload


def _service_version_payload(row: DagVersion, *, is_active: bool = False) -> dict:
    payload = version_payload(row, is_active=is_active)
    payload.pop("definition", None)
    return payload


def _published_ids(session: Session) -> set[int]:
    rows = session.scalars(
        select(DagVersion).where(
            DagVersion.published.is_(True),
            DagVersion.archived.is_(False),
        )
    ).all()
    return {row.dag_id for row in rows if not is_empty_graph(row.definition)}


def _latest_run(session: Session, dag_id: int, owner: str | None = None) -> Run | None:
    query = select(Run).where(Run.dag_id == dag_id, Run.listed_as("formal"))
    if owner is not None:
        query = query.where(_formal_visible_to(owner))
    return session.scalar(query.order_by(Run.id.desc()).limit(1))


def _with_latest_runs(
    session: Session,
    dags: list[Dag],
    owner: str | None = None,
) -> list[tuple[Dag, Run | None]]:
    if not dags:
        return []
    ids = [dag.id for dag in dags]
    filters = [Run.dag_id.in_(ids), Run.listed_as("formal")]
    if owner is not None:
        filters.append(_formal_visible_to(owner))
    latest_id = (
        select(Run.dag_id, func.max(Run.id).label("run_id"))
        .where(*filters)
        .group_by(Run.dag_id)
        .subquery()
    )
    rows = session.scalars(select(Run).join(latest_id, Run.id == latest_id.c.run_id)).all()
    by_dag = {row.dag_id: row for row in rows}
    return [(dag, by_dag.get(dag.id)) for dag in dags]


def _transition(
    session: Session,
    run_id: int,
    target: RunStatus,
    *,
    actor: str = "system",
) -> dict:
    """Run one transition under a short write-lock transaction.

    Cancel and complete used to upgrade the request's deferred transaction on
    the first UPDATE, so a competing writer could stall the request on a lock
    and then return 500. Release the request's read transaction, take the
    advisory lock up front, and fail fast with 503 if another critical section
    holds it.
    """
    session.rollback()
    try:
        with immediate_transaction(timeout_ms=_TRANSITION_LOCK_TIMEOUT_MS) as tx:
            previous_status = ""
            for attempt in range(3):
                run = tx.session.get(Run, run_id)
                if run is None:
                    raise HTTPException(status_code=404, detail="run not found")
                previous_status = as_status(run.status).value
                try:
                    if (
                        target is RunStatus.CANCELLED
                        and bool(run.node_mode)
                        and as_status(run.status) is RunStatus.RUNNING
                    ):
                        # Node mode: the API never owns the child process. It marks
                        # the run cancelled and requests cancel on running nodes;
                        # each slot kills its own process group and writes the
                        # attempt's terminal status.
                        updated = cancel_node_mode_run(tx.session, run)
                    else:
                        updated = transition_run(tx.session, run, target)
                    break
                except InvalidTransition as exc:
                    # Node-mode activation claims a queued run without the shared
                    # advisory lock. If that queued -> running commit lands between
                    # our read and conditional UPDATE, re-read the committed run and
                    # re-evaluate the transition; cancel is valid from both states.
                    if exc.lost_update and attempt < 2:
                        tx.session.expire_all()
                        continue
                    raise HTTPException(
                        status_code=400,
                        detail={
                            "message": "invalid transition",
                            "current": exc.current.value,
                            "target": exc.target.value,
                        },
                    ) from None
                except RunNotFound:
                    raise HTTPException(status_code=404, detail="run not found") from None
            version = tx.session.get(DagVersion, updated.dag_version_id)
            payload = run_payload(
                updated,
                load_attempts(tx.session, updated.id),
                version,
                connection_waits(tx.session, updated.id),
                session=tx.session,
            )
            append_audit(
                tx.session,
                actor=actor,
                action=RUN_CANCELLED if target is RunStatus.CANCELLED else RUN_COMPLETED,
                resource_type="run",
                resource_id=str(updated.id),
                detail={
                    "dag_id": updated.dag_id,
                    "from_status": previous_status,
                    "status": target.value,
                },
            )
            tx.commit()
            return payload
    except OperationalError:
        raise HTTPException(
            status_code=503,
            detail="run is busy, retry",
            headers={"Retry-After": "1"},
        ) from None
