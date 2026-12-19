"""Password hashes and local credential updates. LDAP passwords are not stored."""

from __future__ import annotations

import hashlib
import hmac
import secrets
from typing import Literal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.access import LocalUser
from app.models.local_admin import LocalAdmin

# Same policy as local user creation in ``app.schemas``.
PASSWORD_MIN_LENGTH = 6
PASSWORD_MAX_LENGTH = 256

PasswordChangeOutcome = Literal["ok", "not_found", "mismatch", "unchanged"]

_N = 2**14
_R = 8
_P = 1


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=_N, r=_R, p=_P, dklen=32)
    return f"scrypt${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        scheme, salt_hex, digest_hex = stored.split("$", 2)
        if scheme != "scrypt":
            return False
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(digest_hex)
        digest = hashlib.scrypt(password.encode(), salt=salt, n=_N, r=_R, p=_P, dklen=32)
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(digest, expected)


def local_password_record(
    session: Session, username: str
) -> LocalAdmin | LocalUser | None:
    """Find the credential row for ``username`` across both local tables."""
    admin = session.scalar(select(LocalAdmin).where(LocalAdmin.username == username))
    if admin is not None:
        return admin
    return session.scalar(select(LocalUser).where(LocalUser.username == username))


def change_local_password(
    session: Session,
    *,
    username: str,
    current_password: str,
    new_password: str,
) -> PasswordChangeOutcome:
    """Verify the current password and persist the new hash.

    The caller owns the transaction and commits after recording the session
    revocations and audit row. A wrong current password returns ``mismatch``
    so the caller can feed the shared login rate limiter.
    """
    record = local_password_record(session, username)
    if record is None:
        return "not_found"
    if not verify_password(current_password, record.password_hash):
        return "mismatch"
    if new_password == current_password:
        return "unchanged"
    record.password_hash = hash_password(new_password)
    session.flush()
    return "ok"
