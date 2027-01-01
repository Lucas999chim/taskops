"""Centralised task authorization.

Every protected route funnels through this module:

* ``visible_dag_ids`` is the one source of truth for task visibility, used by
  task lists, run lists, node runs, and logs;
* ``require_task_perm`` loads the task and checks one atomic permission, which
  closes IDOR holes where a stale list filter let a detail endpoint through;
* the five anti-bug rules from the product spec are encoded here: global admin
  precedence, task ACL over folder ACL, deny over allow, real-time PostgreSQL
  lookups, and explicit delete protection helpers.

Nothing is cached in a token or a session row.
"""

from __future__ import annotations

import logging
from collections.abc import Iterable
from typing import Literal

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.models.access import (
    FolderAcl,
    RbacRole,
    TaskAcl,
    TeamMember,
)
from app.models.dag import Dag
from app.services.rbac import Actor
from app.services.system_settings import (
    get_setting,
    set_setting,
    show_builtin_examples,
)

Permission = Literal[
    "task.view",
    "task.view_dag",
    "task.view_node_runs",
    "task.download_artifacts",
    "task.view_xcom",
    "task.view_logs",
    "task.trigger",
    "task.select_version",
    "task.cancel",
    "task.clear",
    "task.mark_success",
    "task.edit",
    "task.publish",
    "task.delete",
    "task.manage_access",
]

ATOMIC_PERMISSIONS: tuple[Permission, ...] = (
    # View & Outputs (6)
    "task.view",
    "task.view_dag",
    "task.view_node_runs",
    "task.download_artifacts",
    "task.view_xcom",
    "task.view_logs",
    # Execution & Operations (5)
    "task.trigger",
    "task.select_version",
    "task.cancel",
    "task.clear",
    "task.mark_success",
    # Authoring & Admin (4)
    "task.edit",
    "task.publish",
    "task.delete",
    "task.manage_access",
)
ALL_PERMISSIONS: frozenset[str] = frozenset(ATOMIC_PERMISSIONS)

ViewerPermissions: frozenset[str] = frozenset(
    {
        "task.view",
        "task.download_artifacts",
    }
)
RunnerPermissions: frozenset[str] = frozenset(
    {
        "task.view",
        "task.download_artifacts",
        "task.trigger",
    }
)
OperatorPermissions: frozenset[str] = frozenset(
    {
        "task.view",
        "task.view_dag",
        "task.view_node_runs",
        "task.download_artifacts",
        "task.view_xcom",
        "task.view_logs",
        "task.trigger",
        "task.cancel",
        "task.clear",
        "task.mark_success",
    }
)
EditorPermissions: frozenset[str] = frozenset(
    {
        "task.view",
        "task.view_dag",
        "task.view_node_runs",
        "task.download_artifacts",
        "task.view_xcom",
        "task.view_logs",
        "task.trigger",
        "task.select_version",
        "task.cancel",
        "task.clear",
        "task.mark_success",
        "task.edit",
        "task.publish",
    }
)
# Default permission sets for the four protected human system roles. Global
# Admins may customize permissions on these roles in Admin -> Roles; Reset
# restores the defaults defined here. API clients are bound to any role row via
# ``service_accounts.role_id`` and inherit its live permissions.
SYSTEM_ROLES: dict[str, frozenset[str]] = {
    "Viewer": ViewerPermissions,
    "Runner": RunnerPermissions,
    "Operator": OperatorPermissions,
    "Editor": EditorPermissions,
}
SYSTEM_ROLE_ORDER = (
    "Viewer",
    "Runner",
    "Operator",
    "Editor",
)
LEGACY_SYSTEM_ROLE_ORDER = ("Viewer", "Runner", "Operator", "Editor")

# Zero-migration one-time upgrade marker stored in ``system_settings``.
RBAC_ATOMIC_PERMISSIONS_VERSION_KEY = "rbac_atomic_permissions_version"
RBAC_ATOMIC_PERMISSIONS_VERSION = 4
_RBAC_ATOMIC_PERMISSIONS_V2 = 2
_RBAC_ATOMIC_PERMISSIONS_V3 = 3

_CUSTOM_ROLE_BACKFILL_RULES: dict[str, tuple[str, ...]] = {
    "task.view": ("task.download_artifacts",),
    "task.clear": ("task.mark_success",),
    "task.edit": ("task.view_logs", "task.view_xcom", "task.select_version"),
    "task.publish": ("task.select_version",),
}

