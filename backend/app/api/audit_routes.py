"""Audit log reads and the separate admin purge path."""

from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import Text, cast, func, or_, select
from sqlalchemy.orm import Session

from app.api.deps import (
    require,
)
from app.api.multi_query import split_multi
from app.api.pagination import PageParams, count_rows, get_page_params, page_payload
from app.database import get_db
from app.models.audit import Audit
from app.schemas import (
    AuditPurgeCreate,
)
from app.services.audit_log import append_audit
from app.services.audit_purge import delete_audit_rows
from app.services.serialization import (
    audit_payload,
)

router = APIRouter()


def _audit_bound(value: datetime | None) -> datetime | None:
    """Normalize a tz-aware bound to naive UTC, matching stored timestamps."""
    if value is None or value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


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
    """
    actor = require(request, "read_audit")
    actors = split_multi(actor_filter)
    actions = split_multi(action_filter)
    resource_types = split_multi(resource_type_filter)
    start = _audit_bound(date_from)
    end = _audit_bound(date_to)
    if start is not None and end is not None and end < start:
        raise HTTPException(status_code=422, detail="to must be on or after from")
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
    if start is not None:
        query = query.where(Audit.created_at >= start)
    if end is not None:
        query = query.where(Audit.created_at <= end)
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


@router.get("/audits/facets")
def audit_facets(
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    """Distinct actors, actions and resource types with row counts.

    Protected with the same session gate as ``GET /audits`` plus the admin-only
    boundary: unauthenticated callers are rejected with 401 and non-admin
    sessions with 403.
    """
    actor = require(request, "read_audit")
    if actor.role != "admin":
        raise HTTPException(status_code=403, detail="forbidden")

    def grouped(column) -> list[dict[str, object]]:
        rows = session.execute(
            select(column, func.count(Audit.id)).group_by(column).order_by(column.asc())
        ).all()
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
