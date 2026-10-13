"""LDAP 组到 RBAC 角色的映射骨架。

锁定约束（只注释，不实现鉴权）：
- 身份来源为 LDAP，授权为 RBAC。
- 固定四个角色：viewer、operator、developer、admin。
  原先的 editor 改名为 developer。不要增减，也不要收成单一角色。
- 另有唯一本地管理员账号，不走 LDAP，也不在本表维护。
  见配置 LOCAL_ADMIN_USERNAME。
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
    # LDAP 组名或组 DN。鉴权未实现，本切片不读取这张表。
    ldap_group: Mapped[str] = mapped_column(String(512), unique=True, nullable=False)
    role: Mapped[RoleName] = mapped_column(enum_column(RoleName), nullable=False)