# Custom roles that already operate on nodes or read run logs keep seeing the
# run DAG after the 14th atomic permission is introduced. Viewing the graph is
# implied by clear, mark-success, edit, and log permissions.
_VIEW_DAG_BACKFILL_SOURCES: frozenset[str] = frozenset(
    {"task.clear", "task.mark_success", "task.edit", "task.view_logs"}
)
_VIEW_DAG_SYSTEM_ROLE_UPGRADES = ("Operator", "Editor")

# Custom roles that already work with run graphs, clear nodes, mark success,
# edit tasks, or read logs keep seeing Node Runs after the 15th atomic
# permission is introduced.
_VIEW_NODE_RUNS_BACKFILL_SOURCES: frozenset[str] = frozenset(
    {
        "task.view_dag",
        "task.clear",
        "task.mark_success",
        "task.edit",
        "task.view_logs",
    }
)
_VIEW_NODE_RUNS_SYSTEM_ROLE_UPGRADES = ("Operator", "Editor")

SubjectType = Literal["user", "team"]
Effect = Literal["allow", "deny"]

logger = logging.getLogger("task_orchestrator.access")


class AccessDenied(Exception):
    """A route-level authorization failure with a safe response body."""

    def __init__(self, status_code: int, detail: str) -> None:
        self.status_code = status_code
        self.detail = detail
        super().__init__(detail)


class AccessInputError(Exception):
    """A malformed ACL/role payload."""

    def __init__(self, detail: str) -> None:
        self.detail = detail
        super().__init__(detail)


VIEW_CHUNK_SIZE = 10_000


def chunks(values: Iterable[int], size: int = VIEW_CHUNK_SIZE) -> Iterable[list[int]]:
    """Split ids so a query never exceeds PostgreSQL's bind-parameter limit."""
    batch: list[int] = []
    for value in values:
        batch.append(value)
        if len(batch) >= size:
            yield batch
            batch = []
    if batch:
        yield batch


def role_name(actor: Actor) -> str:
    return "admin" if is_global_admin(actor) else "user"


def is_global_admin(actor: Actor) -> bool:
    return bool(getattr(actor, "is_global_admin", False)) or actor.role == "admin"


def is_service_account(actor: Actor) -> bool:
    return actor.service_account_id is not None


def _current_setting_version(session: Session, key: str) -> int:
    raw = get_setting(session, key, 0)
    if isinstance(raw, bool):
        return 0
    if isinstance(raw, int):
        return raw
    if isinstance(raw, str) and raw.strip().isdigit():
        return int(raw.strip())
    return 0


def _current_rbac_atomic_version(session: Session) -> int:
    return _current_setting_version(session, RBAC_ATOMIC_PERMISSIONS_VERSION_KEY)


def _with_view_dag_backfill(permissions: Iterable[str]) -> set[str]:
    expanded = {perm for perm in permissions if perm in ALL_PERMISSIONS}
    if expanded & _VIEW_DAG_BACKFILL_SOURCES:
        expanded.add("task.view_dag")
    return expanded


def _with_view_node_runs_backfill(permissions: Iterable[str]) -> set[str]:
    expanded = {perm for perm in permissions if perm in ALL_PERMISSIONS}
    if expanded & _VIEW_NODE_RUNS_BACKFILL_SOURCES:
        expanded.add("task.view_node_runs")
    return expanded


def _backfill_custom_role_permissions(permissions: Iterable[str]) -> list[str]:
    expanded = {perm for perm in permissions if perm in ALL_PERMISSIONS}
    for source_perm, additions in _CUSTOM_ROLE_BACKFILL_RULES.items():
        if source_perm in expanded:
            expanded.update(additions)
    return sorted(_with_view_node_runs_backfill(_with_view_dag_backfill(expanded)))


def is_system_role_customized(role: RbacRole) -> bool:
    """True when a built-in system role differs from its default permission set."""
    if not role.is_system or role.name not in SYSTEM_ROLES:
        return False
    return role_permission_set(role) != SYSTEM_ROLES[role.name]


