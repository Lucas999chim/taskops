"""User identity rows and local user accounts."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import (
    Int4Id,
    current_actor,
    require,
)
from app.config import get_settings
from app.database import get_db
from app.models.access import (
    FolderAcl,
    LocalUser,
    TaskAcl,
    Team,
    TeamMember,
)
from app.models.auth_session import AuthSession
from app.models.login_whitelist import LoginWhitelistEntry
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
            select(UserIdentity.username).where(UserIdentity.is_global_admin.is_(True))
        ).all()
    )
    return names


def _active_admin_count(session: Session, admins: set[str] | None = None) -> int:
    admin_names = _admin_usernames(session) if admins is None else admins
    if not admin_names:
        return 0
    return len(
        session.scalars(
            select(UserIdentity.id).where(
                UserIdentity.username.in_(admin_names),
                UserIdentity.is_active.is_(True),
            )
        ).all()
    )


def _is_row_global_admin(row: UserIdentity, admins: set[str]) -> bool:
    return bool(row.is_global_admin or row.username in admins)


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
    whitelist_rows = session.scalars(
        select(LoginWhitelistEntry).order_by(LoginWhitelistEntry.id.asc())
    ).all()
    whitelist_ids = {entry.username: entry.id for entry in whitelist_rows}
    identity_usernames = {row.username for row in rows}
    merged: list[dict] = [
        {
            "username": row.username,
            "auth_source": row.auth_source,
            "is_active": bool(row.is_active),
            "is_global_admin": _is_row_global_admin(row, admins),
            "first_login_at": row.first_login_at.isoformat() if row.first_login_at else None,
            "last_login_at": row.last_login_at.isoformat() if row.last_login_at else None,
            "local_user_id": local_ids.get(row.username),
            "whitelist_entry_id": whitelist_ids.get(row.username),
            "pending_allowlist": False,
        }
        for row in rows
    ]
    for entry in whitelist_rows:
        if entry.username in identity_usernames:
            continue
        # Pending LDAP allowlist entries appear once in Users without a
        # directory identity until their first successful sign-in.
        merged.append(
            {
                "username": entry.username,
                "auth_source": "ldap",
                "is_active": True,
                "is_global_admin": False,
                "first_login_at": None,
                "last_login_at": None,
                "local_user_id": None,
                "whitelist_entry_id": entry.id,
                "pending_allowlist": True,
            }
        )
    merged.sort(key=lambda item: (item["username"].lower(), item["username"]))
    return merged


@router.patch("/users/{username}")
def update_user_identity(
    username: str,
    body: UserIdentityUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "manage_roles")
    if body.is_active is None and body.is_global_admin is None:
        raise HTTPException(status_code=422, detail="no user updates supplied")
    row = identity(session, username)
    if row is None:
        raise HTTPException(status_code=404, detail="user not found")

    settings = get_settings()
    admins = _admin_usernames(session)
    was_admin = _is_row_global_admin(row, admins)
    was_active = bool(row.is_active)

    if body.is_active is False and username == settings.local_admin_username:
        raise HTTPException(
            status_code=409,
            detail="cannot disable the built-in local admin",
        )

    if body.is_global_admin is False:
        if username == settings.local_admin_username:
            raise HTTPException(
                status_code=409,
                detail="cannot demote the built-in local admin",
            )
        if was_admin and was_active and _active_admin_count(session, admins) <= 1:
            raise HTTPException(
                status_code=409,
                detail="cannot demote the last active global admin",
            )

    if body.is_active is False:
        if username == actor.username:
            raise HTTPException(
                status_code=409,
                detail="cannot disable the signed-in account",
            )
        if was_admin and was_active and _active_admin_count(session, admins) <= 1:
            raise HTTPException(
                status_code=409,
                detail="cannot disable the last active global admin",
            )

    # Also guard disabling and demoting simultaneously only if this was the sole admin
    actions: list[str] = []
    if body.is_active is not None:
        if not body.is_active:
            row.is_active = False
            _revoke_user_sessions(session, username)
            actions.append("user_disabled")
        else:
            row.is_active = True
            actions.append("user_enabled")

    if body.is_global_admin is not None:
        next_admin = bool(body.is_global_admin)
        row.is_global_admin = next_admin
        local_user = session.scalar(
            select(LocalUser).where(LocalUser.username == username)
        )
        if local_user is not None:
            local_user.is_global_admin = next_admin
        actions.append("user_role_updated")

    session.flush()
    detail = {
        "username": username,
        "auth_source": row.auth_source,
        "is_active": bool(row.is_active),
        "is_global_admin": bool(row.is_global_admin or username == settings.local_admin_username),
    }
    for act in actions:
        append_audit(
            session,
            actor=actor.username,
            action=act,
            resource_type="user",
            resource_id=username,
            detail=detail,
        )
    session.commit()
    return detail


@router.get("/local-users")
def list_local_users(
    request: Request, session: Session = Depends(get_db)
) -> list[dict]:
    require(request, "manage_roles")
    rows = session.scalars(select(LocalUser).order_by(LocalUser.username.asc())).all()
    identities = {
        row.username: bool(row.is_global_admin)
        for row in session.scalars(select(UserIdentity)).all()
    }
    session.commit()
    return [
        {
            "id": row.id,
            "username": row.username,
            "is_global_admin": identities.get(row.username, bool(row.is_global_admin)),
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
    ldap_identity = session.scalar(
        select(UserIdentity.id).where(
            UserIdentity.username == username,
            UserIdentity.auth_source == "ldap",
        )
    )
    if ldap_identity is not None:
        raise HTTPException(
            status_code=409,
            detail="username is already used by an LDAP account",
        )
    allowlisted = session.scalar(
        select(LoginWhitelistEntry.id).where(LoginWhitelistEntry.username == username)
    )
    if allowlisted is not None:
        raise HTTPException(
            status_code=409,
            detail="username is already on the LDAP allowlist",
        )
    if identity(session, username) is not None:
        raise HTTPException(status_code=409, detail="username already exists")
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
    row_identity = ensure_identity(
        session,
        row.username,
        "local",
        is_global_admin=bool(body.is_global_admin),
    )
    row_identity.auth_source = "local"
    row_identity.is_active = True
    row_identity.is_global_admin = bool(body.is_global_admin)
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
    user_id: Int4Id,
    body: LocalUserUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(LocalUser, user_id)
    if row is None:
        raise HTTPException(status_code=404, detail="local user not found")
    row_identity = identity(session, row.username)
    admins = _admin_usernames(session)
    was_admin = bool(
        row_identity.is_global_admin if row_identity is not None else row.is_global_admin
    )
    was_active = bool(row_identity.is_active) if row_identity is not None else True
    if (
        body.is_global_admin is False
        and was_admin
        and was_active
        and _active_admin_count(session, admins) <= 1
    ):
        raise HTTPException(
            status_code=409,
            detail="cannot demote the last active global admin",
        )
    if body.password is not None:
        row.password_hash = hash_password(body.password)
    if body.is_global_admin is not None:
        next_admin = bool(body.is_global_admin)
        row.is_global_admin = next_admin
        synced = ensure_identity(
            session, row.username, "local", is_global_admin=next_admin
        )
        synced.is_global_admin = next_admin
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
    user_id: Int4Id, request: Request, session: Session = Depends(get_db)
) -> None:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(LocalUser, user_id)
    if row is None:
        raise HTTPException(status_code=404, detail="local user not found")
    if actor.local_user_id == row.id:
        raise HTTPException(status_code=409, detail="cannot delete the signed-in account")
    username = row.username
    row_identity = identity(session, username)
    admins = _admin_usernames(session)
    if (
        row_identity is not None
        and row_identity.is_active
        and _is_row_global_admin(row_identity, admins)
        and _active_admin_count(session, admins) <= 1
    ):
        raise HTTPException(
            status_code=409,
            detail="cannot delete the last active global admin",
        )
    session.delete(row)
    _revoke_user_sessions(session, username)
    session.execute(delete(TeamMember).where(TeamMember.username == username))
    session.execute(
        delete(FolderAcl).where(
            FolderAcl.subject_type == "user",
            FolderAcl.subject_id == username,
        )
    )
    session.execute(
        delete(TaskAcl).where(
            TaskAcl.subject_type == "user",
            TaskAcl.subject_id == username,
        )
    )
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
