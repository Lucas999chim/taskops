"""Task JSON export/import and one-click Clone routes."""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import INT4_MAX, Int4Id, current_actor
from app.database import get_db
from app.models.access import TaskFolder
from app.models.dag import Dag
from app.schemas import TaskCloneRequest, TaskImportRequest
from app.services.access import (
    ALL_PERMISSIONS,
    can_create_task,
    can_view_task_definition,
    folder_permissions,
    is_global_admin,
    is_service_account,
    task_permissions,
)
from app.services.audit_log import (
    TASK_CLONED,
    TASK_IMPORTED,
    append_audit,
)
from app.services.access import visible_connection_team_ids
from app.services.external_task_refs import trigger_task_error
from app.services.failure_alerts import build_failure_alerts_payload
from app.services.task_transfer import (
    TaskTransferError,
    build_export_document,
    clone_definition_for_actor,
    clone_failure_alerts_for_actor,
    disabled_failure_alerts,
    ensure_name_available,
    prepare_import,
    select_export_definition,
    task_slug,
)
from app.services.trigger import resolve_active_version

router = APIRouter()


def _visible_dag_or_deny(session: Session, actor, dag_id: int) -> Dag:
    """Task loader for view-or-edit task transfer permissions."""
    dag = session.get(Dag, dag_id)
    if dag is None:
        raise HTTPException(status_code=404, detail="dag not found")
    permissions = task_permissions(session, actor, dag)
    if not permissions & {"task.view", "task.edit"}:
        raise HTTPException(status_code=403, detail="forbidden")
    if not dag.is_enabled and "task.edit" not in permissions:
        raise HTTPException(status_code=404, detail="dag not found")
    return dag


def _require_definition_read(session: Session, actor, dag: Dag) -> None:
    """Task definition export/clone requires edit or view-DAG access on the source."""
    permissions = task_permissions(session, actor, dag)
    if not can_view_task_definition(actor, permissions):
        raise HTTPException(status_code=403, detail="forbidden")


