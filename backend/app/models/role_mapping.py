"""LDAP 组到 RBAC 角色的映射骨架。

锁定约束（只注释，不实现鉴权）：
- 身份来源为 LDAP，授权为 RBAC。
- 固定四个角色：admin、developer、operator、viewer。
  名称是占位，数量锁定为四个，不要增减。
- 另有唯一本地管理员账号，不走 LDAP，也不在本表维护。
  见配置 LOCAL_ADMIN_USERNAME。
"""

from __future__ import annotations

import enum

from sqlalchemy import String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, enum_column


class RoleName(str, enum.Enum):
    ADMIN = "admin"
    DEVELOPER = "developer"
    OPERATOR = "operator"
    VIEWER = "viewer"


class RoleMapping(Base, TimestampMixin):
    __tablename__ = "role_mappings"

    id: Mapped[int] = mapped_column(primary_key=True)
    # LDAP 组名或组 DN。
    ldap_group: Mapped[str] = mapped_column(String(512), unique=True, nullable=False)
    role: Mapped[RoleName] = mapped_column(enum_column(RoleName), nullable=False)
