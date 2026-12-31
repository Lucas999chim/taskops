"""LDAP login allow-list.

Writes commit before they return. The ``get_db`` dependency commits in its
teardown, which FastAPI runs after the response has been sent, so a client
that reads immediately after a 201/204 can otherwise observe the pre-write
state.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import (
    Int4Id,
    require,
)
from app.config import get_settings
from app.database import get_db
from app.models.access import LocalUser
from app.models.local_admin import LocalAdmin
from app.models.login_whitelist import LoginWhitelistEntry
from app.models.user_identity import UserIdentity
from app.schemas import LoginWhitelistCreate
from app.services.audit_log import (
    LOGIN_WHITELIST_ADDED,
    LOGIN_WHITELIST_REMOVED,
    append_audit,
)

router = APIRouter()


def _whitelist_payload(row: LoginWhitelistEntry) -> dict:
    return {"id": row.id, "username": row.username}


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
    actor = require(request, "manage_roles")
    local_user = session.scalar(
        select(LocalUser.id).where(LocalUser.username == body.username)
    )
    local_admin = session.scalar(
        select(LocalAdmin.id).where(LocalAdmin.username == body.username)
    )
    local_identity = session.scalar(
        select(UserIdentity.id).where(
            UserIdentity.username == body.username,
            UserIdentity.auth_source == "local",
        )
    )
    if (
        body.username == get_settings().local_admin_username
        or local_user is not None
        or local_admin is not None
        or local_identity is not None
    ):
        raise HTTPException(
            status_code=409,
            detail="username is already used by a local account",
        )
    row = LoginWhitelistEntry(username=body.username)
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="username already whitelisted") from None
    append_audit(
        session,
        actor=actor.username,
        action=LOGIN_WHITELIST_ADDED,
        resource_type="login_whitelist",
        resource_id=str(row.id),
        detail={"entry_id": row.id, "username": row.username},
    )
    payload = _whitelist_payload(row)
    session.commit()
    return payload


@router.delete("/login-whitelist/{entry_id}", status_code=204)
def delete_login_whitelist_entry(
    entry_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    actor = require(request, "manage_roles")
    row = session.get(LoginWhitelistEntry, entry_id)
    if row is None:
        raise HTTPException(status_code=404, detail="whitelist entry not found")
    username = row.username
    session.delete(row)
    session.flush()
    append_audit(
        session,
        actor=actor.username,
        action=LOGIN_WHITELIST_REMOVED,
        resource_type="login_whitelist",
        resource_id=str(entry_id),
        detail={"entry_id": entry_id, "username": username},
    )
    session.commit()