def ensure_system_roles(session: Session) -> None:
    """Seed missing human system roles and run the one-time permission upgrades.

    A legacy pre-v2 database receives the full atomic system-role defaults and
    the v2 custom-role backfill. A v2 database moves to v3 by adding
    ``task.view_dag`` to Operator and Editor and backfilling custom roles that
    already clear, mark success, edit, or read logs. A v3 database moves to v4
    by adding ``task.view_node_runs`` to Operator and Editor and backfilling
    custom roles that already hold ``task.view_dag``, ``task.clear``,
    ``task.mark_success``, ``task.edit``, or ``task.view_logs``. No step
    overwrites any other saved role customization. After the marker reaches
    the current version, restarts and ``GET /roles`` calls never touch
    permissions again.
    API clients are not tied to a dedicated system role: they follow the live
    permissions of the role row referenced by ``ServiceAccount.role_id``.
    """
    existing = {
        row.name: row
        for row in session.scalars(
            select(RbacRole).where(RbacRole.name.in_(SYSTEM_ROLE_ORDER))
        ).all()
    }
    changed = False
    for name in SYSTEM_ROLE_ORDER:
        wanted = sorted(SYSTEM_ROLES[name])
        row = existing.get(name)
        if row is None:
            row = RbacRole(name=name, permissions=wanted, is_system=True)
            session.add(row)
            existing[name] = row
            changed = True
        elif not row.is_system:
            row.is_system = True
            changed = True

    version = _current_rbac_atomic_version(session)
    custom_roles = session.scalars(
        select(RbacRole).where(RbacRole.name.notin_(SYSTEM_ROLE_ORDER))
    ).all()
    if version < _RBAC_ATOMIC_PERMISSIONS_V2:
        # One-time idempotent upgrade from the 8-permission model to the atomic
        # permission model without any Alembic migration. Only the four legacy
        # human system roles are backfilled here.
        for name in LEGACY_SYSTEM_ROLE_ORDER:
            wanted = sorted(SYSTEM_ROLES[name])
            row = existing[name]
            if sorted(perm for perm in (row.permissions or []) if perm in ALL_PERMISSIONS) != wanted:
                row.permissions = wanted
                changed = True
            if not row.is_system:
                row.is_system = True
                changed = True

        for custom in custom_roles:
            upgraded = _backfill_custom_role_permissions(custom.permissions or [])
            current = sorted(
                perm for perm in (custom.permissions or []) if perm in ALL_PERMISSIONS
            )
            if upgraded != current:
                custom.permissions = upgraded
                changed = True
        version = _RBAC_ATOMIC_PERMISSIONS_V2

    if version < _RBAC_ATOMIC_PERMISSIONS_V3:
        # v2 -> v3: introduce ``task.view_dag`` without clobbering any system
        # role customization already saved after the v2 upgrade. Operator and
        # Editor gain the new permission; Viewer and Runner keep their current
        # sets (and therefore stay without it by default). Existing custom
        # roles that already clear, mark success, edit, or read logs are
        # backfilled so operational roles are not locked out of the DAG.
        for name in _VIEW_DAG_SYSTEM_ROLE_UPGRADES:
            row = existing[name]
            current = {perm for perm in (row.permissions or []) if perm in ALL_PERMISSIONS}
            if "task.view_dag" not in current:
                row.permissions = sorted(current | {"task.view_dag"})
                changed = True
        for custom in custom_roles:
            current = {perm for perm in (custom.permissions or []) if perm in ALL_PERMISSIONS}
            upgraded = sorted(_with_view_dag_backfill(current))
            if upgraded != sorted(current):
                custom.permissions = upgraded
                changed = True
        version = _RBAC_ATOMIC_PERMISSIONS_V3

    if version < RBAC_ATOMIC_PERMISSIONS_VERSION:
        # v3 -> v4: introduce ``task.view_node_runs`` as its own Node Runs
        # capability. Operator and Editor gain it; Viewer and Runner keep
        # their current sets (and therefore stay without it by default).
        # Custom roles that already view DAGs, clear nodes, mark success,
        # edit tasks, or read logs are backfilled without touching their
        # other choices.
        for name in _VIEW_NODE_RUNS_SYSTEM_ROLE_UPGRADES:
            row = existing[name]
            current = {perm for perm in (row.permissions or []) if perm in ALL_PERMISSIONS}
            if "task.view_node_runs" not in current:
                row.permissions = sorted(current | {"task.view_node_runs"})
                changed = True
        for custom in custom_roles:
            current = {perm for perm in (custom.permissions or []) if perm in ALL_PERMISSIONS}
            upgraded = sorted(_with_view_node_runs_backfill(current))
            if upgraded != sorted(current):
                custom.permissions = upgraded
                changed = True
        version = RBAC_ATOMIC_PERMISSIONS_VERSION

    if _current_rbac_atomic_version(session) < version:
        set_setting(session, RBAC_ATOMIC_PERMISSIONS_VERSION_KEY, version)
        changed = True

    if changed:
        session.flush()


