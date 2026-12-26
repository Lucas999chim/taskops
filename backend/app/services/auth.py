"""Local-admin bootstrap, LDAP login, and revocable sessions.

A login session has two independent limits: an absolute lifetime fixed when
the token is issued, and an idle timeout measured from the last accepted
request. Both are checked on every authenticated request. The ``last_used_at``
write is throttled so a burst of requests does not update the row each time.
"""

from __future__ import annotations

import enum
import hashlib
import logging
import secrets
from dataclasses import dataclass
from datetime import timedelta

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.config import Settings, get_settings
from app.models.auth_session import AuthSession
from app.models.access import LocalUser
from app.models.local_admin import LocalAdmin
from app.models.login_whitelist import LoginWhitelistEntry
from app.models.service_account import (
    ServiceAccount,
    ServiceAccountSecret,
    ServiceToken,
)
from app.services.access import (
    provisioned_username,
)
from app.services.ldap_auth import get_directory
from app.services.lifecycle import utcnow
from app.services.passwords import hash_password, verify_password
from app.services.user_directory import (
    ensure_identity,
    identity,
    is_active,
    is_user_global_admin,
    touch_login,
)
from app.services.rbac import Actor

logger = logging.getLogger("task_orchestrator.auth")

# At most one last_used_at write per session per minute.
_LAST_USED_WRITE_INTERVAL = timedelta(minutes=1)


@enum.unique
class LoginDenial(str, enum.Enum):
    INVALID_CREDENTIALS = "invalid credentials"
    NOT_WHITELISTED = "ldap user is not whitelisted"
    DISABLED = "account disabled"


@enum.unique
class SessionDenial(str, enum.Enum):
    """Why a bearer token was not accepted. Values are safe to return."""

    NOT_AUTHENTICATED = "not authenticated"
    REVOKED = "session revoked"
    EXPIRED = "session expired"
    IDLE_TIMEOUT = "session idle timeout"
    DISABLED = "account disabled"


class LoginDenied(Exception):
    def __init__(self, reason: LoginDenial) -> None:
        self.reason = reason
        super().__init__(reason.value)


class SessionDenied(Exception):
    """A bearer token is present but must not be accepted."""

    def __init__(self, reason: SessionDenial) -> None:
        self.reason = reason
        super().__init__(reason.value)


@dataclass(frozen=True)
class IssuedSession:
    token: str
    actor: Actor


def bootstrap_local_admin() -> None:
    """Create the single local admin once. Later calls do not add a second row."""
    from app.database import get_session_factory

    settings = get_settings()
    password = settings.local_admin_password
    session = get_session_factory()()
    try:
        existing = session.scalar(select(func.count()).select_from(LocalAdmin))
        if existing:
            return
        if not password:
            _report_missing_admin(settings, session)
            return
        session.add(
            LocalAdmin(
                username=settings.local_admin_username,
                password_hash=hash_password(password),
            )
        )
        ensure_identity(
            session,
            settings.local_admin_username,
            "local",
            is_global_admin=True,
        )
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def missing_admin_warning(settings: Settings, local_user_count: int) -> str | None:
    """Explain an unusable first boot, or return ``None`` when sign-in works.

    The message never contains a secret; it points at the two supported ways
    to create an account.
    """
    if settings.local_admin_password:
        return None
    if settings.ldap_url.strip():
        return None
    if local_user_count:
        return None
    return (
        "No local admin exists and LOCAL_ADMIN_PASSWORD is empty. Nobody can "
        "sign in: set LOCAL_ADMIN_PASSWORD before the first startup (see "
        ".env.example) or configure LDAP_URL, then restart the api."
    )


def _report_missing_admin(settings: Settings, session: Session) -> None:
    local_users = session.scalar(select(func.count()).select_from(LocalUser)) or 0
    message = missing_admin_warning(settings, local_users)
    if message is not None:
        logger.error(message)


