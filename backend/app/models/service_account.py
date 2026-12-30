"""Machine identity for external systems.

A service account is a machine identity, not a human user. Its task grants
are evaluated with the live permissions of the RbacRole bound to the account
(``role_id``). The raw client secret
and the raw access token are never stored. Disabling the account is the
switch that rejects new exchanges and already issued tokens. Revoking a
secret stops new exchanges of that secret and revokes every token already
issued from it. Deleting the account removes secrets, grants, and tokens.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base
from app.services.lifecycle import utcnow


class ServiceAccount(Base):
    __tablename__ = "service_accounts"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    client_id: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    enabled: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=True,
        server_default="1",
    )
    role_id: Mapped[int] = mapped_column(
        ForeignKey("rbac_roles.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utcnow)


class ServiceAccountSecret(Base):
    __tablename__ = "service_account_secrets"

    id: Mapped[int] = mapped_column(primary_key=True)
    service_account_id: Mapped[int] = mapped_column(
        ForeignKey("service_accounts.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    secret_hash: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utcnow)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class ServiceAccountGrant(Base):
    __tablename__ = "service_account_grants"

    # (service_account_id, dag_id) is the composite primary key, so it is
    # already unique. A separate UniqueConstraint on the same columns made
    # Alembic see drift: PostgreSQL keeps one index and names it after the
    # constraint, while the model declared two objects.
    service_account_id: Mapped[int] = mapped_column(
        ForeignKey("service_accounts.id", ondelete="CASCADE"),
        primary_key=True,
    )
    dag_id: Mapped[int] = mapped_column(
        ForeignKey("dags.id", ondelete="CASCADE"),
        primary_key=True,
    )


class ServiceToken(Base):
    __tablename__ = "service_tokens"

    id: Mapped[int] = mapped_column(primary_key=True)
    service_account_id: Mapped[int] = mapped_column(
        ForeignKey("service_accounts.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    secret_id: Mapped[int] = mapped_column(
        ForeignKey("service_account_secrets.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utcnow)
