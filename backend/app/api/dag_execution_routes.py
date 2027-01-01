"""Task input schemas plus debug, dry-run, try-run, and trigger endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy.orm import Session

from app.api.deps import (
    INT4_MAX,
    Int4Id,
    current_actor,
)
from app.api.route_helpers import (
    _raise_queue_error,
    _require_service_task,
    apply_run_dag_visibility,
    require_task_perm_new_session,
)
from app.database import get_db
from app.errors import (
    ConcurrencyConflict,
    DagNotFound,
    DagVersionArchived,
    DagVersionMissing,
    DagVersionNotFound,
    DagVersionNotPublished,
    InputSchemaInvalid,
    StartNodeTryRun,
)
from app.models.dag import Dag
from app.schemas import (
    DebugCreate,
    DryRunCreate,
    TriggerCreate,
    TryRunCreate,
)
from app.services.access import (
    can_view_run_dag,
    can_view_technical_logs,
    require_task_perm,
    require_visible_task_perm,
    service_account_permissions,
)
from app.services.service_accounts import has_service_task_grant
from app.services.system_settings import scheduler_maintenance
from app.services.run_inputs import schema_payload
from app.services.serialization import sanitize_run_payload
from app.services.trigger import (
    debug_dag,
    dry_run_dag,
    resolve_run_version,
    trigger_dag,
    try_run_node,
)

router = APIRouter()


@router.get(
    "/dags/{dag_id}/input-schema",
    summary="Read the input schema for one task version",
)
def get_input_schema(
    dag_id: Int4Id,
    request: Request,
    dag_version_id: int | None = Query(default=None, ge=1, le=INT4_MAX),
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
        _require_service_task(session, actor, dag_id, "task.view")
        show_node_id = False
    else:
        _dag, permissions = require_visible_task_perm(session, actor, dag_id, "task.view")
        show_node_id = can_view_run_dag(actor, permissions)
        if node_id is not None and not show_node_id:
            raise HTTPException(status_code=403, detail="forbidden")
    try:
        version = resolve_run_version(
            session,
            dag_id,
            dag_version_id,
            published_only=dag_version_id is None or actor.service_account_id is not None,
        )
        payload = schema_payload(dag_id, version.id, version.definition, node_id=node_id)
        if not show_node_id:
            payload["node_id"] = None
        return payload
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
def debug_dag_route(dag_id: Int4Id, request: Request, body: DebugCreate | None = None) -> dict:
    actor = current_actor(request)
    permissions = require_task_perm_new_session(dag_id, actor, "task.edit")
    payload = body or DebugCreate()
    try:
        result = debug_dag(
            dag_id=dag_id,
            triggered_by=actor.username,
            definition=payload.definition,
            dag_version_id=payload.dag_version_id,
            inputs=payload.inputs,
            actor=actor,
        )
        return apply_run_dag_visibility(result, actor, permissions)
    except Exception as exc:
        _raise_queue_error(exc)
        raise


@router.post("/dags/{dag_id}/dry-run", status_code=201)
def dry_run_route(dag_id: Int4Id, request: Request, body: DryRunCreate | None = None) -> dict:
    actor = current_actor(request)
    permissions = require_task_perm_new_session(dag_id, actor, "task.edit")
    payload = body or DryRunCreate()
    try:
        result = dry_run_dag(
            dag_id=dag_id,
            triggered_by=actor.username,
            definition=payload.definition,
            dag_version_id=payload.dag_version_id,
            inputs=payload.inputs,
            actor=actor,
        )
        return apply_run_dag_visibility(result, actor, permissions)
    except Exception as exc:
        _raise_queue_error(exc)
        raise


@router.post("/dags/{dag_id}/try-run", status_code=201)
def try_run_route(dag_id: Int4Id, body: TryRunCreate, request: Request) -> dict:
    actor = current_actor(request)
    permissions = require_task_perm_new_session(dag_id, actor, "task.edit")
    try:
        result = try_run_node(
            dag_id=dag_id,
            triggered_by=actor.username,
            node_id=body.node_id,
            definition=body.definition,
            dag_version_id=body.dag_version_id,
            inputs=body.inputs,
            actor=actor,
        )
        return apply_run_dag_visibility(result, actor, permissions)
    except Exception as exc:
        _raise_queue_error(exc)
        raise


@router.post(
    "/dags/{dag_id}/trigger",
    status_code=201,
    summary="Trigger a published task version",
)
def trigger_dag_route(
    dag_id: Int4Id,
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
        permissions = service_account_permissions(session, actor.service_account_id)
        if "task.trigger" not in permissions:
            raise HTTPException(status_code=403, detail="forbidden")
        target = session.get(Dag, dag_id)
        if (
            target is not None
            and not target.is_enabled
            and has_service_task_grant(session, actor.service_account_id, dag_id)
        ):
            # A granted task that is merely disabled is a formal-trigger 409
            # ("Task is disabled.") with a trigger_rejected audit, not a 403.
            pass
        else:
            _require_service_task(session, actor, dag_id, "task.trigger")
        # The request session must not hold a read lock across the trigger write.
        session.rollback()
    else:
        _dag, permissions = require_task_perm(session, actor, dag_id, "task.trigger")
    maintenance = scheduler_maintenance(session)
    if maintenance["paused"] and maintenance["block_manual_triggers"]:
        raise HTTPException(
            status_code=503,
            detail="Maintenance mode is active: manual triggers are temporarily disabled.",
        )
    try:
        queued = trigger_dag(
            dag_id=dag_id,
            triggered_by=actor.username,
            dag_version_id=payload.dag_version_id,
            inputs=payload.inputs,
            actor=actor,
        )
        if not can_view_technical_logs(session, actor, dag_id):
            sanitize_run_payload(queued)
        else:
            queued["can_view_technical_logs"] = True
        return apply_run_dag_visibility(queued, actor, permissions)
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