def bootstrap_rbac() -> None:
    """Create the four protected system roles once per database."""
    from app.database import get_session_factory

    session = get_session_factory()()
    try:
        ensure_system_roles(session)
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def roles_by_id(session: Session) -> dict[int, RbacRole]:
    return {row.id: row for row in session.scalars(select(RbacRole)).all()}


def role_permission_set(role: RbacRole) -> frozenset[str]:
    return frozenset(
        perm for perm in (role.permissions or []) if perm in ALL_PERMISSIONS
    )


def system_role(session: Session, name: str) -> RbacRole:
    ensure_system_roles(session)
    row = session.scalar(select(RbacRole).where(RbacRole.name == name))
    if row is None:  # pragma: no cover - ensure_system_roles guarantees it
        raise AccessInputError(f"system role {name} is missing")
    return row


def service_account_permissions(
    session: Session, account_id: int | None
) -> frozenset[str]:
    """Live permission set of the role row bound to one API client.

    Resolved from ``service_accounts.role_id`` on every call, so editing the
    role in Admin -> Roles takes effect on the very next request without
    re-issuing tokens.
    """
    if account_id is None:
        return frozenset()
    from app.models.service_account import ServiceAccount

    account = session.get(ServiceAccount, account_id)
    if account is None:
        return frozenset()
    role = session.get(RbacRole, account.role_id)
    if role is None:
        return frozenset()
    return role_permission_set(role)


def subject_team_ids(session: Session, username: str) -> list[int]:
    return [
        int(team_id)
        for team_id in session.scalars(
            select(TeamMember.team_id).where(TeamMember.username == username)
        ).all()
    ]


def _subject_conditions(model, username: str, team_ids: Iterable[int]):
    team_values = [str(team_id) for team_id in team_ids]
    clauses = [
        (model.subject_type == "user") & (model.subject_id == username),
    ]
    if team_values:
        clauses.append(
            (model.subject_type == "team") & (model.subject_id.in_(team_values))
        )
    return clauses


def _permissions_from_entries(
    session: Session, entries: list, role_cache: dict[int, RbacRole]
) -> frozenset[str]:
    granted: set[str] = set()
    denied: set[str] = set()
    for entry in entries:
        role = role_cache.get(entry.role_id)
        if role is None:
            continue
        permissions = role_permission_set(role)
        if str(entry.effect).lower() == "deny":
            denied.update(permissions)
        else:
            granted.update(permissions)
    # Rule 1: inside one layer, allow is a union and deny wins.
    return frozenset(granted - denied)


def task_permissions_many(
    session: Session, actor: Actor, dags: Iterable[Dag]
) -> dict[int, frozenset[str]]:
    """Effective atomic permissions for many tasks in a fixed number of queries.

    It applies exactly the same rules as :func:`task_permissions`, so a task
    ACL still replaces folder inheritance and deny still wins inside one layer.
    The only difference is that team memberships, roles and ACL rows are loaded
    once instead of once per task, which keeps task lists and the dashboard
    free of N+1 permission lookups.
    """
    tasks = list(dags)
    if not tasks:
        return {}
    if is_global_admin(actor):
        return {dag.id: ALL_PERMISSIONS for dag in tasks}
    if is_service_account(actor):
        # Service accounts receive their bound role's live permissions only on
        # published tasks explicitly granted to them.
        from app.services.service_accounts import granted_published_task

        if actor.service_account_id is None:
            return {dag.id: frozenset() for dag in tasks}
        permissions = service_account_permissions(session, actor.service_account_id)
        if not permissions:
            return {dag.id: frozenset() for dag in tasks}
        return {
            dag.id: (
                permissions
                if granted_published_task(session, actor.service_account_id, dag.id)
                else frozenset()
            )
            for dag in tasks
        }
    if not actor.username:
        return {dag.id: frozenset() for dag in tasks}

    team_ids = subject_team_ids(session, actor.username)
    cache = roles_by_id(session)
    dag_ids = [dag.id for dag in tasks]
    folder_ids = sorted({dag.folder_id for dag in tasks if dag.folder_id is not None})
    # PostgreSQL rejects a query with more than 65,535 bind parameters. A wide
    # folder grant can hand this function every visible task at once, so both
    # IN lists are queried in bounded chunks.
    task_rows = []
    for batch in chunks(dag_ids):
        task_rows.extend(
            session.scalars(
                select(TaskAcl).where(
                    TaskAcl.dag_id.in_(batch),
                    or_(*_subject_conditions(TaskAcl, actor.username, team_ids)),
                )
            ).all()
        )
    folder_rows = []
    for batch in chunks(folder_ids):
        folder_rows.extend(
            session.scalars(
                select(FolderAcl).where(
                    FolderAcl.folder_id.in_(batch),
                    or_(*_subject_conditions(FolderAcl, actor.username, team_ids)),
                )
            ).all()
        )
    task_entries: dict[int, list] = {}
    for entry in task_rows:
        task_entries.setdefault(entry.dag_id, []).append(entry)
    folder_entries: dict[int, list] = {}
    for entry in folder_rows:
        folder_entries.setdefault(entry.folder_id, []).append(entry)

    resolved: dict[int, frozenset[str]] = {}
    for dag in tasks:
        entries = task_entries.get(dag.id)
        if entries:
            resolved[dag.id] = _permissions_from_entries(session, entries, cache)
        elif dag.folder_id is not None and folder_entries.get(dag.folder_id):
            resolved[dag.id] = _permissions_from_entries(
                session, folder_entries[dag.folder_id], cache
            )
        else:
            resolved[dag.id] = frozenset()
    return resolved


