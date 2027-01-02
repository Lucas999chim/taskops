"""Task (DAG) CRUD, drafts, versions, schedules, dashboard, and design leases."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import (
    INT4_MAX,
    Int4Id,
    current_actor,
    require,
    require_session,
)
from app.api.pagination import PageParams, get_page_params
from app.api.route_helpers import (
    _active_versions_for,
    _can_select_with_permissions,
    _dag_body,
    _dag_runs,
    _is_published,
    _latest_run,
    _one_dag_body,
    _published_ids,
    _require_service_task,
    _service_version_payload,
    _version_numbers,
    _with_latest_runs,
)
from app.config import get_settings
from app.database import get_db
from app.errors import (
    DagNotFound,
    DagVersionActive,
    DagVersionArchived,
    DagVersionNotFound,
    DagVersionNotPublished,
    DesignLeaseLost,
    DesignLocked,
    EmptyGraph,
    GuardedAction,
    InvalidLeaseKey,
    ScheduleRejected,
)
from app.models.access import (
    TaskFolder,
)
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.schemas import (
    DagCreate,
    DagUpdate,
    DagVersionCreate,
    DraftWrite,
    FailureAlertsWrite,
    PythonSyntaxHint,
    PythonSyntaxIn,
    PythonSyntaxOut,
    ScheduleWrite,
)
from app.services.access import (
    ALL_PERMISSIONS,
    can_create_task,
    can_view_run_dag,
    can_view_task_definition,
    folder_permissions,
    is_global_admin,
    is_service_account,
    require_task_perm,
    require_visible_task_perm,
    task_permissions_many,
    visible_task_ids,
)
from app.services.audit_log import (
    TASK_CREATED,
    TASK_DISABLED,
    TASK_ENABLED,
    VERSION_ARCHIVED,
    VERSION_PUBLISHED,
    append_audit,
)
from app.services.connection_scope import connection_scope_error
from app.services.dashboard import RangeRejected, dashboard_summary
from app.services.design_lock import LeaseKey, holding
from app.services.design_lock import claim as claim_lease
from app.services.design_lock import release as release_lease
from app.services.external_task_refs import external_task_error, trigger_task_error
from app.services.failure_alerts import (
    FailureAlertError,
    failure_alerts_payload,
    send_test_alert,
    update_failure_alerts,
    validate_failure_alert_settings,
)
from app.services.graph import (
    branch_edge_error,
    control_timeout_error,
    cycle_error,
    display_name_error,
    duplicate_node_id_error,
    env_keys_error,
    is_empty_graph,
    limits_error,
    retry_settings_error,
    sql_execute_options_error,
    unknown_operator_error,
)
from app.services.html_sanitize import sanitize_definition_html
from app.services.operators.python import check_python_syntax
from app.services.run_inputs import input_schema_error
from app.services.schedule import (
    advance_cursor_for_reenable,
    clear_pending_schedule_fires,
    preview_schedule,
    read_schedule,
    save_schedule,
    tick_schedules,
)
from app.services.rbac import Actor
from app.services.serialization import (
    lease_payload,
    strip_run_summary_node_ids,
    version_payload,
)
from app.services.trigger import (
    activate_version,
    append_version,
    archive_version,
    resolve_active_version,
)
from app.services.trigger_rules import trigger_rule_error

router = APIRouter()


def _version_payload_for(
    actor: Actor, permissions: frozenset[str], row: DagVersion, *, is_active: bool
) -> dict:
    payload = version_payload(row, is_active=is_active)
    if not can_view_task_definition(actor, permissions):
        payload.pop("definition", None)
    return payload


LEASE_HEADER = "X-Design-Lease"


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
            "is_enabled": True,
            "folder_id": dag.folder_id,
            "permissions": sorted(permissions),
        }
        # FastAPI sends the response before it closes the ``get_db`` dependency,
        # so a flush alone would let the client request the new DAG (for example
        # POST /dags/{id}/versions) while the row is still uncommitted and
        # invisible to the next connection. Commit while the request is still
        # inside the handler so creation is read-after-write safe.
        append_audit(
            session,
            actor=actor.username,
            action=TASK_CREATED,
            resource_type="dag",
            resource_id=str(dag.id),
            detail={
                "dag_id": dag.id,
                "name": dag.name,
                "folder_id": dag.folder_id,
            },
        )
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
    visible = visible_task_ids(session, actor)
    if not visible:
        return []
    dags = session.scalars(
        select(Dag).where(Dag.id.in_(visible)).order_by(Dag.id.asc())
    ).all()
    published_ids = _published_ids(session)
    pairs = _with_latest_runs(session, dags, None)
    versions = _version_numbers(session, [run for _, run in pairs if run is not None])
    folders = {row.id: row.name for row in session.scalars(select(TaskFolder)).all()}
    dags_in_order = [dag for dag, _run in pairs]
    permissions = task_permissions_many(session, actor, dags_in_order)
    active_versions = _active_versions_for(session, dags_in_order)
    items: list[dict] = []
    for dag, latest in pairs:
        dag_permissions = permissions.get(dag.id, frozenset())
        payload = _dag_body(
            dag,
            latest,
            published=dag.id in published_ids,
            version=versions[latest.dag_version_id] if latest is not None else None,
            permissions=dag_permissions,
            folder_name=folders.get(dag.folder_id) if dag.folder_id else None,
            active_version_id=(
                active_versions[dag.id].id if active_versions.get(dag.id) is not None else None
            ),
            active_version=(
                active_versions[dag.id].version
                if active_versions.get(dag.id) is not None
                else None
            ),
            can_select_version=_can_select_with_permissions(actor, dag_permissions),
        )
        if isinstance(payload.get("latest_run"), dict) and not can_view_run_dag(
            actor, dag_permissions
        ):
            strip_run_summary_node_ids(payload["latest_run"])
        items.append(payload)
    return items


@router.get("/dashboard/summary")
def dashboard_summary_route(
    request: Request,
    session: Session = Depends(get_db),
    range: str = "24h",
    date_from: str | None = None,
    date_to: str | None = None,
    folder_id: int | None = Query(default=None, ge=1, le=INT4_MAX),
) -> dict:
    """One aggregate payload for the homepage dashboard.

    Every widget is scoped here, at the server: the visible task ids come from
    ``visible_dag_ids`` and every query filters on them, so restricted users
    never learn about tasks they cannot view. A user with no visible task gets
    a zero payload with HTTP 200, not a 403.

    ``range`` is ``24h``, ``7d``, ``30d`` or ``custom``. Custom ranges use
    ``date_from`` and ``date_to`` calendar dates evaluated in the Macau time
    zone.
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
def get_dag(dag_id: Int4Id, request: Request, session: Session = Depends(get_db)) -> dict:
    actor = current_actor(request)
    dag, permissions = require_visible_task_perm(session, actor, dag_id, "task.view")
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
        actor=actor,
    )