def authenticate(session: Session, username: str, password: str) -> Actor:
    settings = get_settings()
    if username == settings.local_admin_username:
        row = session.scalar(select(LocalAdmin).where(LocalAdmin.username == username))
        if row is None or not verify_password(password, row.password_hash):
            raise LoginDenied(LoginDenial.INVALID_CREDENTIALS)
        _complete_login(session, row.username, "local", is_global_admin=True)
        return Actor(
            username=row.username,
            role="admin",
            auth_source="local",
            is_global_admin=True,
        )

    # A local password account works without LDAP, which keeps development and
    # test deployments usable. It is an ordinary identity unless flagged as a
    # global admin.
    local_user = session.scalar(
        select(LocalUser).where(LocalUser.username == username)
    )
    if local_user is not None:
        if not verify_password(password, local_user.password_hash):
            raise LoginDenied(LoginDenial.INVALID_CREDENTIALS)
        user_row = _complete_login(
            session,
            local_user.username,
            "local",
            is_global_admin=bool(local_user.is_global_admin),
        )
        admin = bool(user_row.is_global_admin)
        return Actor(
            username=local_user.username,
            role="admin" if admin else "user",
            auth_source="local_user",
            is_global_admin=admin,
            local_user_id=local_user.id,
        )

    groups = get_directory().authenticate(username, password)
    if groups is None:
        raise LoginDenied(LoginDenial.INVALID_CREDENTIALS)
    existing = identity(session, username)
    if existing is not None and not existing.is_active:
        raise LoginDenied(LoginDenial.DISABLED)
    # An LDAP identity may sign in when it is on the allowlist, pre-provisioned
    # in a team or ACL, or already an active LDAP identity in the directory.
    if (
        not _is_whitelisted(session, username)
        and not provisioned_username(session, username)
        and not (existing is not None and existing.auth_source == "ldap" and existing.is_active)
    ):
        raise LoginDenied(LoginDenial.NOT_WHITELISTED)
    user_row = _complete_login(session, username, "ldap")
    admin = bool(user_row.is_global_admin)
    return Actor(
        username=username,
        role="admin" if admin else "user",
        auth_source="ldap",
        is_global_admin=admin,
        ldap_groups=tuple(groups),
    )


def _complete_login(
    session: Session,
    username: str,
    auth_source: str,
    *,
    is_global_admin: bool | None = None,
):
    row = identity(session, username)
    if row is not None and not row.is_active:
        raise LoginDenied(LoginDenial.DISABLED)
    return touch_login(
        session, username, auth_source, is_global_admin=is_global_admin
    )


def _is_whitelisted(session: Session, username: str) -> bool:
    return (
        session.scalar(
            select(LoginWhitelistEntry.id).where(LoginWhitelistEntry.username == username)
        )
        is not None
    )


def issue_session(session: Session, actor: Actor) -> IssuedSession:
    token = secrets.token_urlsafe(32)
    now = utcnow()
    settings = get_settings()
    session.add(
        AuthSession(
            token_hash=_token_hash(token),
            username=actor.username,
            role=actor.role,
            auth_source=actor.auth_source,
            ldap_groups=list(actor.ldap_groups) if actor.ldap_groups else None,
            created_at=now,
            expires_at=now + timedelta(hours=settings.session_absolute_ttl_hours),
            last_used_at=now,
        )
    )
    session.flush()
    return IssuedSession(token=token, actor=actor)


def authenticate_token(session: Session, token: str) -> Actor:
    """Return the actor for ``token`` or raise ``SessionDenied`` with the reason."""
    if not token:
        raise SessionDenied(SessionDenial.NOT_AUTHENTICATED)
    row = session.scalar(
        select(AuthSession).where(AuthSession.token_hash == _token_hash(token))
    )
    if row is None:
        actor = _actor_for_service_token(session, token)
        if actor is None:
            raise SessionDenied(SessionDenial.NOT_AUTHENTICATED)
        return actor
    return _actor_for_session_row(session, row)


