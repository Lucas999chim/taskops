"""Audit log reads and the separate admin purge path."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import Text, cast, or_, select
from sqlalchemy.orm import Session

from app.api.deps import (
    require,
)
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
