"""Save/publish and run-time checks for ``external_task_sensor`` targets.

A sensor may only name a task the editor can read, so a restricted user cannot
use the canvas, a debug run, a dry-run, a try-run, or a manual trigger to probe
another team's run ids or node names. Save/publish uses the full config check;
the four execution entrances use the access-only check; the control lane uses
the run's triggering identity for defence in depth.

The denial text names the target id but never its display name, so a refused
editor cannot enumerate hidden task names.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models.access import LocalUser
from app.models.auth_session import AuthSession
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run
from app.models.service_account import ServiceAccount, ServiceAccountGrant
from app.services.access import (
    ldap_global_admin,
    task_permissions,
    visible_dag_ids,
)
from app.services.graph import node_map
from app.services.rbac import Actor

if TYPE_CHECKING:
    from app.services.rbac import Actor as ActorType

_SENSOR = "external_task_sensor"
_DEFAULT_OFFSET = 0
_DEFAULT_MODE = "aligned_schedule"


def external_task_access_error(
    session: Session,
    actor: "ActorType",
    definition: object,
) -> str | None:
    """Only the target read check, for execution admission."""
    if not isinstance(definition, dict):
        return None
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return None
    visible: set[int] | None = None
    for node in nodes:
        if not isinstance(node, dict) or node.get("operator") != _SENSOR:
            continue
        config = node.get("config")
        if not isinstance(config, dict):
            config = {}
        node_id = node.get("id") if isinstance(node.get("id"), str) else "node"
        raw_dag = config.get("external_dag_id")
        if raw_dag is None or (isinstance(raw_dag, str) and raw_dag.strip() == ""):
            continue
        target_id = _task_id(raw_dag)
        if target_id is None:
            return f"{node_id}: external_dag_id must be a task id"
        target = session.get(Dag, target_id)
        if target is None:
            return f"{node_id}: target task {target_id} not found"
        if visible is None:
            visible = visible_dag_ids(session, actor)
        if target_id not in visible:
            return f"{node_id}: task.view on target task {target_id} is required"
    return None


def external_task_error(
    session: Session,
    actor: "ActorType",
    dag_id: int,
    definition: object,
    *,
    require_complete: bool,
) -> str | None:
    """One readable reason the definition cannot be saved, or ``None``."""
    problem = external_task_access_error(session, actor, definition)
    if problem is not None:
        return problem
    if not isinstance(definition, dict):
        return None
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return None
    for node in nodes:
        if not isinstance(node, dict) or node.get("operator") != _SENSOR:
            continue
        config = node.get("config")
        if not isinstance(config, dict):
            config = {}
        node_id = node.get("id") if isinstance(node.get("id"), str) else "node"
        raw_dag = config.get("external_dag_id")
        if raw_dag is None or (isinstance(raw_dag, str) and raw_dag.strip() == ""):
            if require_complete:
                return f"{node_id}: external_dag_id is required"
            continue
        target_id = _task_id(raw_dag)
        if target_id is None:
            return f"{node_id}: external_dag_id must be a task id"
        node_ref = config.get("external_node_id")
        node_ref = node_ref.strip() if isinstance(node_ref, str) else ""
        mode = config.get("match_mode", _DEFAULT_MODE)
        offset = config.get("offset_seconds", _DEFAULT_OFFSET)
        if (
            target_id == dag_id
            and node_ref == ""
            and mode == _DEFAULT_MODE
            and isinstance(offset, (int, float))
            and not isinstance(offset, bool)
            and offset <= 0
        ):
            return (
                f"{node_id}: a task cannot wait for its own run without "
                "an offset or an external node"
            )
        if node_ref and "{{" not in node_ref:
            if target_id == dag_id:
                # The node may be new in the very definition being saved.
                known_nodes = node_map(definition)
            else:
                version = session.scalars(
                    select(DagVersion)
                    .where(
                        DagVersion.dag_id == target_id,
                        DagVersion.published.is_(True),
                        DagVersion.archived.is_(False),
                    )
                    .order_by(DagVersion.version.desc())
                    .limit(1)
                ).first()
                known_nodes = node_map(version.definition) if version is not None else {}
            if known_nodes and node_ref not in known_nodes:
                return (
                    f"{node_id}: node {node_ref} is not in target task "
                    f"{target_id}"
                )
        raw_run = config.get("external_run_id")
        if mode == "exact_run_id" and raw_run is not None:
            run_id = _run_id(raw_run)
            if isinstance(raw_run, str) and "{{" in raw_run:
                continue
            if run_id is None:
                return f"{node_id}: external_run_id must be a run id"
            run = session.get(Run, run_id)
            if run is None or run.dag_id != target_id or run.debug or run.dry_run:
                return f"{node_id}: target run {run_id} not found in target task"
    return None


def trigger_task_access_error(
    session: Session,
    actor: "ActorType",
    definition: object,
    *,
    dag_id: int | None = None,
) -> str | None:
    """Access-only check for ``trigger_task`` targets at execution admission.

    Mirrors ``external_task_access_error``: a missing or invalid target id is
    refused, and an existing target the editor cannot view or trigger is
    refused without disclosing its name. A task may never trigger itself.
    """
    if not isinstance(definition, dict):
        return None
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return None
    for node in nodes:
        if not isinstance(node, dict) or node.get("operator") != "trigger_task":
            continue
        config = node.get("config")
        if not isinstance(config, dict):
            config = {}
        node_id = node.get("id") if isinstance(node.get("id"), str) else "node"
        raw = config.get("target_dag_id")
        if raw is None or (isinstance(raw, str) and raw.strip() == ""):
            continue
        target_id = _task_id(raw)
        if target_id is None:
            return f"{node_id}: target_dag_id must be a task id"
        if dag_id is not None and target_id == dag_id:
            return f"{node_id}: a task cannot trigger itself"
        target = session.get(Dag, target_id)
        if target is None:
            return f"{node_id}: target task {target_id} not found"
        permissions = task_permissions(session, actor, target)
        if "task.trigger" not in permissions and "task.view" not in permissions:
            return (
                f"{node_id}: task.trigger or task.view on target task "
                f"{target_id} is required"
            )
    return None


def trigger_task_error(
    session: Session,
    actor: "ActorType",
    dag_id: int,
    definition: object,
    *,
    require_complete: bool,
) -> str | None:
    """Full draft/publish/import validation for ``trigger_task`` nodes."""
    from app.services.operators.trigger_task import (
        TriggerTaskRejected,
        parse_spec,
    )

    problem = trigger_task_access_error(session, actor, definition, dag_id=dag_id)
    if problem is not None:
        return problem
    if not isinstance(definition, dict):
        return None
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return None
    for node in nodes:
        if not isinstance(node, dict) or node.get("operator") != "trigger_task":
            continue
        config = node.get("config")
        if not isinstance(config, dict):
            config = {}
        node_id = node.get("id") if isinstance(node.get("id"), str) else "node"
        raw = config.get("target_dag_id")
        if raw is None or (isinstance(raw, str) and raw.strip() == ""):
            if require_complete:
                return f"{node_id}: target_dag_id is required"
            continue
        target_id = _task_id(raw)
        if target_id is None:
            return f"{node_id}: target_dag_id must be a task id"
        if dag_id and target_id == dag_id:
            return f"{node_id}: a task cannot trigger itself"
        try:
            parse_spec(config, allow_templates=True)
        except TriggerTaskRejected as exc:
            return f"{node_id}: {exc.reason}"
    return None


def run_target_access(
    session: Session,
    *,
    triggered_by: str | None,
    scheduled: bool,
    target_dag_id: int,
) -> bool:
    """Whether a run's triggering identity may still read the target task.

    Scheduled runs and runs without a triggering username keep the authorization
    that publish-time validation recorded. A manual run is re-checked against
    the live ACL; an identity that cannot be resolved is denied rather than
    allowed to leak the target's run id or status.
    """
    return _run_actor_access(
        session,
        triggered_by=triggered_by,
        scheduled=scheduled,
        target_dag_id=target_dag_id,
        permission="task.view",
    )


def root_run(session: Session, run: Run) -> Run | None:
    """Follow ``parent_run_id`` to the original run, or ``None`` if broken.

    A ``trigger_task`` child carries the synthetic
    ``task:<dag>:run:<id>`` marker in ``triggered_by``, which is not a user
    identity. Access checks, connection team scope, and variable scope resolve
    the lineage to this root run and use its actor. A missing or cyclic chain
    returns ``None`` so callers deny instead of falling back to an open rule.
    """
    current: Run | None = run
    seen: set[int] = set()
    while current is not None and current.parent_run_id is not None:
        if current.id in seen:
            return None
        seen.add(current.id)
        current = session.get(Run, current.parent_run_id)
    return current


def run_actor_identity(session: Session, run: Run) -> tuple[str | None, bool]:
    """The root run's ``(triggered_by, scheduled)`` for execution checks."""
    root = root_run(session, run)
    if root is None:
        return "task:unresolved", False
    return root.triggered_by, bool(root.scheduled)


