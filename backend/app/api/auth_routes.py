"""Login and logout. Business routes stay on the main router."""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import bearer_token, require_session
from app.database import get_db
from app.schemas import LoginCreate, PasswordChange, TokenExchange
from app.services.access import (
    ALL_PERMISSIONS,
    can_read_connections,
    can_read_variables,
    chunks,
    is_global_admin,
    task_permissions_many,
    team_admin_team_ids,
    visible_dag_ids,
)
from app.services.audit_log import append_audit
from app.services.auth import (
    LoginDenial,
    LoginDenied,
    SessionDenied,
    authenticate,
    authenticate_token,
    issue_session,
    public_auth_source,
    revoke_other_sessions,
    revoke_token,
)
from app.services.service_accounts import (
    ServiceAccountRejected,
    exchange_client_credentials,
    permission_tasks,
)
from app.services.login_limits import (
    clear_login_failures,
    client_ip,
    login_retry_after,
    record_login_failure,
)
from app.services.passwords import change_local_password
from app.services.rbac import Actor
from app.services.session_retention import maybe_purge_expired_sessions
from app.services.system_settings import scheduler_maintenance_banner

logger = logging.getLogger("task_orchestrator.api")

router = APIRouter()


@router.post(
    "/auth/token",
    summary="Exchange a client id and client secret for an access token",
)
def exchange_token(
    body: TokenExchange,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    """Exchange service account credentials for a bearer token that lasts one hour."""
    ip = client_ip(request)
    retry_after = login_retry_after(session, body.client_id, ip)
    if retry_after is not None:
        raise HTTPException(
            status_code=429,
            detail="too many failed token attempts",
            headers={"Retry-After": str(retry_after)},
        )
    try:
        payload = exchange_client_credentials(session, body.client_id, body.client_secret)
    except ServiceAccountRejected as exc:
        record_login_failure(session, body.client_id, ip)
        # Commit before the rejection leaves this process: a later attempt may
        # hit a different worker and must see the incremented counter.
        session.commit()
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from None
    clear_login_failures(session, body.client_id, ip)
    # Commit before the token leaves this process: the next request may arrive
    # on another database connection and must already see the token row.
    session.commit()
    return payload


@router.get(
    "/auth/permissions",
    summary="List published tasks granted to this service account",
)
def permissions(request: Request, session: Session = Depends(get_db)) -> dict:
    """Return the formally published tasks this service account is allowed to run."""
    actor = _authenticate(session, _bearer(request))
    request.state.actor = actor
    if actor.service_account_id is None:
        raise HTTPException(status_code=403, detail="forbidden")
    return {"tasks": permission_tasks(session, actor.service_account_id)}


@router.post("/auth/login")
def login(
    body: LoginCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    ip = client_ip(request)
    retry_after = login_retry_after(session, body.username, ip)
    if retry_after is not None:
        raise HTTPException(
            status_code=429,
            detail="too many failed login attempts",
            headers={"Retry-After": str(retry_after)},
        )
    try:
        actor = authenticate(session, body.username, body.password)
    except LoginDenied as exc:
        record_login_failure(session, body.username, ip)
        # Commit before the 401 leaves this process: a later attempt may hit a
        # different worker and must see the incremented counter.
        session.commit()
        status = 401 if exc.reason is LoginDenial.INVALID_CREDENTIALS else 403
        raise HTTPException(status_code=status, detail=exc.reason.value) from None
    clear_login_failures(session, body.username, ip)
    try:
        maybe_purge_expired_sessions()
    except Exception:
        logger.exception("session purge failed")
    issued = issue_session(session, actor)
    # Same rule as /auth/token: the row must be visible to any connection
    # before the caller can use the token. A failed commit raises and becomes
    # a 500; the dependency rolls the transaction back.
    session.commit()
    return {
        "token": issued.token,
        "username": actor.username,
        "role": actor.role,
        "auth_source": public_auth_source(actor.auth_source),
        "is_global_admin": is_global_admin(actor),
    }


@router.post("/auth/logout", status_code=204)
def logout(request: Request, session: Session = Depends(get_db)) -> None:
    token = _bearer(request)
    if token is None:
        raise HTTPException(status_code=401, detail="not authenticated")
    try:
        actor = authenticate_token(session, token)
    except SessionDenied:
        actor = None
    if not revoke_token(session, token):
        raise HTTPException(status_code=401, detail="not authenticated")
    if actor is not None:
        request.state.actor = actor


# Only these internal session sources hold a local password hash. Local admins
# are stored as ``local`` and local users as ``local_user``.
_LOCAL_PASSWORD_SOURCES = frozenset({"local", "local_user"})
_SERVICE_SOURCES = frozenset({"service", "service_account"})


@router.post("/auth/change-password")
def change_password(
    body: PasswordChange,
    request: Request,
    session: Session = Depends(get_db),
    actor: Actor = Depends(require_session),
) -> dict:
    """Change the signed-in local account's password and keep this session."""
    if actor.service_account_id is not None or actor.auth_source in _SERVICE_SOURCES:
        raise HTTPException(
            status_code=403,
            detail="Service accounts cannot change passwords here.",
        )
    if actor.auth_source not in _LOCAL_PASSWORD_SOURCES:
        raise HTTPException(
            status_code=403,
            detail=(
                "Password changes for LDAP accounts must be performed in your "
                "identity provider."
            ),
        )
    ip = client_ip(request)
    retry_after = login_retry_after(session, actor.username, ip)
    if retry_after is not None:
        raise HTTPException(
            status_code=429,
            detail="too many failed login attempts",
            headers={"Retry-After": str(retry_after)},
        )
    outcome = change_local_password(
        session,
        username=actor.username,
        current_password=body.current_password,
        new_password=body.new_password,
    )
    if outcome == "not_found":
        raise HTTPException(status_code=404, detail="local account not found")
    if outcome == "mismatch":
        record_login_failure(session, actor.username, ip)
        # Commit before the 400 leaves this process: another worker must see
        # the incremented counter, exactly like a failed login.
        session.commit()
        raise HTTPException(status_code=400, detail="Current password is incorrect.")
    if outcome == "unchanged":
        raise HTTPException(
            status_code=400,
            detail="New password must be different from the current password.",
        )
    token = bearer_token(request) or ""
    revoked = revoke_other_sessions(session, username=actor.username, token=token)
    clear_login_failures(session, actor.username, ip)
    append_audit(
        session,
        actor=actor.username,
        action="password_changed",
        resource_type="user",
        resource_id=actor.username,
        detail={"username": actor.username, "revoked_other_sessions": revoked},
    )
    session.commit()
    return {"status": "ok", "revoked_other_sessions": revoked}


@router.get("/auth/me")
def me(request: Request, session: Session = Depends(get_db)) -> dict:
    token = _bearer(request)
    actor = _authenticate(session, token)
    request.state.actor = actor
    admin = is_global_admin(actor)
    can_clear_any = admin
    if not admin:
        from app.models.dag import Dag

        visible = visible_dag_ids(session, actor)
        if visible:
            # A wide folder grant can exceed PostgreSQL's 65,535 bind
            # parameters, so load and evaluate one chunk at a time and stop as
            # soon as a clearable task proves the answer.
            for batch in chunks(sorted(visible)):
                dags = session.scalars(
                    select(Dag).where(Dag.id.in_(batch))
                ).all()
                permissions = task_permissions_many(session, actor, dags)
                if any(
                    "task.clear" in granted for granted in permissions.values()
                ):
                    can_clear_any = True
                    break
    return {
        "username": actor.username,
        "role": actor.role,
        "auth_source": public_auth_source(actor.auth_source),
        "is_global_admin": admin,
        "team_admin_of": team_admin_team_ids(session, actor),
        "global_permissions": sorted(ALL_PERMISSIONS) if admin else [],
        "can_clear_any": can_clear_any,
        "can_read_connections": can_read_connections(session, actor),
        "can_read_variables": can_read_variables(session, actor),
        "scheduler_paused": scheduler_maintenance_banner(session),
    }


def _authenticate(session: Session, token: str | None):
    try:
        return authenticate_token(session, token or "")
    except SessionDenied as exc:
        raise HTTPException(status_code=401, detail=exc.reason.value) from None


def _bearer(request: Request) -> str | None:
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    return token.strip()
