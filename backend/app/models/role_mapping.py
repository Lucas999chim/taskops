"""Skeleton mapping from an LDAP group to an RBAC role.

Locked constraints (comments only; authentication is not implemented here):
- Identity comes from LDAP. Authorization is RBAC.
- Exactly four roles: viewer, operator, developer, and admin.
  The former editor role was renamed to developer. Do not add, remove, or collapse them.
- There is also one local admin account. It does not use LDAP and is not stored in this table.
  See LOCAL_ADMIN_USERNAME.
"""

from __future__ import annotations

import enum

from sqlalchemy import String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, enum_column


class RoleName(str, enum.Enum):
    VIEWER = "viewer"
    OPERATOR = "operator"
    DEVELOPER = "developer"
    ADMIN = "admin"


class RoleMapping(Base, TimestampMixin):
    __tablename__ = "role_mappings"

    id: Mapped[int] = mapped_column(primary_key=True)
    # LDAP group name or group DN. Authentication is not implemented; this slice does not read this table.
    ldap_group: Mapped[str] = mapped_column(String(512), unique=True, nullable=False)
    role: Mapped[RoleName] = mapped_column(enum_column(RoleName), nullable=False)