def _actor_for_session_row(session: Session, row: AuthSession) -> Actor:
    now = utcnow()
    if row.revoked_at is not None:
        raise SessionDenied(SessionDenial.REVOKED)
    # Rows created before session lifetimes existed have no expiry data.
    # Deny them instead of granting an unlimited session.
    if row.expires_at is None or row.last_used_at is None:
        raise SessionDenied(SessionDenial.EXPIRED)
    if now >= row.expires_at:
        raise SessionDenied(SessionDenial.EXPIRED)
    idle_timeout = timedelta(minutes=get_settings().session_idle_timeout_minutes)
    if now - row.last_used_at > idle_timeout:
        raise SessionDenied(SessionDenial.IDLE_TIMEOUT)
    if not is_active(session, row.username):
        raise SessionDenied(SessionDenial.DISABLED)
    if now - row.last_used_at >= _LAST_USED_WRITE_INTERVAL:
        row.last_used_at = now
        session.flush()
    if row.auth_source == "local":
        return Actor(
            username=row.username,
            role="admin",
            auth_source="local",
            service_account_id=None,
            is_global_admin=True,
        )
    if row.auth_source == "local_user":
        local_user = session.scalar(
            select(LocalUser).where(LocalUser.username == row.username)
        )
        if local_user is None:
            raise SessionDenied(SessionDenial.REVOKED)
        user_row = identity(session, row.username)
        admin = (
            bool(user_row.is_global_admin)
            if user_row is not None
            else bool(local_user.is_global_admin)
        )
        return Actor(
            username=row.username,
            role="admin" if admin else "user",
            auth_source="local_user",
            service_account_id=None,
            is_global_admin=admin,
            local_user_id=local_user.id,
        )
    if row.auth_source == "ldap":
        groups = tuple(row.ldap_groups or ())
        admin = is_user_global_admin(session, row.username)
        return Actor(
            username=row.username,
            role="admin" if admin else "user",
            auth_source="ldap",
            service_account_id=None,
            is_global_admin=admin,
            ldap_groups=groups,
        )
    return Actor(
        username=row.username,
        role=row.role,
        auth_source=row.auth_source,
        service_account_id=None,
        is_global_admin=row.role == "admin",
    )


def actor_for_token(session: Session, token: str) -> Actor | None:
    """Compatibility helper: return None for any rejected token."""
    try:
        return authenticate_token(session, token)
    except SessionDenied:
        return None


def _actor_for_service_token(session: Session, token: str) -> Actor | None:
    token_row = session.scalar(
        select(ServiceToken)
        .join(ServiceAccountSecret, ServiceAccountSecret.id == ServiceToken.secret_id)
        .where(
            ServiceToken.token_hash == _token_hash(token),
            ServiceToken.expires_at > utcnow(),
            ServiceAccountSecret.revoked_at.is_(None),
        )
    )
    if token_row is None:
        return None
    account = session.get(ServiceAccount, token_row.service_account_id)
    if account is None or not account.enabled:
        return None
    return Actor(
        username=f"service:{account.client_id}",
        role="service",
        auth_source="service",
        service_account_id=account.id,
    )


def revoke_token(session: Session, token: str) -> bool:
    row = session.scalar(
        select(AuthSession).where(AuthSession.token_hash == _token_hash(token))
    )
    if row is None or row.revoked_at is not None:
        return False
    row.revoked_at = utcnow()
    session.flush()
    return True


def revoke_other_sessions(session: Session, *, username: str, token: str) -> int:
    """Revoke every active session of ``username`` except the caller's token.

    Returns the number of rows revoked. The caller commits the transaction.
    """
    current_hash = _token_hash(token)
    rows = session.scalars(
        select(AuthSession).where(
            AuthSession.username == username,
            AuthSession.revoked_at.is_(None),
            AuthSession.token_hash != current_hash,
        )
    ).all()
    now = utcnow()
    for row in rows:
        row.revoked_at = now
    session.flush()
    return len(rows)


def public_auth_source(auth_source: str) -> str:
    """Collapse internal session sources to the public ``local`` / ``ldap`` labels.

    Local admins carry ``local`` and local users carry ``local_user`` inside
    session rows; clients only need to know that both are local accounts.
    """
    if auth_source in {"local", "local_user"}:
        return "local"
    return auth_source


def _token_hash(token: str) -> str:
    secret = get_settings().secret_key or "dev-secret"
    return hashlib.sha256(f"{secret}:{token}".encode()).hexdigest()