def run_trigger_access(session: Session, parent_run: Run, target_dag_id: int) -> bool:
    """Whether the root run's actor may still trigger ``target_dag_id``.

    A triggered child run's ``triggered_by`` is the synthetic
    ``task:<dag>:run:<id>`` marker, which is not a user identity. Authorization
    therefore follows the ``parent_run_id`` chain back to the original root
    run and checks that root's actor. Scheduled roots keep the authorization
    recorded at publish time; manual roots need live ``task.trigger``.
    """
    root = root_run(session, parent_run)
    if root is None:
        return False
    return _run_actor_access(
        session,
        triggered_by=root.triggered_by,
        scheduled=bool(root.scheduled),
        target_dag_id=target_dag_id,
        permission="task.trigger",
    )


def _run_actor_access(
    session: Session,
    *,
    triggered_by: str | None,
    scheduled: bool,
    target_dag_id: int,
    permission: str,
) -> bool:
    if scheduled or not triggered_by:
        return True
    username = triggered_by.strip()
    if not username:
        return True
    settings = get_settings()
    if settings.local_admin_username and username == settings.local_admin_username:
        return True
    if username.startswith("service:"):
        client_id = username[len("service:") :]
        account = session.scalar(
            select(ServiceAccount).where(ServiceAccount.client_id == client_id)
        )
        if account is None or not account.enabled:
            return False
        grant = session.scalar(
            select(ServiceAccountGrant.id).where(
                ServiceAccountGrant.service_account_id == account.id,
                ServiceAccountGrant.dag_id == target_dag_id,
            )
        )
        return grant is not None
    local_user = session.scalar(
        select(LocalUser).where(LocalUser.username == username)
    )
    if local_user is not None:
        if local_user.is_global_admin:
            return True
        actor = Actor(
            username=username,
            role="user",
            auth_source="local_user",
            local_user_id=local_user.id,
        )
    else:
        # LDAP identities keep their immutable group list on the auth session.
        # Use the newest row to recompute the current admin mapping; without a
        # row the ACL lookup below still decides, and an unknown identity is
        # denied when it grants nothing.
        latest = session.scalars(
            select(AuthSession)
            .where(AuthSession.username == username)
            .order_by(AuthSession.id.desc())
            .limit(1)
        ).first()
        if (
            latest is not None
            and latest.auth_source == "ldap"
            and ldap_global_admin(session, tuple(latest.ldap_groups or ()))
        ):
            return True
        actor = Actor(username=username, role="user", auth_source="ldap")
    target = session.get(Dag, target_dag_id)
    if target is None:
        return False
    return permission in task_permissions(session, actor, target)


def _task_id(raw: object) -> int | None:
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, int):
        return raw if raw > 0 else None
    if isinstance(raw, float) and raw.is_integer() and raw > 0:
        return int(raw)
    if isinstance(raw, str) and raw.strip().isdigit():
        value = int(raw.strip())
        return value if value > 0 else None
    return None


def _run_id(raw: object) -> int | None:
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, int):
        return raw if raw > 0 else None
    if isinstance(raw, float) and raw.is_integer() and raw > 0:
        return int(raw)
    if isinstance(raw, str) and raw.strip().isdigit():
        value = int(raw.strip())
        return value if value > 0 else None
    return None
