"""Application-level teams, folders, custom roles, and ACLs.

Every table here is PostgreSQL-only and resolved on each request; no permission
is cached in a session or token.

The access model is a strict allow-list:

* a global admin sees every task;
* everyone else gets ``Default Deny`` unless a task ACL or folder ACL grants a
  role to their username or to one of their teams;
* a single task belongs to at most one folder, and folder membership is the
  only folder-level inheritance path (tags never grant access).
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import (
    JSON,
    Boolean,
    DateTime,
    ForeignKey,
    String,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin
from app.services.lifecycle import utcnow


class Team(Base, TimestampMixin):
    __tablename__ = "teams"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)


class TeamMember(Base):
    """A username that belongs to a team.

    ``username`` is intentionally not a foreign key: an LDAP username may be
    pre-provisioned before that person ever signs in. ``is_team_admin`` lets the
    member add and remove teammates without touching any ACL.
    """

    __tablename__ = "team_members"
    __table_args__ = (
        UniqueConstraint("team_id", "username", name="uq_team_members_team_user"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    team_id: Mapped[int] = mapped_column(
        ForeignKey("teams.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    username: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    is_team_admin: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0"
    )
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utcnow)


class TaskFolder(Base, TimestampMixin):
    __tablename__ = "task_folders"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    # The seeded "Examples" folder. Hidden with its tasks when the admin
    # switch is off; the row and its ACLs are kept.
    is_example: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default="0",
        index=True,
    )


class RbacRole(Base, TimestampMixin):
    """A named set of the eight atomic task permissions.

    System roles are seeded at startup and are immutable. Custom roles are
    editable by a global admin while no ACL references them.
    """

    __tablename__ = "rbac_roles"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    permissions: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    is_system: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0"
    )


class FolderAcl(Base):
    __tablename__ = "folder_acls"
    __table_args__ = (
        UniqueConstraint(
            "folder_id",
            "subject_type",
            "subject_id",
            "role_id",
            "effect",
            name="uq_folder_acls_subject_role_effect",
        ),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    folder_id: Mapped[int] = mapped_column(
        ForeignKey("task_folders.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    # "user" or "team".
    subject_type: Mapped[str] = mapped_column(String(16), nullable=False)
    # Username for a user subject, team id as a string for a team subject.
    subject_id: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    role_id: Mapped[int] = mapped_column(
        ForeignKey("rbac_roles.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    # "allow" or "deny"; deny wins inside the same layer.
    effect: Mapped[str] = mapped_column(String(8), nullable=False, default="allow")
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utcnow)


class TaskAcl(Base):
    __tablename__ = "task_acls"
    __table_args__ = (
        UniqueConstraint(
            "dag_id",
            "subject_type",
            "subject_id",
            "role_id",
            "effect",
            name="uq_task_acls_subject_role_effect",
        ),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    dag_id: Mapped[int] = mapped_column(
        ForeignKey("dags.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    subject_type: Mapped[str] = mapped_column(String(16), nullable=False)
    subject_id: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    role_id: Mapped[int] = mapped_column(
        ForeignKey("rbac_roles.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    effect: Mapped[str] = mapped_column(String(8), nullable=False, default="allow")
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utcnow)


class LocalUser(Base):
    """A password account for development and non-LDAP deployments.

    It lives beside the single emergency local admin. A local user is an
    ordinary identity: it is subject to the same strict task allow-list unless
    ``is_global_admin`` is set.
    """

    __tablename__ = "local_users"

    id: Mapped[int] = mapped_column(primary_key=True)
    username: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    is_global_admin: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0"
    )
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utcnow)
