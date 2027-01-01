"""Explorer folders and the ACLs attached to folders and tasks."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import (
    Int4Id,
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
)
from app.models.dag import Dag
from app.schemas import (
    AclWrite,
    FolderCreate,
    FolderUpdate,
)
from app.services.access import (
    ensure_system_roles,
    folder_permissions_many,
    is_global_admin,
    is_service_account,
    require_task_perm,
    task_permissions_many,
)
from app.services.audit_log import append_audit
from app.services.system_settings import show_builtin_examples

router = APIRouter()


INT4_MAX = 2_147_483_647


def _acl_payload(session: Session, model, key_column, key_value: int) -> list[dict]:
    cache = {role.id: role for role in session.scalars(select(RbacRole)).all()}
    teams = {team.id: team.name for team in session.scalars(select(Team)).all()}
    rows = session.scalars(
        select(model).where(key_column == key_value).order_by(model.id.asc())
    ).all()
    entries: list[dict] = []
    for row in rows:
        role = cache.get(row.role_id)
        subject_label = row.subject_id
        if row.subject_type == "team":
            try:
                subject_label = teams.get(int(row.subject_id), row.subject_id)
            except (TypeError, ValueError):
                subject_label = row.subject_id
        entries.append(
            {
                "id": row.id,
                "subject_type": row.subject_type,
                "subject_id": row.subject_id,
                "subject_label": subject_label,
                "role_id": row.role_id,
                "role_name": role.name if role is not None else "",
            }
        )
    return entries


def _replace_acls(session: Session, model, key_column, key_value: int, body: AclWrite) -> None:
    from sqlalchemy import delete

    ensure_system_roles(session)
    roles = {role.id: role for role in session.scalars(select(RbacRole)).all()}
    normalized: list[tuple[str, str, int]] = []
    team_ids: set[int] = set()
    seen: set[tuple[str, str]] = set()
    for entry in body.entries:
        subject = entry.subject_id.strip()
        if entry.subject_type == "team":
            if (
                not subject
                or not subject.isascii()
                or not subject.isdigit()
                or not (1 <= int(subject) <= INT4_MAX)
            ):
                raise HTTPException(status_code=422, detail="invalid team id")
            team_ids.add(int(subject))
        elif not subject:
            raise HTTPException(status_code=422, detail="username is required")
        if entry.role_id not in roles:
            raise HTTPException(status_code=422, detail="unknown role")
        key = (entry.subject_type, subject)
        if key in seen:
            raise HTTPException(status_code=422, detail="duplicate subject entry")
        seen.add(key)
        normalized.append((entry.subject_type, subject, entry.role_id))
    if team_ids:
        known_teams = set(
            session.scalars(select(Team.id).where(Team.id.in_(team_ids))).all()
        )
        if any(team_id not in known_teams for team_id in team_ids):
            raise HTTPException(status_code=422, detail="unknown team")
    session.execute(delete(model).where(key_column == key_value))
    for subject_type, subject, role_id in normalized:
        session.add(
            model(
                **{key_column.key: key_value},
                subject_type=subject_type,
                subject_id=subject,
                role_id=role_id,
            )
        )
    session.flush()


@router.get("/folders")
def list_folders(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = current_actor(request)
    if is_service_account(actor):
        raise HTTPException(status_code=403, detail="forbidden")
    ensure_system_roles(session)
    examples_visible = show_builtin_examples(session)
    folder_query = select(TaskFolder).order_by(TaskFolder.name.asc())
    if not examples_visible:
        folder_query = folder_query.where(TaskFolder.is_example.is_(False))
    folders = session.scalars(folder_query).all()
    if is_global_admin(actor):
        count_query = select(Dag.folder_id, func.count(Dag.id)).group_by(Dag.folder_id)
        if not examples_visible:
            count_query = count_query.where(Dag.is_example.is_(False))
        counts = dict(session.execute(count_query).all())
        session.commit()
        return [
            {
                "id": folder.id,
                "name": folder.name,
                "task_count": int(counts.get(folder.id, 0)),
                "can_create_task": True,
                "created_at": folder.created_at.isoformat() if folder.created_at else None,
            }
            for folder in folders
        ]

    # Rule: a non-admin sees a folder only when it holds an effective folder
    # ACL there, or when at least one task inside is visible. task_count counts
    # only tasks this actor may view, so hidden task names/counts never leak.
    dag_query = select(Dag).where(Dag.folder_id.is_not(None)).order_by(Dag.id.asc())
    if not examples_visible:
        dag_query = dag_query.where(Dag.is_example.is_(False))
    dags = session.scalars(dag_query).all()
    by_folder: dict[int, list[Dag]] = {}
    for dag in dags:
        if dag.folder_id is not None:
            by_folder.setdefault(dag.folder_id, []).append(dag)
    dag_permissions = task_permissions_many(session, actor, dags)
    folder_permissions_by_id = folder_permissions_many(
        session, actor, [folder.id for folder in folders]
    )

    visible: list[dict] = []
    for folder in folders:
        permissions = folder_permissions_by_id.get(folder.id, frozenset())
        visible_count = sum(
            1
            for dag in by_folder.get(folder.id, [])
            if "task.view" in dag_permissions.get(dag.id, frozenset())
            and (dag.is_enabled or "task.edit" in dag_permissions.get(dag.id, frozenset()))
        )
        if not permissions and visible_count == 0:
            continue
        visible.append(
            {
                "id": folder.id,
                "name": folder.name,
                "task_count": visible_count,
                "can_create_task": "task.edit" in permissions,
                "created_at": folder.created_at.isoformat() if folder.created_at else None,
            }
        )
    session.commit()
    return visible


@router.post("/folders", status_code=201)
def create_folder(
    body: FolderCreate, request: Request, session: Session = Depends(get_db)
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = TaskFolder(name=body.name.strip())
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="folder name already exists") from None
    append_audit(
        session,
        actor=actor.username,
        action="folder_created",
        resource_type="folder",
        resource_id=str(row.id),
        detail={"name": row.name},
    )
    session.commit()
    return {"id": row.id, "name": row.name, "task_count": 0}


@router.patch("/folders/{folder_id}")
def update_folder(
    folder_id: Int4Id,
    body: FolderUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(TaskFolder, folder_id)
    if row is None:
        raise HTTPException(status_code=404, detail="folder not found")
    row.name = body.name.strip()
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="folder name already exists") from None
    append_audit(
        session,
        actor=actor.username,
        action="folder_updated",
        resource_type="folder",
        resource_id=str(row.id),
        detail={"name": row.name},
    )
    session.commit()
    return {"id": row.id, "name": row.name}


@router.delete("/folders/{folder_id}", status_code=204)
def delete_folder(
    folder_id: Int4Id, request: Request, session: Session = Depends(get_db)
) -> None:
    actor = current_actor(request)
    require(request, "manage_roles")
    row = session.get(TaskFolder, folder_id)
    if row is None:
        raise HTTPException(status_code=404, detail="folder not found")
    used = session.scalar(
        select(func.count()).select_from(Dag).where(Dag.folder_id == folder_id)
    )
    if used:
        raise HTTPException(
            status_code=409,
            detail="folder is not empty",
        )
    session.delete(row)
    append_audit(
        session,
        actor=actor.username,
        action="folder_deleted",
        resource_type="folder",
        resource_id=str(folder_id),
        detail={"name": row.name},
    )


    session.commit()


@router.get("/folders/{folder_id}/acls")
def get_folder_acls(
    folder_id: Int4Id, request: Request, session: Session = Depends(get_db)
) -> dict:
    require(request, "manage_roles")
    if session.get(TaskFolder, folder_id) is None:
        raise HTTPException(status_code=404, detail="folder not found")
    session.commit()
    return {"folder_id": folder_id, "entries": _acl_payload(session, FolderAcl, FolderAcl.folder_id, folder_id)}


@router.put("/folders/{folder_id}/acls")
def put_folder_acls(
    folder_id: Int4Id,
    body: AclWrite,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require(request, "manage_roles")
    if session.get(TaskFolder, folder_id) is None:
        raise HTTPException(status_code=404, detail="folder not found")
    _replace_acls(session, FolderAcl, FolderAcl.folder_id, folder_id, body)
    append_audit(
        session,
        actor=actor.username,
        action="folder_acl_updated",
        resource_type="folder",
        resource_id=str(folder_id),
        detail={"entries": len(body.entries)},
    )
    session.commit()
    return {"folder_id": folder_id, "entries": _acl_payload(session, FolderAcl, FolderAcl.folder_id, folder_id)}


@router.get("/dags/{dag_id}/acls")
def get_task_acls(
    dag_id: Int4Id, request: Request, session: Session = Depends(get_db)
) -> dict:
    actor = current_actor(request)
    require_task_perm(session, actor, dag_id, "task.manage_access")
    session.commit()
    return {"dag_id": dag_id, "entries": _acl_payload(session, TaskAcl, TaskAcl.dag_id, dag_id)}


@router.put("/dags/{dag_id}/acls")
def put_task_acls(
    dag_id: Int4Id,
    body: AclWrite,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = current_actor(request)
    require_task_perm(session, actor, dag_id, "task.manage_access")
    _replace_acls(session, TaskAcl, TaskAcl.dag_id, dag_id, body)
    append_audit(
        session,
        actor=actor.username,
        action="task_acl_updated",
        resource_type="dag",
        resource_id=str(dag_id),
        detail={"entries": len(body.entries)},
    )
    session.commit()
    return {"dag_id": dag_id, "entries": _acl_payload(session, TaskAcl, TaskAcl.dag_id, dag_id)}
