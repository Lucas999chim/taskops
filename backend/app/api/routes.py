"""Dag trigger, run transitions, Clear, and audit reads.

Audit business writes stay append-only. Admin purge is a separate path.

Trigger uses the concurrency lock. Cancel and complete use the state machine.
Clear reopens a terminal run on the same id. None of these paths claim a
queued run; that is the worker's job-claim lock.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from typing import Never

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response
from sqlalchemy import Text, cast, func, or_, select
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session

from app.api.deps import (
    current_actor,
    forbid_run_mutate,
    forbid_run_read,
    forbid_unpublished,
    require,
    require_any,
    require_session,
)
from app.api.service_account_routes import router as service_account_router
from app.api.pagination import PageParams, count_rows, get_page_params, page_payload
from app.config import get_settings
from app.database import get_db, immediate_transaction
from app.errors import (
    ClearRejected,
    ConcurrencyConflict,
    DagNotFound,
    DagVersionArchived,
    DagVersionIsLatest,
    DagVersionMissing,
    DagVersionNotFound,
    DagVersionNotPublished,
    BranchGraphError,
    DesignLeaseLost,
    DesignLocked,
    DisplayNameRequired,
    EmptyGraph,
    GuardedAction,
    InputSchemaInvalid,
    InputsRejected,
    InvalidLeaseKey,
    ScheduleRejected,
    InvalidTransition,
    RunNotFound,
    StartNodeTryRun,
    TriggerRuleInvalid,
    TryNodeMissing,
    TryNodeNotOperator,
)
from app.models.attempt import Attempt
from app.models.access import (
    FolderAcl,
    LocalUser,
    RbacRole,
    TaskAcl,
    TaskFolder,
    Team,
    TeamMember,
)
from app.models.audit import Audit
from app.models.auth_session import AuthSession
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.data_source import DataSource
from app.models.host import Host
from app.models.http_connection import HttpConnection
from app.models.smtp_connection import SmtpConnection
from app.models.login_whitelist import LoginWhitelistEntry
from app.models.role_mapping import RoleMapping, RoleName
from app.models.run import ListKind, Run, RunStatus
from app.models.user_identity import UserIdentity
from app.models.schedule_fire import ScheduleFire
from app.schemas import (
    ClearCreate,
    CompleteCreate,
    DagCreate,
    DagUpdate,
    DagVersionCreate,
    DraftWrite,
    DebugCreate,
    DryRunCreate,
    TryRunCreate,
    NodeBatchClearCreate,
    DataSourceCreate,
    DataSourceUpdate,
    HostCreate,
    HostUpdate,
    HttpConnectionCreate,
    HttpConnectionUpdate,
    SmtpConnectionCreate,
    SmtpConnectionUpdate,
    AuditPurgeCreate,
    LoginWhitelistCreate,
    RoleMappingCreate,
    AclWrite,
    FolderCreate,
    FolderUpdate,
    LocalUserCreate,
    LocalUserUpdate,
    UserIdentityUpdate,
    RoleCreate,
    RoleUpdate,
    ScheduleWrite,
    TeamCreate,
    TeamMemberCreate,
    TeamMemberUpdate,
    TeamUpdate,
    TriggerCreate,
    PythonSyntaxHint,
    PythonSyntaxIn,
    PythonSyntaxOut,
)
from app.services.audit_log import append_audit
from app.services.access import (
    ALL_PERMISSIONS,
    can_create_task,
    can_manage_task_access,
    can_manage_team_members,
    ensure_system_roles,
    folder_permissions,
    folder_permissions_many,
    is_global_admin,
    is_service_account,
    require_task_perm,
    task_permissions_many,
    team_admin_team_ids,
    visible_dag_ids,
)
from app.services.audit_purge import delete_audit_rows
from app.services.clear import clear_run
from app.services.connection_gate import connection_waits
from app.services.node_executor import cancel_node_mode_run
from app.services.node_batch_clear import (
    MAX_BATCH_TARGETS,
    BatchClearSkipped,
    clear_run_nodes,
)
from app.services.node_runs import run_node_progress_counts
from app.services.node_run_explorer import (
    list_node_runs as query_node_runs,
    matching_node_targets,
    naive_utc,
    node_run_filters,
)
from app.services.connection_probe import (
    ProbeTargetMissing,
    probe_data_source,
    probe_host,
    probe_http,
    probe_smtp,
)
from app.services.connection_refs import ConnectionKind, referencing_tasks
from app.services.dashboard import RangeRejected, dashboard_summary
from app.services.design_lock import LeaseKey, holding
from app.services.design_lock import claim as claim_lease
from app.services.design_lock import release as release_lease
from app.services.lifecycle import as_status, load_attempts, transition_run, utcnow
from app.services.passwords import hash_password
from app.services.logs import attempt_log_file, read_log_slice
from app.services.run_logs import run_logs_payload
from app.services.operators.python import check_python_syntax
from app.services.secrets import encrypt_secret
from app.services.sql_driver import UnsupportedSqlDriver, validate_saved_driver
from app.services.xcom_store import read_attempt_xcom
from app.services.html_sanitize import sanitize_definition_html
from app.services.serialization import (
    audit_payload,
    dag_payload,
    data_source_payload,
    host_payload,
    http_connection_payload,
    smtp_connection_payload,
    lease_payload,
    run_list_payload,
    run_payload,
    run_summary_payload,
    strip_run_definition,
    version_payload,
)
from app.services.graph import (
    branch_edge_error,
    control_timeout_error,
    cycle_error,
    display_name_error,
    duplicate_node_id_error,
    is_empty_graph,
)
from app.services.trigger_rules import trigger_rule_error
from app.services.user_directory import ensure_identity, identity
from app.services.run_inputs import input_schema_error, schema_payload
from app.services.rbac import Actor, can, sees_all_runs, sees_unpublished
from app.services.service_accounts import granted_published_task
from app.services.schedule import (
    preview_schedule,
    read_schedule,
    save_schedule,
    summarize_schedule,
    tick_schedules,
)
from app.services.trigger import (
    append_version,
    archive_version,
    debug_dag,
    dry_run_dag,
    is_formally_published,
    resolve_run_version,
    trigger_dag,
    try_run_node,
)

router = APIRouter(dependencies=[Depends(require_session)])
router.include_router(service_account_router)

LEASE_HEADER = "X-Design-Lease"


@router.post("/dags", status_code=201)
def create_dag(body: DagCreate, request: Request, session: Session = Depends(get_db)) -> dict:
    actor = current_actor(request)
    if is_service_account(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    if body.folder_id is not None and session.get(TaskFolder, body.folder_id) is None:
        raise HTTPException(status_code=404, detail="folder not found")
    # Option 1: creating a task is a task.edit action on a folder. A
    # non-admin must name a folder they hold task.edit on and cannot create an
    # ungrouped task; a global admin may create anywhere or ungrouped.
    if not can_create_task(session, actor, body.folder_id):
        raise HTTPException(
            status_code=403,
            detail="task.edit on the target folder is required",
        )
    dag = Dag(
        name=body.name,
        description=body.description,
        concurrency=body.concurrency,
        pass_output_to_downstream=body.pass_output_to_downstream,
        folder_id=body.folder_id,
    )
    session.add(dag)
    try:
        session.flush()
        permissions = (
            ALL_PERMISSIONS
            if is_global_admin(actor)
            else folder_permissions(session, actor, body.folder_id)
        )
        payload = {
            "id": dag.id,
            "name": dag.name,
            "concurrency": dag.concurrency,
            "pass_output_to_downstream": dag.pass_output_to_downstream,
            "folder_id": dag.folder_id,
            "permissions": sorted(permissions),
        }
        # FastAPI sends the response before it closes the ``get_db`` dependency,
        # so a flush alone would let the client request the new DAG (for example
        # POST /dags/{id}/versions) while the row is still uncommitted and
        # invisible to the next connection. Commit while the request is still
        # inside the handler so creation is read-after-write safe.
        session.commit()
    except IntegrityError:
        session.rollback()
        raise HTTPException(status_code=409, detail="dag name already exists") from None
    return payload


@router.get("/dags")
def list_dags(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = current_actor(request)
    if is_service_account(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    visible = visible_dag_ids(session, actor)
    if not visible:
        return []
    dags = session.scalars(
        select(Dag).where(Dag.id.in_(visible)).order_by(Dag.id.asc())
    ).all()
    published_ids = _published_ids(session)
    pairs = _with_latest_runs(session, dags, None)
    versions = _version_numbers(session, [run for _, run in pairs if run is not None])
    folders = {row.id: row.name for row in session.scalars(select(TaskFolder)).all()}
    permissions = task_permissions_many(session, actor, [dag for dag, _run in pairs])
    return [
        _dag_body(
            dag,
            latest,
            published=dag.id in published_ids,
            version=versions[latest.dag_version_id] if latest is not None else None,
            permissions=permissions.get(dag.id, frozenset()),
            folder_name=folders.get(dag.folder_id) if dag.folder_id else None,
        )
        for dag, latest in pairs
    ]


@router.get("/dashboard/summary")
def dashboard_summary_route(
    request: Request,
    session: Session = Depends(get_db),
    range: str = "24h",
    date_from: str | None = None,
    date_to: str | None = None,
    folder_id: int | None = None,
) -> dict:
    """One aggregate payload for the homepage dashboard.

    Every widget is scoped here, at the server: the visible task ids come from
    ``visible_dag_ids`` and every query filters on them, so restricted users
    never learn about tasks they cannot view. A user with no visible task gets
    a zero payload with HTTP 200, not a 403.

    ``range`` is ``24h``, ``7d`` or ``custom``. Custom ranges use ``date_from``
    and ``date_to`` calendar dates evaluated in the Macau time zone.
    """
    actor = current_actor(request)
    if is_service_account(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    try:
        return dashboard_summary(
            session,
            actor,
            kind=range,
            date_from=date_from,
            date_to=date_to,
            folder_id=folder_id,
        )
    except RangeRejected as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None


@router.get("/dags/{dag_id}")
def get_dag(dag_id: int, request: Request, session: Session = Depends(get_db)) -> dict:
    actor = current_actor(request)
    dag, permissions = require_task_perm(session, actor, dag_id, "task.view")
    folder_name = None
    if dag.folder_id is not None:
        folder = session.get(TaskFolder, dag.folder_id)
        folder_name = folder.name if folder is not None else None
    return _one_dag_body(
        session,
        dag,
        _latest_run(session, dag_id, None),
        published=_is_published(session, dag_id),
        permissions=permissions,
        folder_name=folder_name,
    )


@router.get("/dags/{dag_id}/schedule")
def get_dag_schedule(dag_id: int, request: Request, session: Session = Depends(get_db)) -> dict:
    actor = current_actor(request)
    dag, _permissions = require_task_perm(session, actor, dag_id, "task.view")
    published = _is_published(session, dag_id)
    return read_schedule(session, dag, published=published)


@router.put("/dags/{dag_id}/schedule")
def put_dag_schedule(
    dag_id: int,
    body: ScheduleWrite,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require_task_perm(session, actor, dag_id, "task.edit")
    try:
        return save_schedule(
            dag_id=dag_id,
            actor=actor.username,
            enabled=body.enabled,
            cron=body.cron,
            daily_time=body.daily_time,
            timezone_name=body.timezone,
            catch_up=body.catch_up,
            start=body.start,
            end=body.end,
        )
    except DagNotFound:
        raise HTTPException(status_code=404, detail="dag not found") from None
    except ScheduleRejected as exc:
        raise HTTPException(status_code=400, detail=exc.detail) from None


@router.post("/dags/{dag_id}/schedule/validate")
def validate_dag_schedule(
    dag_id: int,
    body: ScheduleWrite,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    """Check cron, daily time, and timezone without saving."""
    actor = current_actor(request)
    require_task_perm(session, actor, dag_id, "task.view")
    try:
        return preview_schedule(
            enabled=body.enabled,
            cron=body.cron,
            daily_time=body.daily_time,
            timezone_name=body.timezone,
            catch_up=body.catch_up,
            start=body.start,
            end=body.end,
        )
    except ScheduleRejected as exc:
        raise HTTPException(status_code=400, detail=exc.detail) from None


@router.post("/scheduler/tick")
def scheduler_tick(request: Request) -> dict:
    """Queue formal runs that are due. A repeated call does not duplicate a fire."""
    require(request, "manage_roles")
    return tick_schedules()


@router.post("/python-syntax")
def python_syntax(body: PythonSyntaxIn, request: Request) -> PythonSyntaxOut:
    require(request, "read_tasks")
    found = check_python_syntax(body.source)
    if found is None:
        return PythonSyntaxOut(hint=None)
    return PythonSyntaxOut(hint=PythonSyntaxHint(line=found.line, message=found.message))


@router.patch("/dags/{dag_id}")
def update_dag(
    dag_id: int,
    body: DagUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    dag, permissions = require_task_perm(session, actor, dag_id, "task.edit")
    if "name" in body.model_fields_set:
        if body.name is None:
            raise HTTPException(status_code=422, detail="name is required")
        dag.name = body.name
    if "description" in body.model_fields_set:
        dag.description = body.description
    dag.concurrency = body.concurrency
    if "folder_id" in body.model_fields_set and body.folder_id != dag.folder_id:
        # Moving a task rewrites which folder ACL it inherits. Use the same
        # Option 1 rule as POST /dags: only a global admin may leave a task
        # ungrouped, and anyone else needs task.edit on the target folder, so
        # a move cannot land in a folder the caller does not control.
        if body.folder_id is None:
            if not is_global_admin(actor):
                raise HTTPException(
                    status_code=403,
                    detail="task.edit on the target folder is required",
                )
        else:
            if session.get(TaskFolder, body.folder_id) is None:
                raise HTTPException(status_code=404, detail="folder not found")
            if not can_create_task(session, actor, body.folder_id):
                raise HTTPException(
                    status_code=403,
                    detail="task.edit on the target folder is required",
                )
        dag.folder_id = body.folder_id
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="dag name already exists") from None
    # Commit before responding so a client that refreshes right after a PATCH
    # cannot read the previous row (the get_db teardown runs after the send).
    session.commit()
    return _one_dag_body(
        session,
        dag,
        _latest_run(session, dag_id, None),
        published=_is_published(session, dag_id),
        permissions=permissions,
    )


@router.get("/dags/{dag_id}/runs")
def list_dag_runs(
    dag_id: int,
    request: Request,
    session: Session = Depends(get_db),
    page: PageParams = Depends(get_page_params),
) -> dict:
    """Formal run history for one task, newest id first."""
    actor = current_actor(request)
    require_task_perm(session, actor, dag_id, "task.view")
    return _dag_runs(dag_id, actor, session, page, debug=False)


@router.get("/dags/{dag_id}/debug-runs")
def list_dag_debug_runs(
    dag_id: int,
    request: Request,
    session: Session = Depends(get_db),
    page: PageParams = Depends(get_page_params),
) -> dict:
    """Debug and try-run history for one task, newest id first."""
    actor = current_actor(request)
    require_task_perm(session, actor, dag_id, "task.view")
    return _dag_runs(dag_id, actor, session, page, debug=True)


@router.get("/dags/{dag_id}/dry-runs")
def list_dag_dry_runs(
    dag_id: int,
    request: Request,
    session: Session = Depends(get_db),
    page: PageParams = Depends(get_page_params),
) -> dict:
    """Dry-run history for one task, newest id first."""
    actor = current_actor(request)
    require_task_perm(session, actor, dag_id, "task.view")
    return _dag_runs(dag_id, actor, session, page, debug=False, dry_run=True)


@router.get(
    "/dags/{dag_id}/versions",
    summary="List published versions of a task",
)
def list_dag_versions(dag_id: int, request: Request, session: Session = Depends(get_db)) -> list[dict]:
    """Published versions, newest first, including archived rows.

    Archived rows stay visible and read-only. Trigger, debug, try-run, and
    dry-run still reject an archived id. A service account receives the same
    rows without the definition.
    """
    actor = current_actor(request)
    if actor.service_account_id is not None:
        _require_service_task(session, actor, dag_id)
    else:
        require_task_perm(session, actor, dag_id, "task.view")
    rows = session.scalars(
        select(DagVersion)
        .where(
            DagVersion.dag_id == dag_id,
            DagVersion.published.is_(True),
        )
        .order_by(DagVersion.version.desc())
    ).all()
    if actor.service_account_id is not None:
        return [_service_version_payload(row) for row in rows]
    return [version_payload(row) for row in rows]


@router.get("/dags/{dag_id}/draft")
def get_dag_draft(dag_id: int, request: Request, session: Session = Depends(get_db)) -> dict:
    actor = current_actor(request)
    dag, _permissions = require_task_perm(session, actor, dag_id, "task.edit")
    return {
        "definition": sanitize_definition_html(dag.draft_definition),
        "workdir_root": str(get_settings().operator_workdir_path()),
    }


@router.post("/dags/{dag_id}/design-lock")
def claim_design_lock(dag_id: int, request: Request, session: Session = Depends(get_db)) -> dict:
    """Acquire, renew, or watch the Design lease. Holder heartbeat and spectator poll."""
    actor = current_actor(request)
    require_task_perm(session, actor, dag_id, "task.edit")
    try:
        result = claim_lease(dag_id, _required_lease_key(request), actor.username)
    except DagNotFound:
        raise HTTPException(status_code=404, detail="dag not found") from None
    return lease_payload(result)


@router.delete("/dags/{dag_id}/design-lock", status_code=204)
def release_design_lock(dag_id: int, request: Request, session: Session = Depends(get_db)) -> None:
    """Free the lease when this tab holds it. Otherwise a no-op."""
    actor = current_actor(request)
    require_task_perm(session, actor, dag_id, "task.edit")
    try:
        release_lease(dag_id, _required_lease_key(request))
    except DagNotFound:
        raise HTTPException(status_code=404, detail="dag not found") from None


@router.put("/dags/{dag_id}/draft")
def put_dag_draft(dag_id: int, body: DraftWrite, request: Request) -> dict:
    """Store the canvas without publishing a version."""
    actor = current_actor(request)
    with _design_guard(dag_id, request, actor.username, "save", permission="task.edit") as session:
        dag = session.get(Dag, dag_id)
        assert dag is not None
        dag.draft_definition = sanitize_definition_html(body.definition)
        session.flush()
        return {"definition": dag.draft_definition}


@router.post("/dags/{dag_id}/versions", status_code=201)
def create_dag_version(dag_id: int, body: DagVersionCreate, request: Request) -> dict:
    actor = current_actor(request)
    with _design_guard(dag_id, request, actor.username, "publish", permission="task.publish") as session:
        if is_empty_graph(body.definition):
            raise HTTPException(status_code=400, detail="empty graph cannot be published")
        name_problem = display_name_error(body.definition)
        if name_problem:
            raise HTTPException(status_code=400, detail=name_problem)
        schema_problem = input_schema_error(body.definition)
        if schema_problem:
            raise HTTPException(status_code=400, detail=schema_problem)
        problem = branch_edge_error(body.definition)
        if problem:
            raise HTTPException(status_code=400, detail=problem)
        problem = control_timeout_error(body.definition)
        if problem:
            raise HTTPException(status_code=400, detail=problem)
        problem = trigger_rule_error(body.definition)
        if problem:
            raise HTTPException(status_code=422, detail=problem)
        problem = duplicate_node_id_error(body.definition)
        if problem:
            raise HTTPException(status_code=422, detail=problem)
        problem = cycle_error(body.definition)
        if problem:
            raise HTTPException(status_code=422, detail=problem)
        version = append_version(session, dag_id, body.definition, published=True)
        return {"id": version.id, "dag_id": dag_id, "version": version.version}


@router.post("/dags/{dag_id}/versions/{version_id}/archive")
def archive_dag_version(dag_id: int, version_id: int, request: Request) -> dict:
    actor = current_actor(request)
    try:
        with _design_guard(
            dag_id, request, actor.username, "archive", permission="task.publish"
        ) as session:
            version = archive_version(session, dag_id, version_id)
            return version_payload(version)
    except DagVersionNotFound:
        raise HTTPException(status_code=404, detail="version not found") from None
    except DagVersionNotPublished:
        raise HTTPException(
            status_code=400,
            detail="This version is not published and cannot be run formally. You can debug or dry-run it.",
        ) from None
    except DagVersionIsLatest:
        raise HTTPException(
            status_code=400,
            detail="The latest version cannot be archived.",
        ) from None


def _lease_key(request: Request) -> LeaseKey | None:
    try:
        return LeaseKey.parse(request.headers.get(LEASE_HEADER))
    except InvalidLeaseKey:
        raise HTTPException(status_code=400, detail="invalid design lease key") from None


def _required_lease_key(request: Request) -> LeaseKey:
    key = _lease_key(request)
    if key is None:
        raise HTTPException(status_code=400, detail=f"{LEASE_HEADER} header is required")
    return key


@contextmanager
def _design_guard(
    dag_id: int,
    request: Request,
    username: str,
    action: GuardedAction,
    *,
    permission: str = "task.edit",
) -> Iterator[Session]:
    key = _lease_key(request)
    try:
        with holding(dag_id, key, username, action) as session:
            require_task_perm(session, current_actor(request), dag_id, permission)
            yield session
    except DagNotFound:
        raise HTTPException(status_code=404, detail="dag not found") from None
    except DesignLocked as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "message": "design locked",
                "reason": "design_locked",
                "holder": exc.holder,
                "action": exc.action,
            },
        ) from None
    except DesignLeaseLost as exc:
        raise HTTPException(
            status_code=409,
            detail={"message": "design lease lost", "reason": "lease_lost", "action": exc.action},
        ) from None


@router.get(
    "/dags/{dag_id}/input-schema",
    summary="Read the input schema for one task version",
)
def get_input_schema(
    dag_id: int,
    request: Request,
    dag_version_id: int | None = None,
    node_id: str | None = None,
    session: Session = Depends(get_db),
) -> dict:
    """Task schema, or one node's Try schema when ``node_id`` is set.

    A service account must send dag_version_id and cannot request a single node.
    """
    actor = current_actor(request)
    if actor.service_account_id is not None:
        if node_id is not None:
            raise HTTPException(status_code=403, detail="forbidden")
        if dag_version_id is None:
            raise HTTPException(status_code=400, detail="dag_version_id is required")
        _require_service_task(session, actor, dag_id)
    else:
        require_task_perm(session, actor, dag_id, "task.view")
    try:
        version = resolve_run_version(
            session,
            dag_id,
            dag_version_id,
            published_only=dag_version_id is None or actor.service_account_id is not None,
        )
        return schema_payload(dag_id, version.id, version.definition, node_id=node_id)
    except DagNotFound:
        raise HTTPException(status_code=404, detail="dag not found") from None
    except DagVersionNotFound:
        raise HTTPException(status_code=404, detail="version not found") from None
    except DagVersionArchived:
        raise HTTPException(status_code=400, detail="version is archived") from None
    except DagVersionNotPublished:
        raise HTTPException(
            status_code=400,
            detail="This version is not published and cannot be run formally. You can debug or dry-run it.",
        ) from None
    except DagVersionMissing:
        raise HTTPException(
            status_code=400,
            detail="This task is unpublished. You can only edit, debug, and dry-run it.",
        ) from None
    except StartNodeTryRun:
        raise HTTPException(
            status_code=400,
            detail="The task schema is the start node. Omit node_id.",
        ) from None
    except InputSchemaInvalid as exc:
        if exc.reason == "node not found":
            raise HTTPException(status_code=404, detail="node not found") from None
        raise HTTPException(status_code=400, detail=str(exc)) from None


@router.post("/dags/{dag_id}/debug", status_code=201)
def debug_dag_route(dag_id: int, request: Request, body: DebugCreate | None = None) -> dict:
    actor = current_actor(request)
    require_task_perm_new_session(dag_id, actor, "task.edit")
    payload = body or DebugCreate()
    try:
        return debug_dag(
            dag_id=dag_id,
            triggered_by=actor.username,
            definition=payload.definition,
            dag_version_id=payload.dag_version_id,
            inputs=payload.inputs,
        )
    except Exception as exc:
        _raise_queue_error(exc)
        raise


@router.post("/dags/{dag_id}/dry-run", status_code=201)
def dry_run_route(dag_id: int, request: Request, body: DryRunCreate | None = None) -> dict:
    actor = current_actor(request)
    require_task_perm_new_session(dag_id, actor, "task.edit")
    payload = body or DryRunCreate()
    try:
        return dry_run_dag(
            dag_id=dag_id,
            triggered_by=actor.username,
            definition=payload.definition,
            dag_version_id=payload.dag_version_id,
            inputs=payload.inputs,
        )
    except Exception as exc:
        _raise_queue_error(exc)
        raise


@router.post("/dags/{dag_id}/try-run", status_code=201)
def try_run_route(dag_id: int, body: TryRunCreate, request: Request) -> dict:
    actor = current_actor(request)
    require_task_perm_new_session(dag_id, actor, "task.edit")
    try:
        return try_run_node(
            dag_id=dag_id,
            triggered_by=actor.username,
            node_id=body.node_id,
            definition=body.definition,
            dag_version_id=body.dag_version_id,
            inputs=body.inputs,
        )
    except Exception as exc:
        _raise_queue_error(exc)
        raise


@router.post(
    "/dags/{dag_id}/trigger",
    status_code=201,
    summary="Trigger a published task version",
)
def trigger_dag_route(
    dag_id: int,
    request: Request,
    body: TriggerCreate | None = None,
    session: Session = Depends(get_db),
) -> dict:
    """Queue a formal run. Humans may omit dag_version_id. Service accounts may not."""
    actor = current_actor(request)
    payload = body or TriggerCreate()
    if actor.service_account_id is not None:
        if payload.dag_version_id is None:
            raise HTTPException(status_code=400, detail="dag_version_id is required")
        _require_service_task(session, actor, dag_id)
        # The request session must not hold a read lock across the trigger write.
        session.rollback()
    else:
        require_task_perm(session, actor, dag_id, "task.trigger")
    try:
        queued = trigger_dag(
            dag_id=dag_id,
            triggered_by=actor.username,
            dag_version_id=payload.dag_version_id,
            inputs=payload.inputs,
        )
        if actor.service_account_id is not None:
            strip_run_definition(queued)
        return queued
    except ConcurrencyConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "message": "concurrency conflict",
                "holder": exc.holder.as_dict(),
            },
        ) from None
    except Exception as exc:
        _raise_queue_error(exc)
        raise


@router.post("/data-sources", status_code=201)
def create_data_source(
    body: DataSourceCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = DataSource(
        name=body.name,
        jdbc_url=body.jdbc_url,
        driver=body.driver,
        username=body.username,
        password_ref=None,
        password_ciphertext=encrypt_secret(body.password) if body.password else None,
        extra=body.extra,
        max_concurrency=body.max_concurrency,
    )
    _reject_driver_pair(row.driver, row.jdbc_url)
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="data source name already exists") from None
    return data_source_payload(row)


@router.post("/hosts", status_code=201)
def create_host(body: HostCreate, request: Request, session: Session = Depends(get_db)) -> dict:
    require(request, "write_connections")
    password = body.password if body.password else None
    private_key = body.private_key if body.private_key else None
    row = Host(
        name=body.name,
        hostname=body.hostname,
        port=body.port,
        username=body.username,
        credential_ref=None,
        password_ciphertext=encrypt_secret(password) if password else None,
        private_key_ciphertext=encrypt_secret(private_key) if private_key else None,
        extra=body.extra,
        max_concurrency=body.max_concurrency,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="host name already exists") from None
    return host_payload(row)


@router.get("/hosts")
def list_hosts(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    require(request, "read_connections")
    rows = session.scalars(select(Host).order_by(Host.id.asc())).all()
    return [host_payload(row) for row in rows]


@router.get("/data-sources")
def list_data_sources(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    require(request, "read_connections")
    rows = session.scalars(select(DataSource).order_by(DataSource.id.asc())).all()
    return [data_source_payload(row) for row in rows]


@router.patch("/data-sources/{source_id}")
def update_data_source(
    source_id: int,
    body: DataSourceUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = session.get(DataSource, source_id)
    if row is None:
        raise HTTPException(status_code=404, detail="data source not found")
    fields = body.model_fields_set
    if "name" in fields:
        if body.name is None:
            raise HTTPException(status_code=422, detail="name is required")
        row.name = body.name
    if "jdbc_url" in fields:
        if body.jdbc_url is None:
            raise HTTPException(status_code=422, detail="jdbc_url is required")
        row.jdbc_url = body.jdbc_url
    if "driver" in fields:
        row.driver = _empty_as_none(body.driver)
    if "username" in fields:
        row.username = _empty_as_none(body.username)
    if "password" in fields:
        row.password_ciphertext = encrypt_secret(body.password) if body.password else None
    if "extra" in fields:
        row.extra = body.extra
    if "max_concurrency" in fields:
        row.max_concurrency = body.max_concurrency
    if "driver" in fields or "jdbc_url" in fields:
        _reject_driver_pair(row.driver, row.jdbc_url)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="data source name already exists") from None
    return data_source_payload(row)


@router.patch("/hosts/{host_id}")
def update_host(
    host_id: int,
    body: HostUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = session.get(Host, host_id)
    if row is None:
        raise HTTPException(status_code=404, detail="host not found")
    fields = body.model_fields_set
    if "name" in fields:
        if body.name is None:
            raise HTTPException(status_code=422, detail="name is required")
        row.name = body.name
    if "hostname" in fields:
        if body.hostname is None:
            raise HTTPException(status_code=422, detail="hostname is required")
        row.hostname = body.hostname
    if "port" in fields:
        if body.port is None:
            raise HTTPException(status_code=422, detail="port is required")
        row.port = body.port
    if "username" in fields:
        row.username = _empty_as_none(body.username)
    if "password" in fields:
        row.password_ciphertext = encrypt_secret(body.password) if body.password else None
    if "private_key" in fields:
        row.private_key_ciphertext = encrypt_secret(body.private_key) if body.private_key else None
    if "extra" in fields:
        row.extra = body.extra
    if "max_concurrency" in fields:
        row.max_concurrency = body.max_concurrency
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="host name already exists") from None
    return host_payload(row)


@router.post("/data-sources/{source_id}/test")
def test_data_source(
    source_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    try:
        return probe_data_source(session, source_id)
    except ProbeTargetMissing as exc:
        raise HTTPException(status_code=404, detail=exc.detail) from None


@router.post("/hosts/{host_id}/test")
def test_host(
    host_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    try:
        return probe_host(session, host_id)
    except ProbeTargetMissing as exc:
        raise HTTPException(status_code=404, detail=exc.detail) from None


@router.delete("/data-sources/{source_id}", status_code=204)
def delete_data_source(
    source_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    require(request, "write_connections")
    row = session.get(DataSource, source_id)
    if row is None:
        raise HTTPException(status_code=404, detail="data source not found")
    _delete_connection(session, row, kind="data_source")


@router.post("/http-connections", status_code=201)
def create_http_connection(
    body: HttpConnectionCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = HttpConnection(
        name=body.name,
        base_url=body.base_url,
        username=_empty_as_none(body.username),
        password_ciphertext=encrypt_secret(body.password) if body.password else None,
        max_concurrency=body.max_concurrency,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="http connection name already exists") from None
    return http_connection_payload(row)


@router.get("/http-connections")
def list_http_connections(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    require(request, "read_connections")
    rows = session.scalars(select(HttpConnection).order_by(HttpConnection.id.asc())).all()
    return [http_connection_payload(row) for row in rows]


@router.patch("/http-connections/{connection_id}")
def update_http_connection(
    connection_id: int,
    body: HttpConnectionUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = session.get(HttpConnection, connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail="http connection not found")
    fields = body.model_fields_set
    if "name" in fields:
        if body.name is None:
            raise HTTPException(status_code=422, detail="name is required")
        row.name = body.name
    if "base_url" in fields:
        if body.base_url is None:
            raise HTTPException(status_code=422, detail="base_url is required")
        row.base_url = body.base_url
    if "username" in fields:
        row.username = _empty_as_none(body.username)
    if "password" in fields:
        row.password_ciphertext = encrypt_secret(body.password) if body.password else None
    if "max_concurrency" in fields:
        row.max_concurrency = body.max_concurrency
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="http connection name already exists") from None
    return http_connection_payload(row)


@router.post("/http-connections/{connection_id}/test")
def test_http_connection(
    connection_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    try:
        return probe_http(session, connection_id)
    except ProbeTargetMissing as exc:
        raise HTTPException(status_code=404, detail=exc.detail) from None


@router.delete("/http-connections/{connection_id}", status_code=204)
def delete_http_connection(
    connection_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    require(request, "write_connections")
    row = session.get(HttpConnection, connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail="http connection not found")
    _delete_connection(session, row, kind="http_connection")


@router.delete("/hosts/{host_id}", status_code=204)
def delete_host(
    host_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    require(request, "write_connections")
    row = session.get(Host, host_id)
    if row is None:
        raise HTTPException(status_code=404, detail="host not found")
    _delete_connection(session, row, kind="host")


def _reject_driver_pair(driver: str | None, jdbc_url: str | None) -> None:
    try:
        validate_saved_driver(driver, jdbc_url)
    except UnsupportedSqlDriver as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None


def _empty_as_none(value: str | None) -> str | None:
    if value is None or value == "":
        return None
    return value


@router.post("/smtp-connections", status_code=201)
def create_smtp_connection(
    body: SmtpConnectionCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = SmtpConnection(
        name=body.name,
        host=body.host,
        port=body.port,
        security=body.security,
        username=_empty_as_none(body.username),
        password_ciphertext=encrypt_secret(body.password) if body.password else None,
        from_address=body.from_address,
        max_concurrency=body.max_concurrency,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="smtp connection name already exists") from None
    return smtp_connection_payload(row)


@router.get("/smtp-connections")
def list_smtp_connections(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    require(request, "read_connections")
    rows = session.scalars(select(SmtpConnection).order_by(SmtpConnection.id.asc())).all()
    return [smtp_connection_payload(row) for row in rows]


@router.patch("/smtp-connections/{connection_id}")
def update_smtp_connection(
    connection_id: int,
    body: SmtpConnectionUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = session.get(SmtpConnection, connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail="smtp connection not found")
    fields = body.model_fields_set
    if "name" in fields:
        if body.name is None:
            raise HTTPException(status_code=422, detail="name is required")
        row.name = body.name
    if "host" in fields:
        if body.host is None:
            raise HTTPException(status_code=422, detail="host is required")
        row.host = body.host
    if "port" in fields:
        if body.port is None:
            raise HTTPException(status_code=422, detail="port is required")
        row.port = body.port
    if "security" in fields:
        if body.security is None:
            raise HTTPException(status_code=422, detail="security is required")
        row.security = body.security
    if "username" in fields:
        row.username = _empty_as_none(body.username)
    if "password" in fields:
        row.password_ciphertext = encrypt_secret(body.password) if body.password else None
    if "from_address" in fields:
        if body.from_address is None:
            raise HTTPException(status_code=422, detail="from_address is required")
        row.from_address = body.from_address
    if "max_concurrency" in fields:
        row.max_concurrency = body.max_concurrency
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="smtp connection name already exists") from None
    return smtp_connection_payload(row)


@router.post("/smtp-connections/{connection_id}/test")
def test_smtp_connection(
    connection_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    try:
        return probe_smtp(session, connection_id)
    except ProbeTargetMissing as exc:
        raise HTTPException(status_code=404, detail=exc.detail) from None


@router.delete("/smtp-connections/{connection_id}", status_code=204)
def delete_smtp_connection(
    connection_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    require(request, "write_connections")
    row = session.get(SmtpConnection, connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail="smtp connection not found")
    _delete_connection(session, row, kind="smtp_connection")


def _delete_connection(
    session: Session,
    row: DataSource | Host | HttpConnection | SmtpConnection,
    *,
    kind: ConnectionKind,
) -> None:
    tasks = referencing_tasks(session, kind=kind, row_id=row.id)
    if tasks:
        raise HTTPException(
            status_code=409,
            detail={"message": "connection is referenced by tasks", "tasks": tasks},
        )
    session.delete(row)
    session.flush()


@router.get("/runs")
def list_runs(
    request: Request,
    session: Session = Depends(get_db),
    page: PageParams = Depends(get_page_params),
    kind: ListKind = "formal",
    dag_id: int | None = None,
    status: str | None = None,
    trigger: str | None = None,
    started_from: datetime | None = None,
    started_to: datetime | None = None,
) -> dict:
    """Runs of one list kind across tasks, newest id first. Defaults to formal.

    Structured filters are applied in the database so paging stays consistent:
    ``dag_id``, ``status``, ``trigger`` (scheduled or manual), and an inclusive
    ``started_from`` / ``started_to`` range on ``coalesce(started_at, created_at)``.
    """
    actor = current_actor(request)
    if actor.service_account_id is not None:
        raise HTTPException(status_code=403, detail="forbidden")
    require(request, "read_runs")
    if dag_id is not None and not is_global_admin(actor):
        if dag_id not in visible_dag_ids(session, actor):
            raise HTTPException(status_code=403, detail="forbidden")
    query = (
        select(Run, Dag.name, DagVersion.version)
        .join(Dag, Dag.id == Run.dag_id)
        .join(DagVersion, DagVersion.id == Run.dag_version_id)
        .where(Run.listed_as(kind))
    )
    if dag_id is not None:
        query = query.where(Run.dag_id == dag_id)
    if status is not None:
        try:
            wanted = RunStatus(status)
        except ValueError:
            raise HTTPException(
                status_code=422,
                detail="status must be one of queued, running, success, failed, cancelled",
            ) from None
        query = query.where(Run.status == wanted)
    if trigger is not None:
        if trigger not in {"scheduled", "manual"}:
            raise HTTPException(status_code=422, detail="trigger must be scheduled or manual")
        query = query.where(Run.scheduled.is_(trigger == "scheduled"))
    started_expr = func.coalesce(Run.started_at, Run.created_at)
    if started_from is not None:
        query = query.where(started_expr >= naive_utc(started_from))
    if started_to is not None:
        query = query.where(started_expr <= naive_utc(started_to))
    query = _visible_runs(query, actor, session, kind)
    ordered = query.order_by(Run.id.desc())
    total = count_rows(session, ordered)
    rows = session.execute(ordered.limit(page.limit).offset(page.offset)).all()
    counts = run_node_progress_counts(session, [run.id for run, _name, _number in rows])
    items = [
        run_list_payload(
            run,
            name,
            version=number,
            node_counts=counts.get(run.id),
        )
        for run, name, number in rows
    ]
    return page_payload(items, total=total, limit=page.limit, offset=page.offset)


@router.get("/node-runs")
def list_node_runs(
    request: Request,
    session: Session = Depends(get_db),
    page: PageParams = Depends(get_page_params),
    kind: ListKind = "formal",
    dag_id: int | None = None,
    node: str | None = None,
    operator: str | None = None,
    status: str | None = None,
    trigger: str | None = None,
    started_from: datetime | None = None,
    started_to: datetime | None = None,
) -> dict:
    """Latest attempt per (run, node) across runs, newest first.

    Retried nodes and Clear generations collapse to their newest writable
    attempt. ``node`` is a substring match on the node id or label; every other
    filter is exact. ``started_at`` / ``finished_at`` come from the attempt log
    and fall back to the attempt's created time.
    """
    actor = current_actor(request)
    if actor.service_account_id is not None:
        raise HTTPException(status_code=403, detail="forbidden")
    require(request, "read_runs")
    if (
        dag_id is not None
        and not is_global_admin(actor)
        and dag_id not in visible_dag_ids(session, actor)
    ):
        raise HTTPException(status_code=403, detail="forbidden")
    try:
        filters = node_run_filters(
            kind=kind,
            dag_id=dag_id,
            node=node,
            operator=operator,
            status=status,
            trigger=trigger,
            started_from=started_from,
            started_to=started_to,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=f"invalid {exc}") from None
    result = query_node_runs(
        session,
        filters,
        actor,
        page,
        visible_dags=None
        if actor.service_account_id is not None
        else visible_dag_ids(session, actor),
    )
    return page_payload(
        result["items"], total=result["total"], limit=page.limit, offset=page.offset
    )


@router.post("/node-runs/batch-clear")
def batch_clear_node_runs(
    body: NodeBatchClearCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    """Clear selected nodes across runs, or every node matching a filter.

    Each run is handled in its own transaction. A run that is queued, running,
    missing, or whose selected node left the snapshot is skipped with a reason
    while the rest of the batch continues. ``dry_run`` returns the preview
    counts without writing anything.
    """
    actor = current_actor(request)
    if actor.service_account_id is not None:
        raise HTTPException(status_code=403, detail="forbidden")
    actor = require(request, "read_runs")

    capped = False
    if body.targets is not None:
        if not body.targets:
            raise HTTPException(status_code=400, detail="targets_empty")
        if len(body.targets) > MAX_BATCH_TARGETS:
            raise HTTPException(
                status_code=400,
                detail=f"at most {MAX_BATCH_TARGETS} targets per batch",
            )
        raw_targets = [
            {"run_id": target.run_id, "node_id": target.node_id}
            for target in body.targets
        ]
    elif body.filter is not None:
        try:
            filters = node_run_filters(
                kind=body.filter.kind,
                dag_id=body.filter.dag_id,
                node=body.filter.node,
                operator=body.filter.operator,
                status=body.filter.status,
                trigger=body.filter.trigger,
                started_from=body.filter.started_from,
                started_to=body.filter.started_to,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=f"invalid {exc}") from None
        raw_targets, capped = matching_node_targets(
            session,
            filters,
            actor,
            limit=MAX_BATCH_TARGETS,
            visible_dags=None
            if actor.service_account_id is not None
            else visible_dag_ids(session, actor),
        )
        if not raw_targets:
            raise HTTPException(status_code=400, detail="no_matching_targets")
    else:
        raise HTTPException(status_code=422, detail="provide targets or filter")

    by_run: dict[int, list[str]] = {}
    seen: set[tuple[int, str]] = set()
    for target in raw_targets:
        key = (int(target["run_id"]), str(target["node_id"]))
        if key in seen:
            continue
        seen.add(key)
        by_run.setdefault(key[0], []).append(key[1])

    runs = {
        run.id: run
        for run in session.scalars(select(Run).where(Run.id.in_(list(by_run)))).all()
    }
    skipped: list[dict[str, object]] = []
    clearable: dict[int, list[str]] = {}
    if not is_global_admin(actor):
        allowed = visible_dag_ids(session, actor)
    else:
        allowed = None
    for run_id, node_ids in by_run.items():
        run = runs.get(run_id)
        if run is None:
            skipped.append({"run_id": run_id, "reason": "run_not_found"})
            continue
        if allowed is not None and run.dag_id not in allowed:
            skipped.append({"run_id": run_id, "reason": "forbidden"})
            continue
        _run, permissions = require_task_perm(session, actor, run.dag_id, "task.view")
        if "task.clear" not in permissions:
            skipped.append({"run_id": run_id, "reason": "forbidden"})
            continue
        clearable[run_id] = node_ids

    cleared_runs: list[int] = []
    cleared_nodes = 0
    for run_id, node_ids in clearable.items():
        try:
            result = clear_run_nodes(
                run_id=run_id,
                node_ids=node_ids,
                include_downstream=body.include_downstream,
                actor=actor.username,
                dry_run=body.dry_run,
            )
        except BatchClearSkipped as exc:
            skipped.append({"run_id": run_id, "reason": exc.reason})
        else:
            cleared_runs.append(run_id)
            cleared_nodes += result.cleared_nodes

    if body.dry_run:
        return {
            "dry_run": True,
            "affected_runs": len(cleared_runs),
            "selected_nodes": len(seen),
            "expanded_nodes": cleared_nodes,
            "skipped": skipped,
            "capped": capped,
        }
    return {
        "dry_run": False,
        "cleared_runs": len(cleared_runs),
        "cleared_nodes": cleared_nodes,
        "selected_nodes": len(seen),
        "skipped": skipped,
        "capped": capped,
    }


@router.get("/runs/{run_id}", summary="Read one run")
def get_run(run_id: int, request: Request, session: Session = Depends(get_db)) -> dict:
    """Run detail. A service account can read only a run it started."""
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    if actor.service_account_id is not None:
        forbid_run_read(actor, run)
        permissions: frozenset[str] = frozenset()
    else:
        _dag, permissions = require_task_perm(
            session, actor, run.dag_id, "task.view"
        )
    version = session.get(DagVersion, run.dag_version_id)
    payload = run_payload(
        run,
        load_attempts(session, run.id),
        version,
        connection_waits(session, run.id),
        session=session,
    )
    payload["dag_name"] = ""
    payload["permissions"] = sorted(permissions)
    dag = session.get(Dag, run.dag_id)
    payload["dag_name"] = dag.name if dag is not None else ""
    if actor.service_account_id is not None:
        strip_run_definition(payload)
    return payload


@router.get(
    "/runs/{run_id}/logs",
    summary="Read every node segment and log for one run",
)
def get_run_logs(
    run_id: int, request: Request, session: Session = Depends(get_db)
) -> dict:
    """Aggregated node console for one run.

    Nodes follow the queued version snapshot. Each node reports its newest
    writable attempt, with the tail of its log. The console polls this while a
    run is queued or running and stops once the run is terminal. Task
    ``task.view`` applies, so an unreadable run is 403 and a missing one 404.
    A service account sees only a run it started.
    """
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    if actor.service_account_id is not None:
        forbid_run_read(actor, run)
        permissions: frozenset[str] = frozenset()
    else:
        _dag, permissions = require_task_perm(session, actor, run.dag_id, "task.view")
    payload = run_logs_payload(session, run)
    payload["permissions"] = sorted(permissions)
    return payload


@router.get("/runs/{run_id}/xcom")
def get_run_xcom(run_id: int, request: Request, session: Session = Depends(get_db)) -> dict:
    """Each attempt's XCom as stored in ``attempt_xcom``.

    The attempt log is not parsed here. An attempt whose rows are gone — a
    run from before the table existed, or one the retention sweep cleaned —
    reports empty values instead of an error. A stored value that is not
    finite JSON keeps the behavior the log parser had and reports invalid.
    """
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    if actor.service_account_id is not None:
        forbid_run_read(actor, run)
    else:
        require_task_perm(session, actor, run.dag_id, "task.view")
    return {
        "run_id": run.id,
        "attempts": [
            {
                "attempt_id": attempt.id,
                "node_id": attempt.node_id,
                "attempt_number": attempt.attempt_number,
                "xcom": read_attempt_xcom(session, run.id, attempt.id),
            }
            for attempt in load_attempts(session, run.id)
        ],
    }


@router.post("/runs/{run_id}/cancel", summary="Cancel one run")
def cancel_run(run_id: int, request: Request, session: Session = Depends(get_db)) -> dict:
    """Cancel a queued or running run.

    The status becomes ``cancelled`` in this request. In-flight work is stopped
    best-effort after the executor sees the run is no longer running.
    """
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    if actor.service_account_id is not None:
        forbid_run_mutate(actor, run)
    else:
        require_task_perm(session, actor, run.dag_id, "task.cancel")
    payload = _transition(session, run_id, RunStatus.CANCELLED)
    if actor.service_account_id is not None:
        strip_run_definition(payload)
    return payload


@router.post("/runs/{run_id}/clear")
def clear_run_route(run_id: int, body: ClearCreate, request: Request, session: Session = Depends(get_db)) -> dict:
    actor = current_actor(request)
    if actor.service_account_id is not None:
        raise HTTPException(status_code=403, detail="forbidden")
    require(request, "read_runs")
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    require_task_perm(session, actor, run.dag_id, "task.clear")
    if "inputs" in body.model_fields_set:
        raise HTTPException(
            status_code=400,
            detail={"message": "clear rejected", "reason": "inputs_not_editable"},
        )
    try:
        return clear_run(
            run_id=run_id,
            confirm_text=body.confirm_text,
            cascade=body.cascade,
            node_id=body.node_id,
            node_ids=body.node_ids,
            actor=actor.username,
        )
    except RunNotFound:
        raise HTTPException(status_code=404, detail="run not found") from None
    except ClearRejected as exc:
        detail: dict[str, str] = {"message": "clear rejected", "reason": exc.reason}
        if exc.cause is not None:
            detail["cause"] = exc.cause
        raise HTTPException(status_code=exc.status_code, detail=detail) from None
    except InvalidTransition as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "message": "clear rejected",
                "reason": "lost_update",
                "current": exc.current.value,
                "target": exc.target.value,
            },
        ) from None


@router.post("/runs/{run_id}/complete")
def complete_run(
    run_id: int,
    body: CompleteCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "complete_run")
    return _transition(session, run_id, RunStatus(body.status))


@router.get(
    "/runs/{run_id}/attempts/{attempt_id}/log",
    response_model=None,
    summary="Read or download an attempt log",
)
def read_attempt_log(
    run_id: int,
    attempt_id: int,
    request: Request,
    offset: int = 0,
    download: bool = False,
    session: Session = Depends(get_db),
) -> dict | FileResponse | Response:
    """Continue-read an attempt log, or download the whole file.

    ``offset`` is a byte index into ``logs/{dag_id}/{run_id}/{attempt_id}.log``,
    not a line index. The JSON body has ``content``, ``next_offset``, and
    ``eof``. Pass ``next_offset`` as the next ``offset`` to append only the
    new bytes. ``download=true`` returns the file as written, including
    timestamp and level prefixes, and ignores ``offset``.
    """
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    attempt = session.get(Attempt, attempt_id)
    if run is None or attempt is None or attempt.run_id != run.id:
        raise HTTPException(status_code=404, detail="attempt not found")
    if actor.service_account_id is not None:
        forbid_run_read(actor, run)
    else:
        require_task_perm(session, actor, run.dag_id, "task.view")
    if offset < 0:
        raise HTTPException(status_code=400, detail="offset must be a byte offset >= 0")
    path = attempt_log_file(run.dag_id, run.id, attempt.id)
    if download:
        filename = f"{attempt.id}.log"
        if not path.is_file():
            return Response(
                content=b"",
                media_type="text/plain; charset=utf-8",
                headers={"Content-Disposition": f'attachment; filename="{filename}"'},
            )
        return FileResponse(
            path,
            media_type="text/plain; charset=utf-8",
            filename=filename,
        )
    content, next_offset, eof = read_log_slice(run.dag_id, run.id, attempt.id, offset)
    return {
        "attempt_id": attempt.id,
        "log_path": attempt.log_path,
        "content": content,
        "offset": offset,
        "next_offset": next_offset,
        "eof": eof,
    }


@router.get("/audits")
def list_audits(
    request: Request,
    session: Session = Depends(get_db),
    page: PageParams = Depends(get_page_params),
    actor_filter: str | None = Query(default=None, alias="actor", max_length=255),
    action_filter: str | None = Query(default=None, alias="action", max_length=255),
    q: str | None = Query(default=None, max_length=255),
) -> dict:
    """Audit rows, newest id first. Non-admins see only rows they wrote.

    The actor, action and text filters run in the database, so ``total`` always
    describes the filtered set rather than the unfiltered page.
    """
    actor = require(request, "read_audit")
    query = select(Audit)
    if actor.role != "admin":
        query = query.where(Audit.actor == actor.username)
    if actor_filter:
        query = query.where(Audit.actor == actor_filter)
    if action_filter:
        query = query.where(Audit.action == action_filter)
    if q and q.strip():
        needle = f"%{q.strip()}%"
        query = query.where(
            or_(
                Audit.actor.ilike(needle),
                Audit.action.ilike(needle),
                Audit.resource_type.ilike(needle),
                Audit.resource_id.ilike(needle),
                cast(Audit.detail, Text).ilike(needle),
            )
        )
    ordered = query.order_by(Audit.id.desc())
    total = count_rows(session, ordered)
    rows = session.scalars(ordered.limit(page.limit).offset(page.offset)).all()
    items = [audit_payload(row) for row in rows]
    return page_payload(items, total=total, limit=page.limit, offset=page.offset)


@router.delete("/audits/{audit_id}", status_code=204)
def delete_audit(
    audit_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    actor = require(request, "purge_audit")
    deleted = delete_audit_rows(session, audit_id=audit_id)
    if deleted != 1:
        raise HTTPException(status_code=404, detail="audit not found")
    append_audit(
        session,
        actor=actor.username,
        action="audit_purged",
        resource_type="audit",
        resource_id=str(audit_id),
        detail={"deleted": 1, "audit_id": audit_id},
    )


@router.post("/audits/purge")
def purge_audits(
    body: AuditPurgeCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "purge_audit")
    deleted = delete_audit_rows(session, before=body.before)
    if deleted:
        append_audit(
            session,
            actor=actor.username,
            action="audit_purged",
            resource_type="audit",
            resource_id=None,
            detail={"deleted": deleted, "before": body.before.isoformat()},
        )
    return {"deleted": deleted}


@router.get("/role-mappings")
def list_role_mappings(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    require(request, "manage_roles")
    rows = session.scalars(select(RoleMapping).order_by(RoleMapping.id.asc())).all()
    return [_mapping_payload(row) for row in rows]


@router.post("/role-mappings", status_code=201)
def create_role_mapping(
    body: RoleMappingCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "manage_roles")
    row = RoleMapping(ldap_group=body.ldap_group.strip(), role=RoleName(body.role))
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="ldap group already mapped") from None
    return _mapping_payload(row)


@router.delete("/role-mappings/{mapping_id}", status_code=204)
def delete_role_mapping(
    mapping_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    require(request, "manage_roles")
    row = session.get(RoleMapping, mapping_id)
    if row is None:
        raise HTTPException(status_code=404, detail="role mapping not found")
    session.delete(row)
    session.flush()


@router.get("/login-whitelist")
def list_login_whitelist(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    require(request, "manage_roles")
    rows = session.scalars(select(LoginWhitelistEntry).order_by(LoginWhitelistEntry.id.asc())).all()
    return [_whitelist_payload(row) for row in rows]


@router.post("/login-whitelist", status_code=201)
def create_login_whitelist_entry(
    body: LoginWhitelistCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "manage_roles")
    row = LoginWhitelistEntry(username=body.username)
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="username already whitelisted") from None
    return _whitelist_payload(row)


@router.delete("/login-whitelist/{entry_id}", status_code=204)
def delete_login_whitelist_entry(
    entry_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    require(request, "manage_roles")
    row = session.get(LoginWhitelistEntry, entry_id)
    if row is None:
        raise HTTPException(status_code=404, detail="whitelist entry not found")
    session.delete(row)
    session.flush()


@router.delete("/dags/{dag_id}", status_code=204)
def delete_dag(dag_id: int, request: Request, session: Session = Depends(get_db)) -> None:
    """Delete an empty task. A task with runs is kept for history."""
    actor = current_actor(request)
    dag, _permissions = require_task_perm(session, actor, dag_id, "task.delete")
    run_count = session.scalar(
        select(func.count()).select_from(Run).where(Run.dag_id == dag_id)
    )
    if run_count:
        raise HTTPException(
            status_code=409,
            detail="task has runs and cannot be deleted",
        )
    from sqlalchemy import delete

    from app.models.design_lock import DesignLock

    # Schedule fire rows reference the task even when no run was queued, so
    # they must go first or PostgreSQL raises a ForeignKeyViolation and the
    # delete becomes a 500.
    session.execute(delete(ScheduleFire).where(ScheduleFire.dag_id == dag_id))
    session.execute(delete(DesignLock).where(DesignLock.dag_id == dag_id))
    session.execute(delete(DagVersion).where(DagVersion.dag_id == dag_id))
    session.delete(dag)
    append_audit(
        session,
        actor=actor.username,
        action="task_deleted",
        resource_type="dag",
        resource_id=str(dag_id),
        detail={"name": dag.name},
    )


    session.commit()
# ---------------------------------------------------------------------------
# Folders
# ---------------------------------------------------------------------------


@router.get("/folders")
def list_folders(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = current_actor(request)
    if is_service_account(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    ensure_system_roles(session)
    folders = session.scalars(
        select(TaskFolder).order_by(TaskFolder.name.asc())
    ).all()
    if is_global_admin(actor):
        counts = dict(
            session.execute(
                select(Dag.folder_id, func.count(Dag.id)).group_by(Dag.folder_id)
            ).all()
        )
        session.commit()
        return [
            {
                "id": folder.id,
                "name": folder.name,
                "task_count": int(counts.get(folder.id, 0)),
                "can_create_task": True,
                "created_at": folder.created_at.isoformat() if folder.created_at else None,
            }
            for folder in folders
        ]

    # Rule: a non-admin sees a folder only when it holds an effective folder
    # ACL there, or when at least one task inside is visible. task_count counts
    # only tasks this actor may view, so hidden task names/counts never leak.
    dags = session.scalars(
        select(Dag).where(Dag.folder_id.is_not(None)).order_by(Dag.id.asc())
    ).all()
    by_folder: dict[int, list[Dag]] = {}
    for dag in dags:
        if dag.folder_id is not None:
            by_folder.setdefault(dag.folder_id, []).append(dag)
    dag_permissions = task_permissions_many(session, actor, dags)
    folder_permissions_by_id = folder_permissions_many(
        session, actor, [folder.id for folder in folders]
    )

    visible: list[dict] = []
    for folder in folders:
        permissions = folder_permissions_by_id.get(folder.id, frozenset())
        visible_count = sum(
            1
            for dag in by_folder.get(folder.id, [])
            if "task.view" in dag_permissions.get(dag.id, frozenset())
        )
        if not permissions and visible_count == 0:
            continue
        visible.append(
            {
                "id": folder.id,
                "name": folder.name,
                "task_count": visible_count,
                "can_create_task": "task.edit" in permissions,
                "created_at": folder.created_at.isoformat() if folder.created_at else None,
            }
        )
    session.commit()
    return visible


@router.post("/folders", status_code=201)
def create_folder(
    body: FolderCreate, request: Request, session: Session = Depends(get_db)
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = TaskFolder(name=body.name.strip())
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="folder name already exists") from None
    append_audit(
        session,
        actor=actor.username,
        action="folder_created",
        resource_type="folder",
        resource_id=str(row.id),
        detail={"name": row.name},
    )
    session.commit()
    return {"id": row.id, "name": row.name, "task_count": 0}


@router.patch("/folders/{folder_id}")
def update_folder(
    folder_id: int,
    body: FolderUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(TaskFolder, folder_id)
    if row is None:
        raise HTTPException(status_code=404, detail="folder not found")
    row.name = body.name.strip()
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="folder name already exists") from None
    append_audit(
        session,
        actor=actor.username,
        action="folder_updated",
        resource_type="folder",
        resource_id=str(row.id),
        detail={"name": row.name},
    )
    session.commit()
    return {"id": row.id, "name": row.name}


@router.delete("/folders/{folder_id}", status_code=204)
def delete_folder(
    folder_id: int, request: Request, session: Session = Depends(get_db)
) -> None:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(TaskFolder, folder_id)
    if row is None:
        raise HTTPException(status_code=404, detail="folder not found")
    used = session.scalar(
        select(func.count()).select_from(Dag).where(Dag.folder_id == folder_id)
    )
    if used:
        raise HTTPException(
            status_code=409,
            detail="folder is not empty",
        )
    session.delete(row)
    append_audit(
        session,
        actor=actor.username,
        action="folder_deleted",
        resource_type="folder",
        resource_id=str(folder_id),
        detail={"name": row.name},
    )


    session.commit()
@router.get("/folders/{folder_id}/acls")
def get_folder_acls(
    folder_id: int, request: Request, session: Session = Depends(get_db)
) -> dict:
    require(request, "manage_roles")
    if session.get(TaskFolder, folder_id) is None:
        raise HTTPException(status_code=404, detail="folder not found")
    session.commit()
    return {"folder_id": folder_id, "entries": _acl_payload(session, FolderAcl, FolderAcl.folder_id, folder_id)}


@router.put("/folders/{folder_id}/acls")
def put_folder_acls(
    folder_id: int,
    body: AclWrite,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    if session.get(TaskFolder, folder_id) is None:
        raise HTTPException(status_code=404, detail="folder not found")
    _replace_acls(session, FolderAcl, FolderAcl.folder_id, folder_id, body)
    append_audit(
        session,
        actor=actor.username,
        action="folder_acl_updated",
        resource_type="folder",
        resource_id=str(folder_id),
        detail={"entries": len(body.entries)},
    )
    session.commit()
    return {"folder_id": folder_id, "entries": _acl_payload(session, FolderAcl, FolderAcl.folder_id, folder_id)}


# ---------------------------------------------------------------------------
# Task ACLs
# ---------------------------------------------------------------------------


@router.get("/dags/{dag_id}/acls")
def get_task_acls(
    dag_id: int, request: Request, session: Session = Depends(get_db)
) -> dict:
    actor = current_actor(request)
    require_task_perm(session, actor, dag_id, "task.manage_access")
    session.commit()
    return {"dag_id": dag_id, "entries": _acl_payload(session, TaskAcl, TaskAcl.dag_id, dag_id)}


@router.put("/dags/{dag_id}/acls")
def put_task_acls(
    dag_id: int,
    body: AclWrite,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require_task_perm(session, actor, dag_id, "task.manage_access")
    _replace_acls(session, TaskAcl, TaskAcl.dag_id, dag_id, body)
    append_audit(
        session,
        actor=actor.username,
        action="task_acl_updated",
        resource_type="dag",
        resource_id=str(dag_id),
        detail={"entries": len(body.entries)},
    )
    session.commit()
    return {"dag_id": dag_id, "entries": _acl_payload(session, TaskAcl, TaskAcl.dag_id, dag_id)}


# ---------------------------------------------------------------------------
# Teams and team membership
# ---------------------------------------------------------------------------


@router.get("/teams")
def list_teams(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = current_actor(request)
    ensure_system_roles(session)
    if is_global_admin(actor):
        teams = session.scalars(select(Team).order_by(Team.name.asc())).all()
    elif actor.username and not is_service_account(actor):
        team_ids = list(
            session.scalars(
                select(TeamMember.team_id).where(TeamMember.username == actor.username)
            ).all()
        )
        teams = (
            session.scalars(
                select(Team).where(Team.id.in_(team_ids)).order_by(Team.name.asc())
            ).all()
            if team_ids
            else []
        )
    else:
        teams = []
    admin_ids = set(team_admin_team_ids(session, actor))
    result = []
    for team in teams:
        members = session.scalars(
            select(TeamMember)
            .where(TeamMember.team_id == team.id)
            .order_by(TeamMember.username.asc())
        ).all()
        result.append(
            {
                "id": team.id,
                "name": team.name,
                "members": [
                    {
                        "id": member.id,
                        "username": member.username,
                        "is_team_admin": bool(member.is_team_admin),
                    }
                    for member in members
                ],
                "can_manage_members": is_global_admin(actor)
                or team.id in admin_ids,
                "is_team_admin": team.id in admin_ids,
            }
        )
    session.commit()
    return result


@router.post("/teams", status_code=201)
def create_team(
    body: TeamCreate, request: Request, session: Session = Depends(get_db)
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = Team(name=body.name.strip())
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="team name already exists") from None
    append_audit(
        session,
        actor=actor.username,
        action="team_created",
        resource_type="team",
        resource_id=str(row.id),
        detail={"name": row.name},
    )
    session.commit()
    return {"id": row.id, "name": row.name, "members": []}


@router.patch("/teams/{team_id}")
def update_team(
    team_id: int,
    body: TeamUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(Team, team_id)
    if row is None:
        raise HTTPException(status_code=404, detail="team not found")
    row.name = body.name.strip()
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="team name already exists") from None
    append_audit(
        session,
        actor=actor.username,
        action="team_updated",
        resource_type="team",
        resource_id=str(row.id),
        detail={"name": row.name},
    )
    session.commit()
    return {"id": row.id, "name": row.name}


@router.delete("/teams/{team_id}", status_code=204)
def delete_team(
    team_id: int, request: Request, session: Session = Depends(get_db)
) -> None:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(Team, team_id)
    if row is None:
        raise HTTPException(status_code=404, detail="team not found")
    from sqlalchemy import delete

    subject = str(team_id)
    session.execute(
        delete(TaskAcl).where(
            TaskAcl.subject_type == "team", TaskAcl.subject_id == subject
        )
    )
    session.execute(
        delete(FolderAcl).where(
            FolderAcl.subject_type == "team", FolderAcl.subject_id == subject
        )
    )
    session.delete(row)
    append_audit(
        session,
        actor=actor.username,
        action="team_deleted",
        resource_type="team",
        resource_id=str(team_id),
        detail={"name": row.name},
    )


    session.commit()
@router.post("/teams/{team_id}/members", status_code=201)
def add_team_member(
    team_id: int,
    body: TeamMemberCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    if not can_manage_team_members(session, actor, team_id):
        raise HTTPException(status_code=403, detail="forbidden")
    if body.is_team_admin and not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    if session.get(Team, team_id) is None:
        raise HTTPException(status_code=404, detail="team not found")
    row = TeamMember(
        team_id=team_id,
        username=body.username.strip(),
        is_team_admin=bool(body.is_team_admin) if is_global_admin(actor) else False,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="username is already a member") from None
    append_audit(
        session,
        actor=actor.username,
        action="team_member_added",
        resource_type="team",
        resource_id=str(team_id),
        detail={"username": row.username, "is_team_admin": row.is_team_admin},
    )
    session.commit()
    return {
        "id": row.id,
        "username": row.username,
        "is_team_admin": bool(row.is_team_admin),
    }


@router.patch("/teams/{team_id}/members/{member_id}")
def update_team_member(
    team_id: int,
    member_id: int,
    body: TeamMemberUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(TeamMember, member_id)
    if row is None or row.team_id != team_id:
        raise HTTPException(status_code=404, detail="team member not found")
    row.is_team_admin = bool(body.is_team_admin)
    session.flush()
    append_audit(
        session,
        actor=actor.username,
        action="team_member_updated",
        resource_type="team",
        resource_id=str(team_id),
        detail={"username": row.username, "is_team_admin": row.is_team_admin},
    )
    session.commit()
    return {
        "id": row.id,
        "username": row.username,
        "is_team_admin": bool(row.is_team_admin),
    }


@router.delete("/teams/{team_id}/members/{member_id}", status_code=204)
def remove_team_member(
    team_id: int,
    member_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    actor = current_actor(request)
    if not can_manage_team_members(session, actor, team_id):
        raise HTTPException(status_code=403, detail="forbidden")
    row = session.get(TeamMember, member_id)
    if row is None or row.team_id != team_id:
        raise HTTPException(status_code=404, detail="team member not found")
    if row.is_team_admin and not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    username = row.username
    # Teams are membership-only. Removing a member never changes the user
    # directory row, its login timestamps, or an already issued session.
    session.delete(row)
    append_audit(
        session,
        actor=actor.username,
        action="team_member_removed",
        resource_type="team",
        resource_id=str(team_id),
        detail={"username": username},
    )


    session.commit()
# ---------------------------------------------------------------------------
# Custom roles
# ---------------------------------------------------------------------------


@router.get("/roles")
def list_roles(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = current_actor(request)
    # Only role managers and people who can actually edit task access need the
    # catalog. An ordinary viewer must not enumerate internal role rows.
    if not can(actor.role, "manage_roles") and not can_manage_task_access(
        session, actor
    ):
        raise HTTPException(status_code=403, detail="forbidden")
    ensure_system_roles(session)
    usage: dict[int, int] = {}
    for model in (FolderAcl, TaskAcl):
        for role_id, count in session.execute(
            select(model.role_id, func.count(model.id)).group_by(model.role_id)
        ).all():
            usage[int(role_id)] = usage.get(int(role_id), 0) + int(count)
    roles = session.scalars(
        select(RbacRole).order_by(RbacRole.is_system.desc(), RbacRole.name.asc())
    ).all()
    session.commit()
    return [
        {
            "id": role.id,
            "name": role.name,
            "permissions": sorted(
                perm for perm in (role.permissions or []) if perm in ALL_PERMISSIONS
            ),
            "is_system": bool(role.is_system),
            "in_use": usage.get(role.id, 0),
        }
        for role in roles
    ]


@router.post("/roles", status_code=201)
def create_role(
    body: RoleCreate, request: Request, session: Session = Depends(get_db)
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    permissions = _clean_permissions(body.permissions)
    row = RbacRole(name=body.name.strip(), permissions=permissions, is_system=False)
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="role name already exists") from None
    append_audit(
        session,
        actor=actor.username,
        action="role_created",
        resource_type="role",
        resource_id=str(row.id),
        detail={"name": row.name, "permissions": permissions},
    )
    session.commit()
    return {
        "id": row.id,
        "name": row.name,
        "permissions": permissions,
        "is_system": False,
        "in_use": 0,
    }


@router.patch("/roles/{role_id}")
def update_role(
    role_id: int,
    body: RoleUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(RbacRole, role_id)
    if row is None:
        raise HTTPException(status_code=404, detail="role not found")
    if row.is_system:
        raise HTTPException(status_code=409, detail="system role is protected")
    if body.name is not None:
        row.name = body.name.strip()
    if body.permissions is not None:
        row.permissions = _clean_permissions(body.permissions)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="role name already exists") from None
    append_audit(
        session,
        actor=actor.username,
        action="role_updated",
        resource_type="role",
        resource_id=str(row.id),
        detail={"name": row.name, "permissions": row.permissions},
    )
    session.commit()
    return {
        "id": row.id,
        "name": row.name,
        "permissions": sorted(row.permissions or []),
        "is_system": False,
    }


@router.delete("/roles/{role_id}", status_code=204)
def delete_role(
    role_id: int, request: Request, session: Session = Depends(get_db)
) -> None:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(RbacRole, role_id)
    if row is None:
        raise HTTPException(status_code=404, detail="role not found")
    if row.is_system:
        raise HTTPException(status_code=409, detail="system role is protected")
    in_use = session.scalar(
        select(func.count()).select_from(FolderAcl).where(FolderAcl.role_id == role_id)
    ) or session.scalar(
        select(func.count()).select_from(TaskAcl).where(TaskAcl.role_id == role_id)
    )
    if in_use:
        raise HTTPException(status_code=409, detail="role is in use")
    name = row.name
    session.delete(row)
    append_audit(
        session,
        actor=actor.username,
        action="role_deleted",
        resource_type="role",
        resource_id=str(role_id),
        detail={"name": name},
    )


    session.commit()
# ---------------------------------------------------------------------------
# Local password users
# ---------------------------------------------------------------------------


def _admin_usernames(session: Session) -> set[str]:
    names = {get_settings().local_admin_username}
    names.update(
        session.scalars(
            select(LocalUser.username).where(LocalUser.is_global_admin.is_(True))
        ).all()
    )
    return names


def _revoke_user_sessions(session: Session, username: str) -> None:
    rows = session.scalars(
        select(AuthSession).where(
            AuthSession.username == username,
            AuthSession.revoked_at.is_(None),
        )
    ).all()
    now = utcnow()
    for row in rows:
        row.revoked_at = now


@router.get("/users")
def list_users(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    """One directory for local accounts, LDAP identities and the built-in admin."""
    actor = current_actor(request)
    if (
        not can(actor.role, "manage_roles")
        and not can_manage_task_access(session, actor)
        and not team_admin_team_ids(session, actor)
    ):
        raise HTTPException(status_code=403, detail="forbidden")
    rows = session.scalars(select(UserIdentity).order_by(UserIdentity.username.asc())).all()
    admins = _admin_usernames(session)
    local_ids = {
        row.username: row.id
        for row in session.scalars(select(LocalUser)).all()
    }
    return [
        {
            "username": row.username,
            "auth_source": row.auth_source,
            "is_active": bool(row.is_active),
            "is_global_admin": row.username in admins,
            "first_login_at": row.first_login_at.isoformat() if row.first_login_at else None,
            "last_login_at": row.last_login_at.isoformat() if row.last_login_at else None,
            "local_user_id": local_ids.get(row.username),
        }
        for row in rows
    ]


@router.patch("/users/{username}")
def update_user_identity(
    username: str,
    body: UserIdentityUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "manage_roles")
    row = identity(session, username)
    if row is None:
        raise HTTPException(status_code=404, detail="user not found")
    if not body.is_active:
        if username == actor.username:
            raise HTTPException(
                status_code=409,
                detail="cannot disable the signed-in account",
            )
        admins = _admin_usernames(session)
        if username in admins and row.is_active:
            active = session.scalars(
                select(UserIdentity).where(
                    UserIdentity.username.in_(admins),
                    UserIdentity.is_active.is_(True),
                )
            ).all()
            if len(active) <= 1:
                raise HTTPException(
                    status_code=409,
                    detail="cannot disable the last active global admin",
                )
        row.is_active = False
        _revoke_user_sessions(session, username)
        action = "user_disabled"
    else:
        row.is_active = True
        action = "user_enabled"
    append_audit(
        session,
        actor=actor.username,
        action=action,
        resource_type="user",
        resource_id=username,
        detail={"username": username, "auth_source": row.auth_source},
    )
    session.commit()
    return {
        "username": row.username,
        "auth_source": row.auth_source,
        "is_active": bool(row.is_active),
    }


@router.get("/local-users")
def list_local_users(
    request: Request, session: Session = Depends(get_db)
) -> list[dict]:
    require(request, "manage_roles")
    rows = session.scalars(select(LocalUser).order_by(LocalUser.username.asc())).all()
    session.commit()
    return [
        {
            "id": row.id,
            "username": row.username,
            "is_global_admin": bool(row.is_global_admin),
            "created_at": row.created_at.isoformat() if row.created_at else None,
        }
        for row in rows
    ]


@router.post("/local-users", status_code=201)
def create_local_user(
    body: LocalUserCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    username = body.username.strip()
    if username == get_settings().local_admin_username:
        raise HTTPException(status_code=409, detail="username is reserved")
    row = LocalUser(
        username=username,
        password_hash=hash_password(body.password),
        is_global_admin=bool(body.is_global_admin),
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="username already exists") from None
    row_identity = ensure_identity(session, row.username, "local")
    row_identity.auth_source = "local"
    row_identity.is_active = True
    append_audit(
        session,
        actor=actor.username,
        action="local_user_created",
        resource_type="local_user",
        resource_id=str(row.id),
        detail={"username": row.username, "is_global_admin": row.is_global_admin},
    )
    session.commit()
    return {
        "id": row.id,
        "username": row.username,
        "is_global_admin": bool(row.is_global_admin),
    }


@router.patch("/local-users/{user_id}")
def update_local_user(
    user_id: int,
    body: LocalUserUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(LocalUser, user_id)
    if row is None:
        raise HTTPException(status_code=404, detail="local user not found")
    if body.password is not None:
        row.password_hash = hash_password(body.password)
    if body.is_global_admin is not None:
        row.is_global_admin = bool(body.is_global_admin)
    session.flush()
    append_audit(
        session,
        actor=actor.username,
        action="local_user_updated",
        resource_type="local_user",
        resource_id=str(row.id),
        detail={"username": row.username, "is_global_admin": row.is_global_admin},
    )
    session.commit()
    return {
        "id": row.id,
        "username": row.username,
        "is_global_admin": bool(row.is_global_admin),
    }


@router.delete("/local-users/{user_id}", status_code=204)
def delete_local_user(
    user_id: int, request: Request, session: Session = Depends(get_db)
) -> None:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(LocalUser, user_id)
    if row is None:
        raise HTTPException(status_code=404, detail="local user not found")
    if actor.local_user_id == row.id:
        raise HTTPException(status_code=409, detail="cannot delete the signed-in account")
    username = row.username
    session.delete(row)
    _revoke_user_sessions(session, username)
    row_identity = identity(session, username)
    if row_identity is not None and row_identity.auth_source == "local":
        session.delete(row_identity)
    append_audit(
        session,
        actor=actor.username,
        action="local_user_deleted",
        resource_type="local_user",
        resource_id=str(user_id),
        detail={"username": username},
    )


    session.commit()
# ---------------------------------------------------------------------------
# Access helpers
# ---------------------------------------------------------------------------


def _clean_permissions(values: list[str]) -> list[str]:
    unknown = sorted({value for value in values if value not in ALL_PERMISSIONS})
    if unknown:
        raise HTTPException(
            status_code=422,
            detail=f"unknown permission: {', '.join(unknown)}",
        )
    return sorted(set(values))


def _acl_payload(session: Session, model, key_column, key_value: int) -> list[dict]:
    cache = {role.id: role for role in session.scalars(select(RbacRole)).all()}
    rows = session.scalars(
        select(model).where(key_column == key_value).order_by(model.id.asc())
    ).all()
    entries: list[dict] = []
    for row in rows:
        role = cache.get(row.role_id)
        entries.append(
            {
                "id": row.id,
                "subject_type": row.subject_type,
                "subject_id": row.subject_id,
                "role_id": row.role_id,
                "role_name": role.name if role is not None else "",
                "effect": row.effect,
            }
        )
    return entries


def _replace_acls(session: Session, model, key_column, key_value: int, body: AclWrite) -> None:
    from sqlalchemy import delete

    ensure_system_roles(session)
    roles = {role.id: role for role in session.scalars(select(RbacRole)).all()}
    team_ids = {
        int(entry.subject_id.strip())
        for entry in body.entries
        if entry.subject_type == "team" and entry.subject_id.strip().isdigit()
    }
    known_teams = (
        set(session.scalars(select(Team.id).where(Team.id.in_(team_ids))).all())
        if team_ids
        else set()
    )
    seen: set[tuple[str, str, int]] = set()
    for entry in body.entries:
        subject = entry.subject_id.strip()
        if entry.subject_type == "team":
            if not subject.isdigit() or int(subject) not in known_teams:
                raise HTTPException(status_code=422, detail="unknown team")
        elif not subject:
            raise HTTPException(status_code=422, detail="username is required")
        if entry.role_id not in roles:
            raise HTTPException(status_code=422, detail="unknown role")
        key = (entry.subject_type, subject, entry.role_id, entry.effect)
        if key in seen:
            raise HTTPException(status_code=422, detail="duplicate ACL entry")
        seen.add(key)
    session.execute(delete(model).where(key_column == key_value))
    for entry in body.entries:
        session.add(
            model(
                **{key_column.key: key_value},
                subject_type=entry.subject_type,
                subject_id=entry.subject_id.strip(),
                role_id=entry.role_id,
                effect=entry.effect,
            )
        )
    session.flush()


def _raise_queue_error(exc: Exception) -> None:
    if isinstance(exc, DagNotFound):
        raise HTTPException(status_code=404, detail="dag not found") from None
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


def _whitelist_payload(row: LoginWhitelistEntry) -> dict:
    return {"id": row.id, "username": row.username}


def _mapping_payload(row: RoleMapping) -> dict:
    role = row.role.value if hasattr(row.role, "value") else str(row.role)
    return {"id": row.id, "ldap_group": row.ldap_group, "role": role}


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
    items = [run_summary_payload(row, version=number) for row, number in rows]
    return page_payload(items, total=total, limit=page.limit, offset=page.offset)


def _dag_body(
    dag: Dag,
    latest: Run | None,
    *,
    published: bool,
    version: int | None = None,
    permissions: frozenset[str] | None = None,
    folder_name: str | None = None,
) -> dict:
    payload = dag_payload(dag, latest, published=published, version=version)
    payload.update(summarize_schedule(dag, published=published))
    payload["folder_id"] = dag.folder_id
    payload["folder_name"] = folder_name
    payload["permissions"] = sorted(permissions or ())
    return payload


def _one_dag_body(
    session: Session,
    dag: Dag,
    latest: Run | None,
    *,
    published: bool,
    permissions: frozenset[str] | None = None,
    folder_name: str | None = None,
) -> dict:
    version = None
    if latest is not None:
        version = _version_numbers(session, [latest]).get(latest.dag_version_id)
    if folder_name is None and dag.folder_id is not None:
        folder = session.get(TaskFolder, dag.folder_id)
        folder_name = folder.name if folder is not None else None
    return _dag_body(
        dag,
        latest,
        published=published,
        version=version,
        permissions=permissions,
        folder_name=folder_name,
    )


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


def _require_service_task(session: Session, actor: Actor, dag_id: int) -> None:
    account_id = actor.service_account_id
    if account_id is None or not granted_published_task(session, account_id, dag_id):
        raise HTTPException(status_code=403, detail="forbidden")


def _run_reader(request: Request) -> Actor:
    """Humans need read_runs. A service account is limited to runs it started."""
    actor = current_actor(request)
    if actor.service_account_id is not None:
        return actor
    return require(request, "read_runs")


def require_task_perm_new_session(
    dag_id: int, actor: Actor, permission: str
) -> None:
    """Check a task permission when the caller will open its own transaction."""
    from app.database import get_session_factory

    session = get_session_factory()()
    try:
        require_task_perm(session, actor, dag_id, permission)
    finally:
        session.close()


def _service_version_payload(row: DagVersion) -> dict:
    payload = version_payload(row)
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


_TRANSITION_LOCK_TIMEOUT_MS = 2_000


def _transition(session: Session, run_id: int, target: RunStatus) -> dict:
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
            run = tx.session.get(Run, run_id)
            if run is None:
                raise HTTPException(status_code=404, detail="run not found")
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
            except InvalidTransition as exc:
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
            tx.commit()
            return payload
    except OperationalError:
        raise HTTPException(
            status_code=503,
            detail="run is busy, retry",
            headers={"Retry-After": "1"},
        ) from None
