"""Audit log reads and the separate admin purge path."""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import Text, cast, func, or_, select
from sqlalchemy.orm import Session

from app.api.deps import (
    Int4Id,
    require,
)
from app.api.multi_query import split_multi
from app.api.pagination import PageParams, count_rows, get_page_params, page_payload
from app.database import get_db
from app.models.audit import Audit
from app.models.dag import Dag
from app.models.run import Run
from app.schemas import (
    AuditPurgeCreate,
)
from app.services.access import (
    can_view_run_dag,
    is_global_admin,
    task_permissions_many,
)
from app.services.audit_log import append_audit
from app.services.audit_purge import delete_audit_rows
from app.services.run_range import RangeError, resolve_audit_range
from app.services.serialization import (
    audit_payload,
    strip_audit_node_identifiers,
)

router = APIRouter()


def _audit_items_for_actor(
    session: Session, actor, rows: list[Audit]
) -> list[dict]:
    """Serialize audit rows, hiding node identifiers the caller may not see.

    A non-admin keeps full detail only for rows about a task where they hold
    an effective ``task.view_dag``. Everything else has node_id/node_ids/
    marked_node_ids/try_node_id-style keys removed recursively from ``detail``.
    Global Admins always keep the complete detail.
    """
    if is_global_admin(actor):
        return [audit_payload(row) for row in rows]
    run_ids: set[int] = set()
    dag_ids: set[int] = set()
    for row in rows:
        if row.resource_type == "run":
            try:
                run_ids.add(int(str(row.resource_id)))
            except (TypeError, ValueError):
                continue
        elif row.resource_type == "dag":
            try:
                dag_ids.add(int(str(row.resource_id)))
            except (TypeError, ValueError):
                continue
    run_dag: dict[int, int] = {}
    for run_id, dag_id in session.execute(
        select(Run.id, Run.dag_id).where(Run.id.in_(run_ids))
    ).all():
        run_dag[int(run_id)] = int(dag_id)
        dag_ids.add(int(dag_id))
    dags = (
        session.scalars(select(Dag).where(Dag.id.in_(dag_ids))).all()
        if dag_ids
        else []
    )
    permissions = task_permissions_many(session, actor, dags)
    visible_dags = {
        dag.id
        for dag in dags
        if can_view_run_dag(actor, permissions.get(dag.id, frozenset()))
    }
    items: list[dict] = []
    for row in rows:
        payload = audit_payload(row)
        target_dag: int | None = None
        if row.resource_type == "run":
            try:
                target_dag = run_dag.get(int(str(row.resource_id)))
            except (TypeError, ValueError):
                target_dag = None
        elif row.resource_type == "dag":
            try:
                target_dag = int(str(row.resource_id))
            except (TypeError, ValueError):
                target_dag = None
        if target_dag is None or target_dag not in visible_dags:
            if payload.get("detail") is not None:
                payload["detail"] = strip_audit_node_identifiers(payload["detail"])
        items.append(payload)
    return items


@router.get("/audits")
def list_audits(
    request: Request,
    session: Session = Depends(get_db),
    page: PageParams = Depends(get_page_params),
    actor_filter: list[str] | None = Query(default=None, alias="actor"),
    action_filter: list[str] | None = Query(default=None, alias="action"),
    resource_type_filter: list[str] | None = Query(default=None, alias="resource_type"),
    date_from: datetime | None = Query(default=None, alias="from"),
    date_to: datetime | None = Query(default=None, alias="to"),
    q: str | None = Query(default=None, max_length=255),
) -> dict:
    """Audit rows, newest id first. Non-admins see only rows they wrote.

    The actor, action, resource type, date range and text filters run in the
    database, so ``total`` always describes the filtered set rather than the
    unfiltered page. Multi-value filters accept repeated or comma-separated
    parameters: values inside one field combine with OR and fields with AND.
    Omitting both date bounds defaults to the last 7 days; explicit ranges are
    capped at 90 days and normalized from offsets to UTC before filtering.
    """
    actor = require(request, "read_audit")
    actors = split_multi(actor_filter)
    actions = split_multi(action_filter)
    resource_types = split_multi(resource_type_filter)
    try:
        start, end = resolve_audit_range(date_from, date_to)
    except RangeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    query = select(Audit)
    if actor.role != "admin":
        query = query.where(Audit.actor == actor.username)
    if actors:
        query = query.where(
            Audit.actor == actors[0] if len(actors) == 1 else Audit.actor.in_(actors)
        )
    if actions:
        query = query.where(
            Audit.action == actions[0] if len(actions) == 1 else Audit.action.in_(actions)
        )
    if resource_types:
        query = query.where(
            Audit.resource_type == resource_types[0]
            if len(resource_types) == 1
            else Audit.resource_type.in_(resource_types)
        )
    query = query.where(Audit.created_at >= start)
    if end is not None:
        query = query.where(Audit.created_at <= end)
    if q and q.strip():
        needle = f"%{q.strip()}%"
        search_clauses = [
            Audit.actor.ilike(needle),
            Audit.action.ilike(needle),
            Audit.resource_type.ilike(needle),
            Audit.resource_id.ilike(needle),
        ]
        if is_global_admin(actor):
            search_clauses.append(cast(Audit.detail, Text).ilike(needle))
        query = query.where(or_(*search_clauses))
    ordered = query.order_by(Audit.id.desc())
    total = count_rows(session, ordered)
    rows = session.scalars(ordered.limit(page.limit).offset(page.offset)).all()
    items = _audit_items_for_actor(session, actor, rows)
    return page_payload(items, total=total, limit=page.limit, offset=page.offset)


@router.get("/audits/facets")
def audit_facets(
    request: Request,
    session: Session = Depends(get_db),
    date_from: datetime | None = Query(default=None, alias="from"),
    date_to: datetime | None = Query(default=None, alias="to"),
) -> dict:
    """Distinct actors, actions and resource types with row counts.

    Protected with the same session gate as ``GET /audits`` plus the admin-only
    boundary: unauthenticated callers are rejected with 401 and non-admin
    sessions with 403. Counts use the same bounded time window as ``GET
    /audits``: omitting both bounds defaults to the last 7 days and explicit
    ranges are capped at 90 days.
    """
    actor = require(request, "read_audit")
    if actor.role != "admin":
        raise HTTPException(status_code=403, detail="forbidden")
    try:
        start, end = resolve_audit_range(date_from, date_to)
    except RangeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None

    def grouped(column) -> list[dict[str, object]]:
        query = (
            select(column, func.count(Audit.id))
            .where(Audit.created_at >= start)
            .group_by(column)
            .order_by(column.asc())
        )
        if end is not None:
            query = query.where(Audit.created_at <= end)
        rows = session.execute(query).all()
        return [
            {"value": str(value), "count": int(count)}
            for value, count in rows
            if value is not None and str(value) != ""
        ]

    return {
        "actors": grouped(Audit.actor),
        "actions": grouped(Audit.action),
        "resource_types": grouped(Audit.resource_type),
    }


@router.delete("/audits/{audit_id}", status_code=204)
def delete_audit(
    audit_id: Int4Id,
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
    try:
        deleted = delete_audit_rows(session, before=body.before)
    except RangeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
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