def _require_target_folder(session: Session, actor, folder_id: int | None) -> None:
    if is_service_account(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    if folder_id is not None and session.get(TaskFolder, folder_id) is None:
        raise HTTPException(status_code=404, detail="folder not found")
    if not can_create_task(session, actor, folder_id):
        raise HTTPException(
            status_code=403,
            detail="task.edit on the target folder is required",
        )


@router.get("/dags/{dag_id}/export")
def export_dag(
    dag_id: Int4Id,
    request: Request,
    response: Response,
    session: Session = Depends(get_db),
    source: Literal["active", "draft", "version"] | None = Query(default=None),
    version_id: int | None = Query(default=None, ge=1, le=INT4_MAX),
) -> dict:
    """Download one task as portable, credential-free JSON.

    Default source is the active published version, or the draft when the task
    has never been published. Explicit ``source=draft`` and
    ``source=version&version_id=<id>`` are available for previews and rollbacks.
    """
    actor = current_actor(request)
    if is_service_account(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    dag = _visible_dag_or_deny(session, actor, dag_id)
    _require_definition_read(session, actor, dag)
    try:
        definition = select_export_definition(
            session, dag, source=source, version_id=version_id
        )
    except TaskTransferError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from None
    document = build_export_document(session, dag, definition, actor=actor)
    response.headers["Content-Disposition"] = (
        f'attachment; filename="{task_slug(dag.name)}.taskops.json"'
    )
    return document


@router.post("/dags/import")
def import_dag(
    body: TaskImportRequest,
    request: Request,
    response: Response,
    session: Session = Depends(get_db),
) -> dict:
    """Preview (``dry_run: true``) or create a Draft task from exported JSON.

    Only ``draft_definition`` is written, ``schedule_enabled`` is always false,
    connections are re-bound by ``{kind, name}`` within the actor's Team Scope,
    and missing connections are cleared with structured warnings.
    """
    actor = current_actor(request)
    _require_target_folder(session, actor, body.folder_id)
    try:
        prepared = prepare_import(
            session,
            actor,
            body.export_document(),
            name_override=body.name,
        )
        ensure_name_available(session, prepared.name)
    except TaskTransferError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from None

    permissions = (
        ALL_PERMISSIONS
        if is_global_admin(actor)
        else folder_permissions(session, actor, body.folder_id)
    )
    warnings = {
        "missing_connections": prepared.missing_connections,
        "missing_tasks": prepared.missing_tasks,
        "missing_variables": prepared.missing_variables,
        "missing_plugins": prepared.missing_plugins,
    }
    payload: dict = {
        "dry_run": bool(body.dry_run),
        "name": prepared.name,
        "description": prepared.description,
        "concurrency": prepared.concurrency,
        "pass_output_to_downstream": prepared.pass_output_to_downstream,
        "is_enabled": True,
        "folder_id": body.folder_id,
        "published": False,
        "schedule_enabled": False,
        "nodes_count": prepared.nodes_count,
        "edges_count": prepared.edges_count,
        "matched_connections": prepared.matched_connections,
        "permissions": sorted(permissions),
        "warnings": warnings,
        "environment_notes": prepared.environment_notes,
        "definition": prepared.definition,
        "failure_alerts": build_failure_alerts_payload(
            alert_on_failure=prepared.alert_on_failure,
            smtp_connection_id=prepared.alert_smtp_connection_id,
            http_connection_id=prepared.alert_http_connection_id,
            config=prepared.alert_config,
            sla_seconds=prepared.sla_seconds,
        ),
    }
    if body.dry_run:
        return payload

    dag = Dag(
        name=prepared.name,
        description=prepared.description,
        folder_id=body.folder_id,
        concurrency=prepared.concurrency,
        pass_output_to_downstream=prepared.pass_output_to_downstream,
        is_enabled=True,
        alert_on_failure=prepared.alert_on_failure,
        alert_smtp_connection_id=prepared.alert_smtp_connection_id,
        alert_http_connection_id=prepared.alert_http_connection_id,
        alert_config=prepared.alert_config,
        sla_seconds=prepared.sla_seconds,
        schedule_enabled=False,
        schedule_cron=prepared.schedule_cron,
        schedule_daily_time=prepared.schedule_daily_time,
        schedule_timezone=prepared.schedule_timezone,
        schedule_start=prepared.schedule_start,
        schedule_end=prepared.schedule_end,
        schedule_catch_up=prepared.schedule_catch_up,
        schedule_cursor=None,
        schedule_updated_at=None,
        draft_definition=prepared.definition,
    )
    session.add(dag)
    try:
        session.flush()
    except IntegrityError:
        session.rollback()
        raise HTTPException(status_code=409, detail="dag name already exists") from None
    payload["id"] = dag.id
    append_audit(
        session,
        actor=actor.username,
        action=TASK_IMPORTED,
        resource_type="dag",
        resource_id=str(dag.id),
        detail={
            "name": dag.name,
            "folder_id": dag.folder_id,
            "nodes_count": prepared.nodes_count,
            "edges_count": prepared.edges_count,
            "matched_connections": prepared.matched_connections,
            "missing_connections": prepared.missing_connections,
            "missing_tasks": prepared.missing_tasks,
            "missing_variables": prepared.missing_variables,
            "missing_plugins": prepared.missing_plugins,
            "schedule_enabled": False,
            "published": False,
            "failure_alerts": {
                "alert_on_failure": prepared.alert_on_failure,
                "email_enabled": prepared.alert_config["email_enabled"],
                "webhook_enabled": prepared.alert_config["webhook_enabled"],
                "sla_seconds": prepared.sla_seconds,
            },
        },
    )
    session.commit()
    response.status_code = 201
    return payload


@router.post("/dags/{dag_id}/clone", status_code=201)
def clone_dag(
    dag_id: Int4Id,
    body: TaskCloneRequest,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    """Create an independent Draft copy of a task's active or draft definition.

    Schedule is copied as configuration but disabled, the schedule cursor is
    cleared, and connection references the actor cannot access are cleared with
    warnings instead of being carried into the copy. No version is published.
    """
    actor = current_actor(request)
    if is_service_account(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    source_dag = _visible_dag_or_deny(session, actor, dag_id)
    _require_definition_read(session, actor, source_dag)
    _require_target_folder(session, actor, body.folder_id)
    name = body.name.strip()
    if name == "":
        raise HTTPException(status_code=422, detail="name is required")
    try:
        ensure_name_available(session, name)
    except TaskTransferError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from None

    if body.source == "active":
        active = resolve_active_version(session, source_dag)
        if active is None or not isinstance(active.definition, dict):
            raise HTTPException(status_code=404, detail="active version not found")
        source_definition = active.definition
    else:
        if not isinstance(source_dag.draft_definition, dict):
            raise HTTPException(status_code=404, detail="draft definition not found")
        source_definition = source_dag.draft_definition

    try:
        cloned_definition, missing_connections = clone_definition_for_actor(
            session, actor, source_definition
        )
    except TaskTransferError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from None
    trigger_problem = trigger_task_error(
        session, actor, 0, cloned_definition, require_complete=False
    )
    if trigger_problem:
        raise HTTPException(status_code=422, detail=trigger_problem)
    can_clone_alerts = is_global_admin(actor) or (
        "task.edit" in task_permissions(session, actor, source_dag)
    )
    if can_clone_alerts:
        cloned_alerts = clone_failure_alerts_for_actor(
            session, visible_connection_team_ids(session, actor), source_dag
        )
        missing_connections = [*missing_connections, *cloned_alerts.missing_connections]
    else:
        cloned_alerts = disabled_failure_alerts()

    dag = Dag(
        name=name,
        description=source_dag.description,
        folder_id=body.folder_id,
        concurrency=source_dag.concurrency,
        pass_output_to_downstream=source_dag.pass_output_to_downstream,
        is_enabled=True,
        alert_on_failure=cloned_alerts.alert_on_failure,
        alert_smtp_connection_id=cloned_alerts.smtp_connection_id,
        alert_http_connection_id=cloned_alerts.http_connection_id,
        alert_config=cloned_alerts.config,
        sla_seconds=cloned_alerts.sla_seconds,
        schedule_enabled=False,
        schedule_cron=source_dag.schedule_cron,
        schedule_daily_time=source_dag.schedule_daily_time,
        schedule_timezone=source_dag.schedule_timezone,
        schedule_start=source_dag.schedule_start,
        schedule_end=source_dag.schedule_end,
        schedule_catch_up=source_dag.schedule_catch_up,
        schedule_cursor=None,
        schedule_updated_at=None,
        draft_definition=cloned_definition,
    )
    session.add(dag)
    try:
        session.flush()
    except IntegrityError:
        session.rollback()
        raise HTTPException(status_code=409, detail="dag name already exists") from None

    permissions = (
        ALL_PERMISSIONS
        if is_global_admin(actor)
        else folder_permissions(session, actor, body.folder_id)
    )
    payload = {
        "id": dag.id,
        "name": dag.name,
        "description": dag.description,
        "concurrency": dag.concurrency,
        "pass_output_to_downstream": dag.pass_output_to_downstream,
        "is_enabled": True,
        "folder_id": dag.folder_id,
        "published": False,
        "schedule_enabled": False,
        "permissions": sorted(permissions),
        "source_dag_id": source_dag.id,
        "source": body.source,
        "warnings": {"missing_connections": missing_connections},
        "definition": cloned_definition,
        "failure_alerts": build_failure_alerts_payload(
            alert_on_failure=cloned_alerts.alert_on_failure,
            smtp_connection_id=cloned_alerts.smtp_connection_id,
            http_connection_id=cloned_alerts.http_connection_id,
            config=cloned_alerts.config,
            sla_seconds=cloned_alerts.sla_seconds,
        ),
    }
    append_audit(
        session,
        actor=actor.username,
        action=TASK_CLONED,
        resource_type="dag",
        resource_id=str(dag.id),
        detail={
            "name": dag.name,
            "source_dag_id": source_dag.id,
            "source": body.source,
            "folder_id": dag.folder_id,
            "missing_connections": missing_connections,
            "schedule_enabled": False,
            "published": False,
            "failure_alerts": {
                "alert_on_failure": cloned_alerts.alert_on_failure,
                "email_enabled": cloned_alerts.config["email_enabled"],
                "webhook_enabled": cloned_alerts.config["webhook_enabled"],
                "sla_seconds": cloned_alerts.sla_seconds,
            },
        },
    )
    session.commit()
    return payload
