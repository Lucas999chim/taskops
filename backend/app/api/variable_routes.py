"""Centralized Variables administration.

Writes commit before they return so a client that reads immediately after a
201/204 observes the stored state. Secret values are encrypted before insert
and are never echoed by a response or written to audit detail.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import Int4Id, current_actor
from app.database import get_db
from app.models.access import Team
from app.models.variable import Variable
from app.schemas import VariableCreate, VariableUpdate
from app.services.access import (
    can_manage_all_variables,
    can_read_variables,
    team_admin_team_ids,
    visible_connection_team_ids,
)
from app.services.audit_log import append_audit
from app.services.rbac import Actor
from app.services.secrets import CredentialError
from app.services.variables import (
    audit_detail,
    revealed_value,
    stored_value,
    variable_payload,
    variable_references,
)

router = APIRouter()


def _require_reader(request: Request, session: Session) -> Actor:
    actor = current_actor(request)
    if not can_read_variables(session, actor):
        raise HTTPException(status_code=403, detail="forbidden")
    return actor


def _validated_team(session: Session, team_id: int | None) -> Team | None:
    if team_id is None:
        return None
    team = session.get(Team, team_id)
    if team is None:
        raise HTTPException(status_code=422, detail="team not found")
    return team


def _require_team_write(session: Session, actor: Actor, team_id: int | None) -> None:
    """Global admins write any scope; team admins only their own team."""
    if can_manage_all_variables(actor):
        return
    if team_id is not None and team_id in set(team_admin_team_ids(session, actor)):
        return
    raise HTTPException(status_code=403, detail="forbidden")


def _require_row_write(session: Session, actor: Actor, row: Variable) -> None:
    if can_manage_all_variables(actor):
        return
    if row.team_id is None:
        raise HTTPException(status_code=403, detail="forbidden")
    if row.team_id not in set(team_admin_team_ids(session, actor)):
        raise HTTPException(status_code=403, detail="forbidden")


def _audit(
    session: Session,
    actor: Actor,
    action: str,
    row: Variable,
    *,
    changed_fields: list[str] | None = None,
) -> None:
    team_name = row.team.name if row.team is not None else None
    append_audit(
        session,
        actor=actor.username,
        action=action,
        resource_type="variable",
        resource_id=str(row.id),
        detail=audit_detail(row, team_name=team_name, changed_fields=changed_fields),
    )


@router.get("/variables")
def list_variables(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = _require_reader(request, session)
    team_ids = visible_connection_team_ids(session, actor)
    query = select(Variable).order_by(
        Variable.key.asc(), Variable.team_id.asc().nullsfirst(), Variable.id.asc()
    )
    if team_ids is not None:
        if team_ids:
            query = query.where(
                or_(Variable.team_id.is_(None), Variable.team_id.in_(sorted(team_ids)))
            )
        else:
            query = query.where(Variable.team_id.is_(None))
    rows = session.scalars(query).all()
    return [variable_payload(row) for row in rows]


@router.get("/variables/{variable_id}/references")
def get_variable_references(
    variable_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = _require_reader(request, session)
    row = session.get(Variable, variable_id)
    if row is None:
        raise HTTPException(status_code=404, detail="variable not found")
    team_ids = visible_connection_team_ids(session, actor)
    if team_ids is not None and row.team_id is not None and row.team_id not in team_ids:
        raise HTTPException(status_code=403, detail="forbidden")
    return variable_references(session, actor, row)


@router.post("/variables", status_code=201)
def create_variable(
    body: VariableCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    # Authorize the requested scope before checking whether the Team row exists
    # so callers cannot probe Team ids through 403 vs 422 responses.
    _require_team_write(session, actor, body.team_id)
    if body.is_secret and body.value == "":
        raise HTTPException(
            status_code=422, detail="secret variables require a non-empty value"
        )
    team = _validated_team(session, body.team_id)
    row = Variable(
        key=body.key,
        value=stored_value(body.value, is_secret=bool(body.is_secret)),
        is_secret=bool(body.is_secret),
        description=body.description,
        team=team,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="variable key already exists") from None
    session.refresh(row)
    _audit(session, actor, "variable_created", row)
    payload = variable_payload(row)
    session.commit()
    return payload


@router.patch("/variables/{variable_id}")
def update_variable(
    variable_id: Int4Id,
    body: VariableUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    row = session.get(Variable, variable_id)
    if row is None:
        raise HTTPException(status_code=404, detail="variable not found")
    _require_row_write(session, actor, row)
    fields = body.model_fields_set
    if "team_id" in fields:
        # Authorization must run before existence validation for the same
        # reason as create: no Team existence probing through status codes.
        _require_team_write(session, actor, body.team_id)
        team = _validated_team(session, body.team_id)
        row.team = team
    if "description" in fields:
        if body.description is None:
            raise HTTPException(status_code=422, detail="description is required")
        row.description = body.description
    if "is_secret" in fields and body.is_secret is None:
        raise HTTPException(status_code=422, detail="is_secret is required")
    current_secret = bool(row.is_secret)
    new_secret = bool(body.is_secret) if "is_secret" in fields else current_secret
    if "value" in fields:
        if body.value is None:
            raise HTTPException(status_code=422, detail="value is required")
        if new_secret and body.value == "":
            raise HTTPException(
                status_code=422, detail="secret variables require a non-empty value"
            )
        row.value = stored_value(body.value, is_secret=new_secret)
    elif new_secret != current_secret:
        try:
            plaintext = revealed_value(row.value, is_secret=current_secret)
        except CredentialError:
            raise HTTPException(
                status_code=500, detail="variable value cannot be decrypted"
            ) from None
        if new_secret and plaintext == "":
            raise HTTPException(
                status_code=422, detail="secret variables require a non-empty value"
            )
        row.value = stored_value(plaintext, is_secret=new_secret)
    row.is_secret = new_secret
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="variable key already exists") from None
    session.refresh(row)
    changed_fields = sorted(fields)
    _audit(session, actor, "variable_updated", row, changed_fields=changed_fields)
    payload = variable_payload(row)
    session.commit()
    return payload


@router.delete("/variables/{variable_id}", status_code=204)
def delete_variable(
    variable_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    actor = current_actor(request)
    row = session.get(Variable, variable_id)
    if row is None:
        raise HTTPException(status_code=404, detail="variable not found")
    _require_row_write(session, actor, row)
    detail = audit_detail(row)
    session.delete(row)
    session.flush()
    append_audit(
        session,
        actor=actor.username,
        action="variable_deleted",
        resource_type="variable",
        resource_id=str(variable_id),
        detail=detail,
    )
    session.commit()