def task_permissions(
    session: Session, actor: Actor, dag: Dag
) -> frozenset[str]:
    """Effective atomic permissions for one task, computed live."""
    return task_permissions_many(session, actor, [dag]).get(dag.id, frozenset())


def folder_permissions(
    session: Session, actor: Actor, folder_id: int
) -> frozenset[str]:
    """Effective permissions from a folder ACL only.

    A folder has no parent layer, so a matching folder ACL decides on its own;
    a deny still wins over an allow inside that layer.
    """
    return folder_permissions_many(session, actor, [folder_id]).get(
        folder_id, frozenset()
    )


def folder_permissions_many(
    session: Session, actor: Actor, folder_ids: Iterable[int]
) -> dict[int, frozenset[str]]:
    """Effective folder permissions for many folders in a fixed query count.

    Same rule as :func:`folder_permissions`: the folder ACL is the only layer.
    Team memberships, roles, and ACL rows are loaded once instead of once per
    folder, which keeps ``GET /folders`` free of N+1 lookups.
    """
    ids = list(dict.fromkeys(int(folder_id) for folder_id in folder_ids))
    if not ids:
        return {}
    if is_global_admin(actor):
        return {folder_id: ALL_PERMISSIONS for folder_id in ids}
    if is_service_account(actor) or not actor.username:
        return {folder_id: frozenset() for folder_id in ids}
    team_ids = subject_team_ids(session, actor.username)
    cache = roles_by_id(session)
    rows = list(
        session.scalars(
            select(FolderAcl).where(
                FolderAcl.folder_id.in_(ids),
                or_(*_subject_conditions(FolderAcl, actor.username, team_ids)),
            )
        ).all()
    )
    grouped: dict[int, list] = {}
    for entry in rows:
        grouped.setdefault(entry.folder_id, []).append(entry)
    return {
        folder_id: (
            _permissions_from_entries(session, grouped[folder_id], cache)
            if grouped.get(folder_id)
            else frozenset()
        )
        for folder_id in ids
    }


def can_create_task(
    session: Session, actor: Actor, folder_id: int | None
) -> bool:
    """Only a global admin or a task.edit holder on the target folder."""
    if is_global_admin(actor):
        return True
    if is_service_account(actor) or folder_id is None:
        return False
    return "task.edit" in folder_permissions(session, actor, folder_id)


def visible_dag_ids(session: Session, actor: Actor) -> set[int]:
    """Every task id this actor may at least view.

    When the admin switch is off, built-in example tasks are hidden from every
    actor, including a global admin, but only here in the list filter: a
    direct run URL keeps working and existing run history stays readable.
    """
    examples_visible = show_builtin_examples(session)
    if is_global_admin(actor):
        query = select(Dag.id)
        if not examples_visible:
            query = query.where(Dag.is_example.is_(False))
        return set(session.scalars(query).all())
    if is_service_account(actor):
        from app.models.service_account import ServiceAccountGrant

        if actor.service_account_id is None:
            return set()
        permissions = service_account_permissions(session, actor.service_account_id)
        if "task.view" not in permissions:
            return set()
        query = (
            select(ServiceAccountGrant.dag_id)
            .join(Dag, Dag.id == ServiceAccountGrant.dag_id)
            .where(
                ServiceAccountGrant.service_account_id == actor.service_account_id,
                Dag.is_enabled.is_(True),
            )
        )
        if not examples_visible:
            query = query.where(Dag.is_example.is_(False))
        return set(session.scalars(query).all())
    if not actor.username:
        return set()

    team_ids = subject_team_ids(session, actor.username)
    task_ids = set(
        session.scalars(
            select(TaskAcl.dag_id).where(
                or_(*_subject_conditions(TaskAcl, actor.username, team_ids))
            )
        ).all()
    )
    folder_ids = set(
        session.scalars(
            select(FolderAcl.folder_id).where(
                or_(*_subject_conditions(FolderAcl, actor.username, team_ids))
            )
        ).all()
    )
    candidate_query = select(Dag).where(
        or_(Dag.id.in_(task_ids), Dag.folder_id.in_(folder_ids))
        if folder_ids
        else Dag.id.in_(task_ids)
    )
    if not examples_visible:
        candidate_query = candidate_query.where(Dag.is_example.is_(False))
    candidates = session.scalars(candidate_query).all()
    permissions = task_permissions_many(session, actor, candidates)
    return {
        dag.id
        for dag in candidates
        if "task.view" in permissions.get(dag.id, frozenset())
    }


