"""Role mappings and the login allow-list.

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
    require,
)
from app.database import get_db
from app.models.login_whitelist import LoginWhitelistEntry
from app.models.role_mapping import RoleMapping, RoleName
from app.schemas import (
    LoginWhitelistCreate,
    RoleMappingCreate,
)

router = APIRouter()


def _whitelist_payload(row: LoginWhitelistEntry) -> dict:
    return {"id": row.id, "username": row.username}


def _mapping_payload(row: RoleMapping) -> dict:
    role = row.role.value if hasattr(row.role, "value") else str(row.role)
    return {"id": row.id, "ldap_group": row.ldap_group, "role": role}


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
    payload = _mapping_payload(row)
    session.commit()
    return payload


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
    session.commit()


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
    payload = _whitelist_payload(row)
    session.commit()
    return payload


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
    session.commit()
