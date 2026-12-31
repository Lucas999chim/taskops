"""Team and RBAC role administration."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, File, HTTPException, Path, Request, UploadFile
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import (
    current_actor,
    require,
)
from app.database import get_db
from app.models.access import (
    FolderAcl,
    RbacRole,
    TaskAcl,
    TaskFolder,
    Team,
    TeamMember,
)
from app.models.dag import Dag
from app.models.service_account import ServiceAccount
from app.schemas import (
    ApiDocsSettingWrite,
    AppearanceSettingsWrite,
    ExamplesSettingWrite,
    RoleCreate,
    RoleUpdate,
    SchedulerMaintenanceWrite,
    TeamCreate,
    TeamMemberCreate,
    TeamMemberUpdate,
    TeamUpdate,
)
from app.services.access import (
    ALL_PERMISSIONS,
    SYSTEM_ROLES,
    can_manage_task_access,
    can_manage_team_members,
    ensure_system_roles,
    is_global_admin,
    is_service_account,
    is_system_role_customized,
    team_admin_team_ids,
)
from app.services.api_docs_settings import (
    api_docs_setting_payload,
    normalise_operations,
    public_api_docs_operations,
    reset_public_api_docs_operations,
    set_public_api_docs_operations,
    unknown_operations,
)
from app.services.audit_log import (
    APPEARANCE_UPDATED,
    BRAND_ICON_RESET,
    BRAND_ICON_UPDATED,
    ROLE_RESET,
    SCHEDULER_PAUSED,
    SCHEDULER_RESUMED,
    append_audit,
)
from app.services.brand_icon import (
    BRAND_ICON_KEY,
    MAX_BRAND_ICON_BYTES,
    BrandIconError,
    brand_icon_limit_message,
    reset_brand_icon,
    save_brand_icon,
)
from app.services.connection_scope import team_connection_bindings
from app.services.heartbeat import worker_oracle_driver_health
from app.services.lifecycle import utcnow
from app.services.sql_driver import get_oracle_driver_mode
from app.services.rbac import can
from app.services.schedule import advance_schedule_cursors
from app.services.system_settings import (
    APPEARANCE_SETTINGS,
    DEFAULT_SHOW_BUILTIN_EXAMPLES,
    SCHEDULER_MAINTENANCE,
    SHOW_BUILTIN_EXAMPLES,
    appearance_settings,
    bounded_scheduler_reason,
    default_scheduler_maintenance,
    iso_utc_timestamp,
    save_appearance_settings,
    scheduler_maintenance,
    set_setting,
    show_builtin_examples,
)

router = APIRouter()


def _clean_permissions(values: list[str]) -> list[str]:
    unknown = sorted({value for value in values if value not in ALL_PERMISSIONS})
    if unknown:
        raise HTTPException(
            status_code=422,
            detail=f"unknown permission: {', '.join(unknown)}",
        )
    return sorted(set(values))


@router.get("/teams")
def list_teams(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = current_actor(request)
    ensure_system_roles(session)
    if is_global_admin(actor):
        teams = session.scalars(select(Team).order_by(Team.name.asc())).all()
    elif actor.username and not is_service_account(actor):
        team_ids = list(
            session.scalars(
                select(TeamMember.team_id).where(TeamMember.username == actor.username)
            ).all()
        )
        teams = (
            session.scalars(
                select(Team).where(Team.id.in_(team_ids)).order_by(Team.name.asc())
            ).all()
            if team_ids
            else []
        )
    else:
        teams = []
    admin_ids = set(team_admin_team_ids(session, actor))
    result = []
    for team in teams:
        members = session.scalars(
            select(TeamMember)
            .where(TeamMember.team_id == team.id)
            .order_by(TeamMember.username.asc())
        ).all()
        result.append(
            {
                "id": team.id,
                "name": team.name,
                "members": [
                    {
                        "id": member.id,
                        "username": member.username,
                        "is_team_admin": bool(member.is_team_admin),
                    }
                    for member in members
                ],
                "can_manage_members": is_global_admin(actor)
                or team.id in admin_ids,
                "is_team_admin": team.id in admin_ids,
            }
        )
    session.commit()
    return result


@router.post("/teams", status_code=201)
def create_team(
    body: TeamCreate, request: Request, session: Session = Depends(get_db)
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = Team(name=body.name.strip())
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="team name already exists") from None
    append_audit(
        session,
        actor=actor.username,
        action="team_created",
        resource_type="team",
        resource_id=str(row.id),
        detail={"name": row.name},
    )
    session.commit()
    return {"id": row.id, "name": row.name, "members": []}


@router.patch("/teams/{team_id}")
def update_team(
    team_id: int,
    body: TeamUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(Team, team_id)
    if row is None:
        raise HTTPException(status_code=404, detail="team not found")
    row.name = body.name.strip()
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="team name already exists") from None
    append_audit(
        session,
        actor=actor.username,
        action="team_updated",
        resource_type="team",
        resource_id=str(row.id),
        detail={"name": row.name},
    )
    session.commit()
    return {"id": row.id, "name": row.name}


@router.delete("/teams/{team_id}", status_code=204)
def delete_team(
    team_id: int, request: Request, session: Session = Depends(get_db)
) -> None:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(Team, team_id)
    if row is None:
        raise HTTPException(status_code=404, detail="team not found")
    from sqlalchemy import delete

    # Never let deleting a team silently downgrade its private connections to
    # Global: refuse and list the bound connections until an admin clears or
    # moves their Team scope first.
    bindings = team_connection_bindings(session, team_id)
    if bindings:
        names = ", ".join(str(item["name"]) for item in bindings)
        raise HTTPException(
            status_code=409,
            detail={
                "message": f"team is still scoped to connections: {names}",
                "connections": bindings,
            },
        )

    # Never let deleting a team silently downgrade its private variables to
    # Global. Refuse and list the bound variables until an admin deletes them
    # or moves them to another Team scope first.
    from app.services.variables import team_variable_bindings

    variable_bindings = team_variable_bindings(session, team_id)
    if variable_bindings:
        keys = ", ".join(str(item["key"]) for item in variable_bindings)
        raise HTTPException(
            status_code=409,
            detail={
                "message": f"team is still scoped to variables: {keys}",
                "variables": variable_bindings,
            },
        )

    subject = str(team_id)
    session.execute(
        delete(TaskAcl).where(
            TaskAcl.subject_type == "team", TaskAcl.subject_id == subject
        )
    )
    session.execute(
        delete(FolderAcl).where(
            FolderAcl.subject_type == "team", FolderAcl.subject_id == subject
        )
    )
    session.delete(row)
    append_audit(
        session,
        actor=actor.username,
        action="team_deleted",
        resource_type="team",
        resource_id=str(team_id),
        detail={"name": row.name},
    )


    session.commit()


@router.post("/teams/{team_id}/members", status_code=201)
def add_team_member(
    team_id: int,
    body: TeamMemberCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    if not can_manage_team_members(session, actor, team_id):
        raise HTTPException(status_code=403, detail="forbidden")
    if body.is_team_admin and not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    if session.get(Team, team_id) is None:
        raise HTTPException(status_code=404, detail="team not found")
    row = TeamMember(
        team_id=team_id,
        username=body.username.strip(),
        is_team_admin=bool(body.is_team_admin) if is_global_admin(actor) else False,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="username is already a member") from None
    append_audit(
        session,
        actor=actor.username,
        action="team_member_added",
        resource_type="team",
        resource_id=str(team_id),
        detail={"username": row.username, "is_team_admin": row.is_team_admin},
    )
    session.commit()
    return {
        "id": row.id,
        "username": row.username,
        "is_team_admin": bool(row.is_team_admin),
    }


@router.patch("/teams/{team_id}/members/{member_id}")
def update_team_member(
    team_id: int,
    member_id: int,
    body: TeamMemberUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(TeamMember, member_id)
    if row is None or row.team_id != team_id:
        raise HTTPException(status_code=404, detail="team member not found")
    row.is_team_admin = bool(body.is_team_admin)
    session.flush()
    append_audit(
        session,
        actor=actor.username,
        action="team_member_updated",
        resource_type="team",
        resource_id=str(team_id),
        detail={"username": row.username, "is_team_admin": row.is_team_admin},
    )
    session.commit()
    return {
        "id": row.id,
        "username": row.username,
        "is_team_admin": bool(row.is_team_admin),
    }


@router.delete("/teams/{team_id}/members/{member_id}", status_code=204)
def remove_team_member(
    team_id: int,
    member_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    actor = current_actor(request)
    if not can_manage_team_members(session, actor, team_id):
        raise HTTPException(status_code=403, detail="forbidden")
    row = session.get(TeamMember, member_id)
    if row is None or row.team_id != team_id:
        raise HTTPException(status_code=404, detail="team member not found")
    if row.is_team_admin and not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    username = row.username
    # Teams are membership-only. Removing a member never changes the user
    # directory row, its login timestamps, or an already issued session.
    session.delete(row)
    append_audit(
        session,
        actor=actor.username,
        action="team_member_removed",
        resource_type="team",
        resource_id=str(team_id),
        detail={"username": username},
    )


    session.commit()


def _role_usage_counts(session: Session, role_id: int) -> dict[str, int]:
    folder_count = session.scalar(
        select(func.count()).select_from(FolderAcl).where(FolderAcl.role_id == role_id)
    )
    task_count = session.scalar(
        select(func.count()).select_from(TaskAcl).where(TaskAcl.role_id == role_id)
    )
    service_account_count = session.scalar(
        select(func.count())
        .select_from(ServiceAccount)
        .where(ServiceAccount.role_id == role_id)
    )
    return {
        "tasks": int(task_count or 0),
        "folders": int(folder_count or 0),
        "service_accounts": int(service_account_count or 0),
    }


def _empty_usage_counts() -> dict[str, int]:
    return {"tasks": 0, "folders": 0, "service_accounts": 0}


def _role_payload(role: RbacRole, usage_counts: dict[str, int] | None = None) -> dict:
    is_system = bool(role.is_system)
    permissions = sorted(
        perm for perm in (role.permissions or []) if perm in ALL_PERMISSIONS
    )
    default_permissions = (
        sorted(SYSTEM_ROLES[role.name])
        if is_system and role.name in SYSTEM_ROLES
        else None
    )
    counts = usage_counts or _empty_usage_counts()
    return {
        "id": role.id,
        "name": role.name,
        "permissions": permissions,
        "is_system": is_system,
        "default_permissions": default_permissions,
        "is_customized": is_system_role_customized(role),
        "in_use": sum(counts.values()),
        "usage_counts": counts,
    }


@router.get("/roles")
def list_roles(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = current_actor(request)
    # Only role managers and people who can actually edit task access need the
    # catalog. An ordinary viewer must not enumerate internal role rows.
    if not can(actor.role, "manage_roles") and not can_manage_task_access(
        session, actor
    ):
        raise HTTPException(status_code=403, detail="forbidden")
    ensure_system_roles(session)
    usage: dict[int, dict[str, int]] = {}
    for model, key in (
        (FolderAcl, "folders"),
        (TaskAcl, "tasks"),
        (ServiceAccount, "service_accounts"),
    ):
        for role_id, count in session.execute(
            select(model.role_id, func.count(model.id)).group_by(model.role_id)
        ).all():
            counts = usage.setdefault(int(role_id), _empty_usage_counts())
            counts[key] += int(count)
    roles = session.scalars(
        select(RbacRole).order_by(RbacRole.is_system.desc(), RbacRole.name.asc())
    ).all()
    session.commit()
    return [_role_payload(role, usage.get(role.id)) for role in roles]


@router.post("/roles", status_code=201)
def create_role(
    body: RoleCreate, request: Request, session: Session = Depends(get_db)
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    permissions = _clean_permissions(body.permissions)
    row = RbacRole(name=body.name.strip(), permissions=permissions, is_system=False)
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="role name already exists") from None
    append_audit(
        session,
        actor=actor.username,
        action="role_created",
        resource_type="role",
        resource_id=str(row.id),
        detail={"name": row.name, "permissions": permissions},
    )
    session.commit()
    return _role_payload(row)


RoleIdPath = Annotated[int, Path(ge=1, le=2_147_483_647)]


@router.patch("/roles/{role_id}")
def update_role(
    role_id: RoleIdPath,
    body: RoleUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(RbacRole, role_id)
    if row is None:
        raise HTTPException(status_code=404, detail="role not found")
    if row.is_system:
        if body.name is not None and body.name.strip() != row.name:
            raise HTTPException(
                status_code=409, detail="system role name cannot be changed"
            )
    elif body.name is not None:
        row.name = body.name.strip()
    if body.permissions is not None:
        row.permissions = _clean_permissions(body.permissions)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="role name already exists") from None
    append_audit(
        session,
        actor=actor.username,
        action="role_updated",
        resource_type="role",
        resource_id=str(row.id),
        detail={
            "name": row.name,
            "permissions": sorted(row.permissions or []),
            "is_system": bool(row.is_system),
        },
    )
    usage_counts = _role_usage_counts(session, row.id)
    session.commit()
    return _role_payload(row, usage_counts)


@router.post("/roles/{role_id}/reset")
def reset_role(
    role_id: RoleIdPath, request: Request, session: Session = Depends(get_db)
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(RbacRole, role_id)
    if row is None:
        raise HTTPException(status_code=404, detail="role not found")
    if not row.is_system or row.name not in SYSTEM_ROLES:
        raise HTTPException(status_code=400, detail="only system roles can be reset")
    previous_permissions = sorted(
        perm for perm in (row.permissions or []) if perm in ALL_PERMISSIONS
    )
    defaults = sorted(SYSTEM_ROLES[row.name])
    row.permissions = defaults
    session.flush()
    append_audit(
        session,
        actor=actor.username,
        action=ROLE_RESET,
        resource_type="role",
        resource_id=str(row.id),
        detail={
            "name": row.name,
            "previous_permissions": previous_permissions,
            "permissions": defaults,
            "is_system": True,
        },
    )
    usage_counts = _role_usage_counts(session, row.id)
    session.commit()
    return _role_payload(row, usage_counts)


@router.get("/roles/{role_id}/usage")
def role_usage(
    role_id: RoleIdPath, request: Request, session: Session = Depends(get_db)
) -> dict:
    """Read-only list of every task, folder, and API client bound to a role."""
    require(request, "manage_roles")
    row = session.get(RbacRole, role_id)
    if row is None:
        raise HTTPException(status_code=404, detail="role not found")
    teams = {team.id: team.name for team in session.scalars(select(Team)).all()}

    def subject_label(subject_type: str, subject_id: str) -> str:
        if subject_type != "team":
            return subject_id
        try:
            team_id = int(subject_id)
        except (TypeError, ValueError):
            return subject_id
        return teams.get(team_id, subject_id)

    task_rows = session.execute(
        select(TaskAcl, Dag.name, TaskFolder.name)
        .join(Dag, Dag.id == TaskAcl.dag_id)
        .outerjoin(TaskFolder, TaskFolder.id == Dag.folder_id)
        .where(TaskAcl.role_id == role_id)
        .order_by(Dag.name.asc(), TaskAcl.id.asc())
    ).all()
    tasks = [
        {
            "dag_id": acl.dag_id,
            "dag_name": dag_name,
            "folder_name": folder_name,
            "subject_type": acl.subject_type,
            "subject_id": acl.subject_id,
            "subject_label": subject_label(acl.subject_type, acl.subject_id),
            "effect": acl.effect,
        }
        for acl, dag_name, folder_name in task_rows
    ]
    folder_rows = session.execute(
        select(FolderAcl, TaskFolder.name)
        .join(TaskFolder, TaskFolder.id == FolderAcl.folder_id)
        .where(FolderAcl.role_id == role_id)
        .order_by(TaskFolder.name.asc(), FolderAcl.id.asc())
    ).all()
    folders = [
        {
            "folder_id": acl.folder_id,
            "folder_name": folder_name,
            "subject_type": acl.subject_type,
            "subject_id": acl.subject_id,
            "subject_label": subject_label(acl.subject_type, acl.subject_id),
            "effect": acl.effect,
        }
        for acl, folder_name in folder_rows
    ]
    accounts = session.scalars(
        select(ServiceAccount)
        .where(ServiceAccount.role_id == role_id)
        .order_by(ServiceAccount.name.asc(), ServiceAccount.id.asc())
    ).all()
    service_accounts = [
        {
            "id": account.id,
            "name": account.name,
            "client_id": account.client_id,
            "enabled": bool(account.enabled),
        }
        for account in accounts
    ]
    return {
        "tasks": tasks,
        "folders": folders,
        "service_accounts": service_accounts,
    }


@router.delete("/roles/{role_id}", status_code=204)
def delete_role(
    role_id: RoleIdPath, request: Request, session: Session = Depends(get_db)
) -> None:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(RbacRole, role_id)
    if row is None:
        raise HTTPException(status_code=404, detail="role not found")
    if row.is_system:
        raise HTTPException(status_code=409, detail="system role is protected")
    bound_accounts = session.scalars(
        select(ServiceAccount)
        .where(ServiceAccount.role_id == role_id)
        .order_by(ServiceAccount.name.asc(), ServiceAccount.id.asc())
    ).all()
    if bound_accounts:
        names = ", ".join(account.name for account in bound_accounts)
        raise HTTPException(
            status_code=409,
            detail=(
                f"role is in use by {len(bound_accounts)} API client(s): {names}"
            ),
        )
    folder_in_use = session.scalar(
        select(func.count()).select_from(FolderAcl).where(FolderAcl.role_id == role_id)
    )
    task_in_use = session.scalar(
        select(func.count()).select_from(TaskAcl).where(TaskAcl.role_id == role_id)
    )
    if folder_in_use or task_in_use:
        raise HTTPException(status_code=409, detail="role is in use")
    name = row.name
    session.delete(row)
    append_audit(
        session,
        actor=actor.username,
        action="role_deleted",
        resource_type="role",
        resource_id=str(role_id),
        detail={"name": name},
    )


    session.commit()


@router.get("/admin/settings/examples")
def get_examples_setting(request: Request, session: Session = Depends(get_db)) -> dict:
    """Read the built-in examples switch. Global admin only."""
    actor = current_actor(request)
    if not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    return {"show_builtin_examples": show_builtin_examples(session)}


@router.patch("/admin/settings/examples")
def update_examples_setting(
    body: ExamplesSettingWrite,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    """Toggle the built-in examples. Applies on the next request, no restart."""
    actor = current_actor(request)
    if not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    previous = show_builtin_examples(session)
    row = set_setting(session, SHOW_BUILTIN_EXAMPLES, body.show_builtin_examples)
    append_audit(
        session,
        actor=actor.username,
        action="examples_visibility_changed",
        resource_type="system_setting",
        resource_id=SHOW_BUILTIN_EXAMPLES,
        detail={"from": previous, "to": body.show_builtin_examples},
    )
    session.commit()
    return {
        "show_builtin_examples": bool(row.value)
        if isinstance(row.value, bool)
        else DEFAULT_SHOW_BUILTIN_EXAMPLES
    }


@router.put("/admin/settings/brand-icon")
async def update_brand_icon(
    request: Request,
    file: UploadFile = File(...),
    session: Session = Depends(get_db),
) -> dict:
    """Upload a raster brand icon. Global admin only; applies immediately."""
    actor = current_actor(request)
    if not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    try:
        data = await file.read(MAX_BRAND_ICON_BYTES + 1)
    finally:
        await file.close()
    if len(data) > MAX_BRAND_ICON_BYTES:
        raise HTTPException(
            status_code=413,
            detail=brand_icon_limit_message(),
        )
    try:
        saved = save_brand_icon(session, data)
    except BrandIconError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    append_audit(
        session,
        actor=actor.username,
        action=BRAND_ICON_UPDATED,
        resource_type="system_setting",
        resource_id=BRAND_ICON_KEY,
        detail={
            "content_type": saved.content_type,
            "size_bytes": len(saved.data),
            "version": saved.version,
        },
    )
    session.commit()
    return {
        "has_custom_icon": True,
        "version": saved.version,
        "content_type": saved.content_type,
        "updated_at": saved.updated_at,
    }


@router.delete("/admin/settings/brand-icon")
def delete_brand_icon(
    request: Request, session: Session = Depends(get_db)
) -> dict:
    """Remove the custom icon so every surface uses the default TO mark."""
    actor = current_actor(request)
    if not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    previous = reset_brand_icon(session)
    append_audit(
        session,
        actor=actor.username,
        action=BRAND_ICON_RESET,
        resource_type="system_setting",
        resource_id=BRAND_ICON_KEY,
        detail={"previous_version": previous.version if previous is not None else None},
    )
    session.commit()
    return {"has_custom_icon": False, "version": None}


@router.patch("/admin/settings/appearance")
def update_appearance_settings(
    body: AppearanceSettingsWrite,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    """Update workspace name and tagline. Global admin only; audited."""
    actor = current_actor(request)
    if not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    if body.workspace_name is None and body.workspace_tagline is None:
        raise HTTPException(status_code=422, detail="no appearance updates supplied")
    previous = appearance_settings(session)
    try:
        updated = save_appearance_settings(
            session,
            workspace_name=body.workspace_name,
            workspace_tagline=body.workspace_tagline,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    append_audit(
        session,
        actor=actor.username,
        action=APPEARANCE_UPDATED,
        resource_type="system_setting",
        resource_id=APPEARANCE_SETTINGS,
        detail={"from": previous, "to": updated},
    )
    session.commit()
    return updated


@router.get("/admin/system-health")
def get_system_health_runtime(
    request: Request, session: Session = Depends(get_db)
) -> dict:
    """Read non-sensitive runtime driver status. Global admin only."""
    actor = current_actor(request)
    if not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    return worker_oracle_driver_health(session, api_mode=get_oracle_driver_mode())


@router.get("/admin/settings/scheduler")
def get_scheduler_maintenance(
    request: Request, session: Session = Depends(get_db)
) -> dict:
    """Read the scheduler maintenance switch. Global admin only."""
    actor = current_actor(request)
    if not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    return scheduler_maintenance(session)


@router.put("/admin/settings/scheduler")
def update_scheduler_maintenance(
    body: SchedulerMaintenanceWrite,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    """Pause or resume scheduled fires. Every replica reads this on its next tick."""
    actor = current_actor(request)
    if not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    current = scheduler_maintenance(session)
    moment = utcnow()
    if body.paused:
        reason = bounded_scheduler_reason(body.reason)
        if current["paused"]:
            # Repeating pause keeps the original actor and start time. A new
            # non-empty reason replaces the one shown in the banner; changing
            # block_manual_triggers requires passing it explicitly.
            next_reason = reason if reason else current["reason"]
            next_block = (
                bool(body.block_manual_triggers)
                if "block_manual_triggers" in body.model_fields_set
                else current["block_manual_triggers"]
            )
            block_changed = next_block != current["block_manual_triggers"]
            if next_reason != current["reason"] or block_changed:
                current = {
                    **current,
                    "reason": next_reason,
                    "block_manual_triggers": next_block,
                }
                set_setting(session, SCHEDULER_MAINTENANCE, current)
                if block_changed:
                    append_audit(
                        session,
                        actor=actor.username,
                        action=SCHEDULER_PAUSED,
                        resource_type="system_setting",
                        resource_id=SCHEDULER_MAINTENANCE,
                        detail={
                            "reason": next_reason,
                            "block_manual_triggers": next_block,
                        },
                    )
        else:
            block_manual = bool(body.block_manual_triggers)
            current = {
                "paused": True,
                "reason": reason,
                "paused_by": actor.username,
                "paused_at": iso_utc_timestamp(moment),
                "block_manual_triggers": block_manual,
            }
            set_setting(session, SCHEDULER_MAINTENANCE, current)
            append_audit(
                session,
                actor=actor.username,
                action=SCHEDULER_PAUSED,
                resource_type="system_setting",
                resource_id=SCHEDULER_MAINTENANCE,
                detail={
                    "reason": reason,
                    "block_manual_triggers": block_manual,
                },
            )
    elif current["paused"]:
        # Only a real transition advances cursors and writes the audit row.
        updated_dags = 0
        if body.skip_missed_on_resume:
            updated_dags = advance_schedule_cursors(session, moment)
        current = default_scheduler_maintenance()
        set_setting(session, SCHEDULER_MAINTENANCE, current)
        append_audit(
            session,
            actor=actor.username,
            action=SCHEDULER_RESUMED,
            resource_type="system_setting",
            resource_id=SCHEDULER_MAINTENANCE,
            detail={
                "skip_missed_on_resume": bool(body.skip_missed_on_resume),
                "updated_dag_count": updated_dags,
            },
        )
    session.commit()
    return current


@router.get("/admin/settings/api-docs")
def get_api_docs_setting(
    request: Request, session: Session = Depends(get_db)
) -> dict:
    """Public API reference selection. Global admin only."""
    actor = current_actor(request)
    if not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    return api_docs_setting_payload(request.app, session)


@router.put("/admin/settings/api-docs")
def update_api_docs_setting(
    body: ApiDocsSettingWrite,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    """Replace the public reference selection. Applies on the next request."""
    actor = current_actor(request)
    if not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    operations = [(item.method, item.path) for item in body.operations]
    parsed = normalise_operations(operations)
    if parsed is None:
        raise HTTPException(status_code=422, detail="invalid operations")
    unknown = unknown_operations(request.app, parsed)
    if unknown:
        detail = ", ".join(
            f"{method.upper()} {path}" for method, path in unknown
        )
        raise HTTPException(
            status_code=422,
            detail=f"unknown operation: {detail}",
        )
    previous = [
        {"method": method.upper(), "path": path}
        for method, path in public_api_docs_operations(session)
    ]
    set_public_api_docs_operations(session, parsed)
    append_audit(
        session,
        actor=actor.username,
        action="api_docs_visibility_changed",
        resource_type="system_setting",
        resource_id="public_api_docs_operations",
        detail={
            "from": previous,
            "to": [{"method": method.upper(), "path": path} for method, path in parsed],
        },
    )
    session.commit()
    return api_docs_setting_payload(request.app, session)


@router.post("/admin/settings/api-docs/reset")
def reset_api_docs_setting(
    request: Request, session: Session = Depends(get_db)
) -> dict:
    """Restore the eight documented Integration operations."""
    actor = current_actor(request)
    if not is_global_admin(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    previous = [
        {"method": method.upper(), "path": path}
        for method, path in public_api_docs_operations(session)
    ]
    reset_public_api_docs_operations(session)
    append_audit(
        session,
        actor=actor.username,
        action="api_docs_visibility_reset",
        resource_type="system_setting",
        resource_id="public_api_docs_operations",
        detail={"from": previous, "to": "default"},
    )
    session.commit()
    return api_docs_setting_payload(request.app, session)