def visible_dag_ids_with_permission(
    session: Session, actor: Actor, permission: Permission
) -> set[int]:
    """Task ids on which this actor effectively holds ``permission``.

    It powers read surfaces gated by one extra capability rather than plain
    visibility, such as Node Runs requiring ``task.view_node_runs``. The result is
    resolved live from PostgreSQL on every call and respects hidden built-in
    examples, disabled tasks, task/folder ACL precedence, and deny winning
    inside one layer.
    """
    examples_visible = show_builtin_examples(session)
    if is_global_admin(actor):
        query = select(Dag.id)
        if not examples_visible:
            query = query.where(Dag.is_example.is_(False))
        return set(session.scalars(query).all())
    if is_service_account(actor):
        if actor.service_account_id is None:
            return set()
        granted = service_account_permissions(session, actor.service_account_id)
        if permission not in granted:
            return set()
        from app.models.service_account import ServiceAccountGrant

        query = (
            select(ServiceAccountGrant.dag_id)
            .join(Dag, Dag.id == ServiceAccountGrant.dag_id)
            .where(
                ServiceAccountGrant.service_account_id == actor.service_account_id,
                Dag.is_enabled.is_(True),
            )
        )
        if not examples_visible:
            query = query.where(Dag.is_example.is_(False))
        return set(session.scalars(query).all())
    visible = visible_dag_ids(session, actor)
    allowed: set[int] = set()
    for batch in chunks(sorted(visible)):
        dags = session.scalars(select(Dag).where(Dag.id.in_(batch))).all()
        permissions = task_permissions_many(session, actor, dags)
        allowed.update(
            dag.id
            for dag in dags
            if permission in permissions.get(dag.id, frozenset())
        )
    return allowed


def visible_task_ids(session: Session, actor: Actor) -> set[int]:
    """Task ids shown in task lists and the dashboard.

    A disabled task is hidden from actors without ``task.edit`` (Runners,
    Viewers, Service Accounts). Editors and admins keep seeing it so they can
    inspect, prepare, and re-enable it. ``visible_dag_ids`` stays the broader
    "may view" set so historical runs of a disabled task remain readable.
    """
    visible = visible_dag_ids(session, actor)
    if not visible or is_global_admin(actor):
        return visible
    disabled = set(
        session.scalars(
            select(Dag.id).where(Dag.id.in_(visible), Dag.is_enabled.is_(False))
        ).all()
    )
    if not disabled:
        return visible
    dags = session.scalars(select(Dag).where(Dag.id.in_(disabled))).all()
    permissions = task_permissions_many(session, actor, dags)
    return {
        dag_id
        for dag_id in visible
        if dag_id not in disabled or "task.edit" in permissions.get(dag_id, frozenset())
    }


def has_any_visible_task_permission(
    session: Session, actor: Actor, permission: Permission
) -> bool:
    """True when at least one task visible to the actor grants ``permission``.

    Visibility and effective permissions are resolved live on every call, and
    the task id list is evaluated in bounded chunks so a wide grant cannot
    exceed PostgreSQL's bind-parameter limit.
    """
    visible = visible_dag_ids(session, actor)
    for batch in chunks(sorted(visible)):
        dags = session.scalars(select(Dag).where(Dag.id.in_(batch))).all()
        permissions = task_permissions_many(session, actor, dags)
        if any(permission in granted for granted in permissions.values()):
            return True
    return False


