"""Local-admin bootstrap, LDAP login, and revocable sessions.

A login session has two independent limits: an absolute lifetime fixed when
the token is issued, and an idle timeout measured from the last accepted
request. Both are checked on every authenticated request. The ``last_used_at``
write is throttled so a burst of requests does not update the row each time.
"""

from __future__ import annotations

import enum
import hashlib
import secrets
from dataclasses import dataclass
from datetime import timedelta

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models.auth_session import AuthSession
from app.models.local_admin import LocalAdmin
from app.models.login_whitelist import LoginWhitelistEntry
from app.models.role_mapping import RoleMapping
from app.models.service_account import (
    ServiceAccount,
    ServiceAccountSecret,
    ServiceToken,
)
from app.services.ldap_auth import get_directory
from app.services.lifecycle import utcnow
from app.services.passwords import hash_password, verify_password
from app.services.rbac import Actor, choose_role

# At most one last_used_at write per session per minute.
_LAST_USED_WRITE_INTERVAL = timedelta(minutes=1)


@enum.unique
class LoginDenial(str, enum.Enum):
    INVALID_CREDENTIALS = "invalid credentials"
    NOT_WHITELISTED = "ldap user is not whitelisted"
    UNMAPPED_GROUP = "ldap group is not mapped"


@enum.unique
class SessionDenial(str, enum.Enum):
    """Why a bearer token was not accepted. Values are safe to return."""

    NOT_AUTHENTICATED = "not authenticated"
    REVOKED = "session revoked"
    EXPIRED = "session expired"
    IDLE_TIMEOUT = "session idle timeout"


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
            return
        session.add(
            LocalAdmin(
                username=settings.local_admin_username,
                password_hash=hash_password(password),
            )
        )
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def authenticate(session: Session, username: str, password: str) -> Actor:
    settings = get_settings()
    if username == settings.local_admin_username:
        row = session.scalar(select(LocalAdmin).where(LocalAdmin.username == username))
        if row is None or not verify_password(password, row.password_hash):
            raise LoginDenied(LoginDenial.INVALID_CREDENTIALS)
        return Actor(username=row.username, role="admin", auth_source="local")

    groups = get_directory().authenticate(username, password)
    if groups is None:
        raise LoginDenied(LoginDenial.INVALID_CREDENTIALS)
    if not _is_whitelisted(session, username):
        raise LoginDenied(LoginDenial.NOT_WHITELISTED)
    mapped = {
        item.ldap_group: item.role.value if hasattr(item.role, "value") else str(item.role)
        for item in session.scalars(select(RoleMapping)).all()
    }
    role = choose_role(groups, mapped)
    if role is None:
        raise LoginDenied(LoginDenial.UNMAPPED_GROUP)
    return Actor(username=username, role=role, auth_source="ldap")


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
    if now - row.last_used_at >= _LAST_USED_WRITE_INTERVAL:
        row.last_used_at = now
        session.flush()
    return Actor(
        username=row.username,
        role=row.role,
        auth_source=row.auth_source,
        service_account_id=None,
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


def _token_hash(token: str) -> str:
    secret = get_settings().secret_key or "dev-secret"
    return hashlib.sha256(f"{secret}:{token}".encode()).hexdigest()
