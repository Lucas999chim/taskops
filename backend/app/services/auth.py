"""Local-admin bootstrap, LDAP login, and revocable sessions."""

from __future__ import annotations

import enum
import hashlib
import secrets
from dataclasses import dataclass

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models.auth_session import AuthSession
from app.models.local_admin import LocalAdmin
from app.models.login_whitelist import LoginWhitelistEntry
from app.models.role_mapping import RoleMapping
from app.services.ldap_auth import get_directory
from app.services.passwords import hash_password, verify_password
from app.services.rbac import Actor, choose_role


@enum.unique
class LoginDenial(str, enum.Enum):
    """Why a login was refused. The value is the public error detail.

    INVALID_CREDENTIALS is the only member raised before the password is
    verified. Every other member is raised after a successful bind, so the API
    answers 403 with the member's own detail. A new member therefore never
    reads as "invalid credentials".
    """

    INVALID_CREDENTIALS = "invalid credentials"
    NOT_WHITELISTED = "ldap user is not whitelisted"
    UNMAPPED_GROUP = "ldap group is not mapped"


class LoginDenied(Exception):
    def __init__(self, reason: LoginDenial) -> None:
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
    """Return the actor for a login, or raise LoginDenied.

    Order is the policy:
    1. LOCAL_ADMIN_USERNAME is checked against LocalAdmin only. It is never sent
       to LDAP and is not subject to the whitelist.
    2. LDAP bind. Failure (including empty LDAP_URL) is INVALID_CREDENTIALS.
    3. Whitelist. Checked only after a successful bind, so the denial does not
       reveal list membership to someone without the password.
    4. Role mapping. Unmapped groups stay denied.
    """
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
    session.add(
        AuthSession(
            token_hash=_token_hash(token),
            username=actor.username,
            role=actor.role,
            auth_source=actor.auth_source,
        )
    )
    session.flush()
    return IssuedSession(token=token, actor=actor)


def actor_for_token(session: Session, token: str) -> Actor | None:
    if not token:
        return None
    row = session.scalar(
        select(AuthSession).where(
            AuthSession.token_hash == _token_hash(token),
            AuthSession.revoked_at.is_(None),
        )
    )
    if row is None:
        return None
    return Actor(username=row.username, role=row.role, auth_source=row.auth_source)


def revoke_token(session: Session, token: str) -> bool:
    row = session.scalar(
        select(AuthSession).where(AuthSession.token_hash == _token_hash(token))
    )
    if row is None or row.revoked_at is not None:
        return False
    from app.services.lifecycle import utcnow

    row.revoked_at = utcnow()
    session.flush()
    return True


def _token_hash(token: str) -> str:
    secret = get_settings().secret_key or "dev-secret"
    return hashlib.sha256(f"{secret}:{token}".encode()).hexdigest()