def has_any_folder_task_edit(session: Session, actor: Actor) -> bool:
    """True when any folder ACL grants this actor an effective ``task.edit``.

    Folder ACLs are checked independently of task ACLs so an editor of an
    empty folder (or one whose only task is denied through a task ACL) still
    counts as an editor.
    """
    if is_service_account(actor) or not actor.username:
        return False
    team_ids = subject_team_ids(session, actor.username)
    folder_ids = set(
        session.scalars(
            select(FolderAcl.folder_id).where(
                or_(*_subject_conditions(FolderAcl, actor.username, team_ids))
            )
        ).all()
    )
    if not folder_ids:
        return False
    for batch in chunks(sorted(folder_ids)):
        permissions = folder_permissions_many(session, actor, batch)
        if any("task.edit" in granted for granted in permissions.values()):
            return True
    return False


def visible_connection_team_ids(session: Session, actor: Actor) -> set[int] | None:
    """Team ids whose scoped connections this actor may list and reference.

    ``None`` means unrestricted: global admins and legacy developers keep
    seeing every connection. Every other identity, including service accounts
    and identities without a username, only sees Global connections plus the
    connections scoped to a team they belong to. Team membership is resolved
    live on every call; a team admin is a team member here as well.
    """
    if is_global_admin(actor) or actor.role == "developer":
        return None
    if is_service_account(actor) or not actor.username:
        return set()
    return set(subject_team_ids(session, actor.username))


def can_read_connections(session: Session, actor: Actor) -> bool:
    """Read-only connection references for administrators and task editors.

    Global admins and legacy developers manage connections and receive the
    full payloads. Service accounts and identities without a username never
    read connection metadata. Any actor holding an effective ``task.edit`` on
    at least one folder or one visible task may read the minimal id/name list
    so the design canvas can populate connection pickers.
    """
    if is_global_admin(actor) or actor.role == "developer":
        return True
    if is_service_account(actor) or not actor.username:
        return False
    if has_any_folder_task_edit(session, actor):
        return True
    return has_any_visible_task_permission(session, actor, "task.edit")


def can_manage_all_variables(actor: Actor) -> bool:
    """Global admins and legacy developers may manage every Variable."""
    return is_global_admin(actor) or actor.role == "developer"


def can_read_variables(session: Session, actor: Actor) -> bool:
    """Read-only Variables metadata for Global/Team admins and task editors.

    Service accounts and identities without a username never read Variables.
    A team admin may read without any task permission; any actor holding an
    effective ``task.edit`` (the same rule as connection pickers) may read the
    list too. Everyone else gets 403.
    """
    if can_manage_all_variables(actor):
        return True
    if is_service_account(actor) or not actor.username:
        return False
    if team_admin_team_ids(session, actor):
        return True
    return can_read_connections(session, actor)


def can_manage_task_access(session: Session, actor: Actor) -> bool:
    """True when any visible task grants this actor ``task.manage_access``.

    The access dialog needs the role catalog. It is shown for that permission,
    so a user who holds it must still be able to list roles even though they
    are not a global role manager.
    """
    if is_global_admin(actor):
        return True
    return has_any_visible_task_permission(session, actor, "task.manage_access")


def can_select_run_version(
    session: Session, actor: Actor | None, dag_id: int
) -> bool:
    """True when the actor may run a published version other than active.

    Runners, operators, viewers, custom roles without ``task.select_version``,
    and service accounts without that permission are locked to the active
    version. Global admins, legacy developers, and holders of an effective
    ``task.select_version`` on this task may pick any published non-archived
    version. ``actor is None`` is the scheduler/system path, which always uses
    active.
    """
    if actor is None:
        return False
    if is_global_admin(actor) or actor.role == "developer":
        return True
    dag = session.get(Dag, dag_id)
    if dag is None:
        return False
    return "task.select_version" in task_permissions(session, actor, dag)


def can_view_run_dag(actor: Actor | None, permissions: Iterable[str]) -> bool:
    """True when the caller may see run DAG topology and node identifiers.

    Global Admins always qualify. Human roles need the effective
    ``task.view_dag`` permission on the task. Service accounts keep the machine
    boundary and never receive node topology, even when their bound role lists
    the permission.
    """
    if actor is None:
        return True
    if is_global_admin(actor):
        return True
    if actor.service_account_id is not None:
        return False
    return "task.view_dag" in permissions


