"""角色占位。本产品方向不实现 LDAP，也不实现多角色 RBAC。

角色固定为 developer。RoleMapping 表保留为未接线的骨架，本切片不读取它。
触发运行的默认 actor 使用 PRODUCT_ROLE。
"""

from __future__ import annotations

import enum

from sqlalchemy import String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, enum_column


class RoleName(str, enum.Enum):
    DEVELOPER = "developer"


# 产品方向唯一角色。不是从 LDAP 映射出来的。
PRODUCT_ROLE = RoleName.DEVELOPER.value


class RoleMapping(Base, TimestampMixin):
    __tablename__ = "role_mappings"

    id: Mapped[int] = mapped_column(primary_key=True)
    # 未使用。本切片不接 LDAP 组。
    ldap_group: Mapped[str] = mapped_column(String(512), unique=True, nullable=False)
    role: Mapped[RoleName] = mapped_column(enum_column(RoleName), nullable=False)