@router.get("/dags/{dag_id}/failure-alerts")
def get_dag_failure_alerts(
    dag_id: Int4Id, request: Request, session: Session = Depends(get_db)
) -> dict:
    actor = current_actor(request)
    dag, _permissions = require_task_perm(session, actor, dag_id, "task.edit")
    return failure_alerts_payload(dag)


@router.put("/dags/{dag_id}/failure-alerts")
def put_dag_failure_alerts(
    dag_id: Int4Id,
    body: FailureAlertsWrite,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    dag, _permissions = require_task_perm(session, actor, dag_id, "task.edit")
    try:
        values = body.normalized()
        payload = update_failure_alerts(session, actor, dag, **values)
    except FailureAlertError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from None
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    session.commit()
    return payload


@router.post("/dags/{dag_id}/failure-alerts/test")
def test_dag_failure_alerts(
    dag_id: Int4Id,
    request: Request,
    body: FailureAlertsWrite | None = None,
    session: Session = Depends(get_db),
) -> dict:
    """Send a live test alert through the saved or submitted enabled channels."""
    actor = current_actor(request)
    dag, _permissions = require_task_perm(session, actor, dag_id, "task.edit")
    if body is None:
        saved = failure_alerts_payload(dag)
        values = {
            "alert_on_failure": saved["alert_on_failure"],
            "email_enabled": saved["email_enabled"],
            "email_to": saved["email_to"],
            "email_cc": saved["email_cc"],
            "email_bcc": saved["email_bcc"],
            "webhook_enabled": saved["webhook_enabled"],
            "webhook_path": saved["webhook_path"],
            "smtp_connection_id": saved["smtp_connection_id"],
            "http_connection_id": saved["http_connection_id"],
            "sla_seconds": saved["sla_seconds"],
        }
    else:
        try:
            values = body.normalized()
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None
    try:
        config, smtp_id, http_id, _sla = validate_failure_alert_settings(
            session, actor, **values
        )
    except FailureAlertError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from None
    if not config["email_enabled"] and not config["webhook_enabled"]:
        raise HTTPException(
            status_code=422,
            detail="enable email or webhook alerts before sending a test",
        )
    return send_test_alert(
        dag,
        email_enabled=bool(config["email_enabled"]),
        email_to=list(config["email_to"]),
        email_cc=list(config["email_cc"]),
        email_bcc=list(config["email_bcc"]),
        smtp_connection_id=smtp_id,
        webhook_enabled=bool(config["webhook_enabled"]),
        webhook_path=str(config["webhook_path"]),
        http_connection_id=http_id,
    )


@router.get("/dags/{dag_id}/schedule")
def get_dag_schedule(dag_id: Int4Id, request: Request, session: Session = Depends(get_db)) -> dict:
    actor = current_actor(request)
    dag, _permissions = require_visible_task_perm(session, actor, dag_id, "task.view")
    published = _is_published(session, dag_id)
    return read_schedule(session, dag, published=published)


@router.put("/dags/{dag_id}/schedule")
def put_dag_schedule(
    dag_id: Int4Id,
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
    dag_id: Int4Id,
    body: ScheduleWrite,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    """Check cron, daily time, and timezone without saving."""
    actor = current_actor(request)
    require_visible_task_perm(session, actor, dag_id, "task.view")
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
    dag_id: Int4Id,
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
    if body.concurrency is not None:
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
    if "is_enabled" in body.model_fields_set:
        if body.is_enabled is None:
            raise HTTPException(status_code=422, detail="is_enabled must be a boolean")
        wanted = bool(body.is_enabled)
        if wanted != bool(dag.is_enabled):
            detail: dict[str, object] = {"dag_id": dag.id, "name": dag.name}
            if wanted:
                dag.is_enabled = True
                # Skip every window missed while disabled: re-enabling starts
                # scheduling from now instead of catching up.
                detail["schedule_cursor_advanced"] = advance_cursor_for_reenable(
                    session, dag
                )
                action = TASK_ENABLED
            else:
                # Existing queued/running runs finish; saved schedule fields
                # stay intact so re-enabling needs no re-entry. Pending
                # unclaimed fires must not replay after re-enabling.
                dag.is_enabled = False
                clear_pending_schedule_fires(session, dag.id)
                action = TASK_DISABLED
            append_audit(
                session,
                actor=actor.username,
                action=action,
                resource_type="dag",
                resource_id=str(dag.id),
                detail=detail,
            )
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
        actor=actor,
    )


@router.get("/dags/{dag_id}/runs")
def list_dag_runs(
    dag_id: Int4Id,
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
    dag_id: Int4Id,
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
    dag_id: Int4Id,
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
def list_dag_versions(dag_id: Int4Id, request: Request, session: Session = Depends(get_db)) -> list[dict]:
    """Published versions, newest first, including archived rows.

    Archived rows stay visible and read-only. Trigger, debug, try-run, and
    dry-run still reject an archived id. A service account receives the same
    rows without the definition.
    """
    actor = current_actor(request)
    permissions: frozenset[str] = frozenset()
    if actor.service_account_id is not None:
        _require_service_task(session, actor, dag_id, "task.view")
    else:
        _dag, permissions = require_visible_task_perm(session, actor, dag_id, "task.view")
    dag = session.get(Dag, dag_id)
    active = resolve_active_version(session, dag) if dag is not None else None
    rows = session.scalars(
        select(DagVersion)
        .where(
            DagVersion.dag_id == dag_id,
            DagVersion.published.is_(True),
        )
        .order_by(DagVersion.version.desc())
    ).all()
    if actor.service_account_id is not None:
        return [
            _service_version_payload(row, is_active=active is not None and row.id == active.id)
            for row in rows
        ]
    return [
        _version_payload_for(
            actor,
            permissions,
            row,
            is_active=active is not None and row.id == active.id,
        )
        for row in rows
    ]


@router.get(
    "/dags/{dag_id}/versions/{version_id}",
    summary="Get one published version of a task with its definition",
)
def get_dag_version(
    dag_id: Int4Id,
    version_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
    actor: Actor = Depends(require_session),
) -> dict:
    """Return one published snapshot with its full definition for diffing.

    The list route keeps returning definitions for compatibility, while the
    diff dialog fetches one snapshot per side on demand through this route.
    ``created_by`` stays null: dag_versions has no actor column and this
    change adds no migration.
    """
    if is_service_account(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    _dag, permissions = require_visible_task_perm(session, actor, dag_id, "task.view")
    version = session.get(DagVersion, version_id)
    if version is None or version.dag_id != dag_id or not version.published:
        raise HTTPException(status_code=404, detail="version not found")
    dag = session.get(Dag, dag_id)
    active = resolve_active_version(session, dag) if dag is not None else None
    payload = version_payload(
        version, is_active=active is not None and version.id == active.id
    )
    body = {
        "id": payload["id"],
        "version": payload["version"],
        "is_active": payload["is_active"],
        "archived": payload["archived"],
        "created_at": payload["created_at"],
        "created_by": None,
    }
    if can_view_task_definition(actor, permissions):
        body["definition"] = payload["definition"]
    return body


@router.get("/dags/{dag_id}/draft")
def get_dag_draft(dag_id: Int4Id, request: Request, session: Session = Depends(get_db)) -> dict:
    """Read the saved draft canvas.

    task.view is enough so viewers can diff the draft against the active
    version. Writing the draft still requires task.edit.
    """
    actor = current_actor(request)
    if is_service_account(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    dag, permissions = require_visible_task_perm(session, actor, dag_id, "task.view")
    payload: dict = {}
    if can_view_task_definition(actor, permissions):
        payload["definition"] = sanitize_definition_html(dag.draft_definition)
    if "task.edit" in permissions:
        # Viewers may diff the draft, but the server workdir path is only
        # useful to editors and must not leak to read-only callers.
        payload["workdir_root"] = str(get_settings().operator_workdir_path())
    return payload


@router.post("/dags/{dag_id}/design-lock")
def claim_design_lock(dag_id: Int4Id, request: Request, session: Session = Depends(get_db)) -> dict:
    """Acquire, renew, or watch the Design lease. Holder heartbeat and spectator poll."""
    actor = current_actor(request)
    require_task_perm(session, actor, dag_id, "task.edit")
    try:
        result = claim_lease(dag_id, _required_lease_key(request), actor.username)
    except DagNotFound:
        raise HTTPException(status_code=404, detail="dag not found") from None
    return lease_payload(result)


@router.delete("/dags/{dag_id}/design-lock", status_code=204)
def release_design_lock(dag_id: Int4Id, request: Request, session: Session = Depends(get_db)) -> None:
    """Free the lease when this tab holds it. Otherwise a no-op."""
    actor = current_actor(request)
    require_task_perm(session, actor, dag_id, "task.edit")
    try:
        release_lease(dag_id, _required_lease_key(request))
    except DagNotFound:
        raise HTTPException(status_code=404, detail="dag not found") from None


@router.put("/dags/{dag_id}/draft")
def put_dag_draft(dag_id: Int4Id, body: DraftWrite, request: Request) -> dict:
    """Store the canvas without publishing a version."""
    actor = current_actor(request)
    with _design_guard(dag_id, request, actor.username, "save", permission="task.edit") as session:
        dag = session.get(Dag, dag_id)
        assert dag is not None
        problem = limits_error(body.definition)
        if problem:
            raise HTTPException(status_code=400, detail=problem)
        problem = retry_settings_error(body.definition)
        if problem:
            raise HTTPException(status_code=400, detail=problem)
        problem = external_task_error(
            session,
            actor,
            dag_id,
            body.definition,
            require_complete=False,
        )
        if problem:
            raise HTTPException(status_code=422, detail=problem)
        problem = trigger_task_error(
            session,
            actor,
            dag_id,
            body.definition,
            require_complete=False,
        )
        if problem:
            raise HTTPException(status_code=422, detail=problem)
        problem = connection_scope_error(session, actor, dag_id, body.definition)
        if problem:
            raise HTTPException(status_code=403, detail=problem)
        dag.draft_definition = sanitize_definition_html(body.definition)
        session.flush()
        return {"definition": dag.draft_definition}


@router.post("/dags/{dag_id}/versions", status_code=201)
def create_dag_version(dag_id: Int4Id, body: DagVersionCreate, request: Request) -> dict:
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
        problem = limits_error(body.definition)
        if problem:
            raise HTTPException(status_code=400, detail=problem)
        problem = env_keys_error(body.definition)
        if problem:
            raise HTTPException(status_code=400, detail=problem)
        problem = sql_execute_options_error(body.definition)
        if problem:
            raise HTTPException(status_code=400, detail=problem)
        problem = retry_settings_error(body.definition)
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
        problem = unknown_operator_error(body.definition)
        if problem:
            raise HTTPException(status_code=422, detail=problem)
        problem = external_task_error(
            session,
            actor,
            dag_id,
            body.definition,
            require_complete=True,
        )
        if problem:
            raise HTTPException(status_code=422, detail=problem)
        problem = trigger_task_error(
            session,
            actor,
            dag_id,
            body.definition,
            require_complete=True,
        )
        if problem:
            raise HTTPException(status_code=422, detail=problem)
        problem = connection_scope_error(session, actor, dag_id, body.definition)
        if problem:
            raise HTTPException(status_code=403, detail=problem)
        dag = session.get(Dag, dag_id)
        assert dag is not None
        previous_active = resolve_active_version(session, dag)
        version = append_version(session, dag_id, body.definition, published=True)
        if body.set_active or previous_active is None:
            dag.active_version_id = version.id
        elif dag.active_version_id != previous_active.id:
            # Legacy rows have active_version_id NULL and rely on the fallback
            # newest published version. Pin the old active before the new row
            # would otherwise become the fallback.
            dag.active_version_id = previous_active.id
        # Publishing is also the latest draft: keep the canvas from reloading
        # an older saved draft right after a direct publish.
        dag.draft_definition = version.definition
        session.flush()
        is_active = dag.active_version_id == version.id
        append_audit(
            session,
            actor=actor.username,
            action=VERSION_PUBLISHED,
            resource_type="dag",
            resource_id=str(dag.id),
            detail={
                "dag_id": dag.id,
                "version_id": version.id,
                "version_number": version.version,
                "is_active": is_active,
            },
        )
        return {
            "id": version.id,
            "dag_id": dag_id,
            "version": version.version,
            "is_active": is_active,
        }


@router.post("/dags/{dag_id}/versions/{version_id}/activate")
def activate_dag_version(
    dag_id: Int4Id,
    version_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
    actor: Actor = Depends(require_session),
) -> dict:
    """Promote any published, non-archived version to active.

    This deliberately does not take the Design draft lease: an editor must be
    able to roll back while someone else holds the draft lock.
    """
    if is_service_account(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    _dag, permissions = require_task_perm(session, actor, dag_id, "task.publish")
    try:
        version = activate_version(
            session, dag_id, version_id, actor_name=actor.username
        )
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
    except EmptyGraph:
        raise HTTPException(status_code=400, detail="empty graph cannot be activated") from None
    payload = _version_payload_for(actor, permissions, version, is_active=True)
    session.commit()
    return payload


@router.post("/dags/{dag_id}/versions/{version_id}/archive")
def archive_dag_version(dag_id: Int4Id, version_id: Int4Id, request: Request) -> dict:
    actor = current_actor(request)
    try:
        with _design_guard(
            dag_id, request, actor.username, "archive", permission="task.publish"
        ) as session:
            existing = session.get(DagVersion, version_id)
            was_archived = (
                existing is not None
                and existing.dag_id == dag_id
                and bool(existing.archived)
            )
            version = archive_version(session, dag_id, version_id)
            if not was_archived:
                append_audit(
                    session,
                    actor=actor.username,
                    action=VERSION_ARCHIVED,
                    resource_type="dag",
                    resource_id=str(dag_id),
                    detail={
                        "dag_id": dag_id,
                        "version_id": version.id,
                        "version_number": version.version,
                    },
                )
            dag = session.get(Dag, dag_id)
            active = resolve_active_version(session, dag) if dag is not None else None
            _dag, permissions = require_task_perm(
                session, actor, dag_id, "task.publish"
            )
            return _version_payload_for(
                actor,
                permissions,
                version,
                is_active=active is not None and version.id == active.id,
            )
    except DagVersionNotFound:
        raise HTTPException(status_code=404, detail="version not found") from None
    except DagVersionNotPublished:
        raise HTTPException(
            status_code=400,
            detail="This version is not published and cannot be run formally. You can debug or dry-run it.",
        ) from None
    except DagVersionActive:
        raise HTTPException(
            status_code=400,
            detail="The active version cannot be archived.",
        ) from None