def can_view_task_definition(actor: Actor | None, permissions: Iterable[str]) -> bool:
    """True when the caller may read a task's DAG definition snapshot.

    Besides ``task.view_dag``, ``task.edit`` keeps the Design editing surface
    working for roles that customize editing without the DAG view permission.
    Service accounts never receive definitions through human endpoints.
    """
    if actor is None:
        return True
    if is_global_admin(actor):
        return True
    if actor.service_account_id is not None:
        return False
    perms = permissions if isinstance(permissions, (set, frozenset)) else set(permissions)
    return "task.view_dag" in perms or "task.edit" in perms


def can_view_technical_logs(
    session: Session, actor: Actor | None, dag_id: int
) -> bool:
    """True only for global admins or holders of effective ``task.view_logs``.

    Callers without ``task.view_logs``, including API clients whose bound role
    does not include it, cannot view or download technical logs or internal
    error details.
    """
    if actor is None:
        return False
    if is_global_admin(actor):
        return True
    if not actor.username:
        return False
    dag = session.get(Dag, dag_id)
    if dag is None:
        return False
    return "task.view_logs" in task_permissions(session, actor, dag)


def can_view_technical_logs_many(
    session: Session, actor: Actor | None, dag_ids: Iterable[int]
) -> dict[int, bool]:
    """Batch version of :func:`can_view_technical_logs` without N+1 queries."""
    ids = list(dict.fromkeys(int(dag_id) for dag_id in dag_ids))
    if not ids:
        return {}
    if actor is None:
        return {dag_id: False for dag_id in ids}
    if is_global_admin(actor):
        return {dag_id: True for dag_id in ids}
    if not actor.username:
        return {dag_id: False for dag_id in ids}
    dags = []
    for batch in chunks(ids):
        dags.extend(session.scalars(select(Dag).where(Dag.id.in_(batch))).all())
    permissions = task_permissions_many(session, actor, dags)
    return {
        dag_id: "task.view_logs" in permissions.get(dag_id, frozenset())
        for dag_id in ids
    }


def require_task_perm(
    session: Session, actor: Actor, dag_id: int, permission: Permission
) -> tuple[Dag, frozenset[str]]:
    """Load one task and require an atomic permission or raise AccessDenied."""
    dag = session.get(Dag, dag_id)
    if dag is None:
        raise AccessDenied(404, "dag not found")
    permissions = task_permissions(session, actor, dag)
    if permission not in permissions:
        raise AccessDenied(403, "forbidden")
    return dag, permissions


def require_visible_task_perm(
    session: Session, actor: Actor, dag_id: int, permission: Permission = "task.view"
) -> tuple[Dag, frozenset[str]]:
    """Like :func:`require_task_perm`, but hides disabled tasks from non-editors.

    A disabled task answers exactly like a missing task (404 ``dag not found``)
    to any actor without ``task.edit`` so its existence is not leaked.
    """
    dag, permissions = require_task_perm(session, actor, dag_id, permission)
    if not dag.is_enabled and "task.edit" not in permissions:
        raise AccessDenied(404, "dag not found")
    return dag, permissions


def readable_dag(session: Session, actor: Actor, dag_id: int) -> tuple[Dag, frozenset[str]]:
    return require_task_perm(session, actor, dag_id, "task.view")


def can_manage_team_members(session: Session, actor: Actor, team_id: int) -> bool:
    """Global admin, or a team admin of exactly this team."""
    if is_global_admin(actor):
        return True
    if not actor.username:
        return False
    return (
        session.scalar(
            select(TeamMember.id).where(
                TeamMember.team_id == team_id,
                TeamMember.username == actor.username,
                TeamMember.is_team_admin.is_(True),
            )
        )
        is not None
    )


def team_admin_team_ids(session: Session, actor: Actor) -> list[int]:
    if not actor.username or is_service_account(actor):
        return []
    return [
        int(team_id)
        for team_id in session.scalars(
            select(TeamMember.team_id).where(
                TeamMember.username == actor.username,
                TeamMember.is_team_admin.is_(True),
            )
        ).all()
    ]


def provisioned_username(session: Session, username: str) -> bool:
    """True when an LDAP username was pre-added before its first login."""
    if session.scalar(
        select(TeamMember.id).where(TeamMember.username == username).limit(1)
    ) is not None:
        return True
    if session.scalar(
        select(TaskAcl.id).where(
            TaskAcl.subject_type == "user", TaskAcl.subject_id == username
        ).limit(1)
    ) is not None:
        return True
    return (
        session.scalar(
            select(FolderAcl.id).where(
                FolderAcl.subject_type == "user",
                FolderAcl.subject_id == username,
            ).limit(1)
        )
        is not None
    )
