"""User identity rows and local user accounts."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import (
    current_actor,
    require,
)
from app.config import get_settings
from app.database import get_db
from app.models.access import (
    LocalUser,
    Team,
    TeamMember,
)
from app.models.auth_session import AuthSession
from app.models.user_identity import UserIdentity
from app.schemas import (
    LocalUserCreate,
    LocalUserUpdate,
    UserIdentityUpdate,
)
from app.services.access import (
    can_manage_task_access,
    team_admin_team_ids,
)
from app.services.audit_log import append_audit
from app.services.lifecycle import utcnow
from app.services.passwords import hash_password
from app.services.rbac import can
from app.services.user_directory import ensure_identity, identity

router = APIRouter()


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
    team_ids = sorted({team_id for team_id in body.team_ids})
    teams: list[Team] = []
    for team_id in team_ids:
        team = session.get(Team, team_id)
        if team is None:
            raise HTTPException(status_code=422, detail=f"team {team_id} not found")
        teams.append(team)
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
    for team in teams:
        session.add(
            TeamMember(
                team_id=team.id,
                username=row.username,
                is_team_admin=False,
            )
        )
    append_audit(
        session,
        actor=actor.username,
        action="local_user_created",
        resource_type="local_user",
        resource_id=str(row.id),
        detail={
            "username": row.username,
            "is_global_admin": row.is_global_admin,
            "team_ids": [team.id for team in teams],
        },
    )
    session.commit()
    return {
        "id": row.id,
        "username": row.username,
        "is_global_admin": bool(row.is_global_admin),
        "team_ids": [team.id for team in teams],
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
