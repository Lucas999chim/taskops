"""Centralized Variables store with optional Team scope and encryption.

``value`` holds plaintext when ``is_secret`` is false and Fernet ciphertext
when it is true. Decryption stays in ``app.services.variables``; the API never
returns a secret value, and only the runtime scope and the parent-side Python
SDK broker decrypt on demand.
"""

from __future__ import annotations

from sqlalchemy import Boolean, ForeignKey, Index, String, Text, UniqueConstraint, text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.models.access import Team
from app.models.base import Base, TimestampMixin


class Variable(Base, TimestampMixin):
    __tablename__ = "variables"
    __table_args__ = (
        # One key per team when scoped; NULL team_id rows are governed by the
        # partial unique index below, matching ``ux_dags_example_key``.
        UniqueConstraint("team_id", "key", name="uq_variables_team_id_key"),
        Index(
            "ux_variables_global_key",
            "key",
            unique=True,
            postgresql_where=text("team_id IS NULL"),
        ),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    key: Mapped[str] = mapped_column(String(128), nullable=False)
    value: Mapped[str] = mapped_column(Text, nullable=False)
    is_secret: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="false"
    )
    description: Mapped[str] = mapped_column(
        Text, nullable=False, default="", server_default=""
    )
    # NULL means Global. A team row is visible only to that team's scope.
    team_id: Mapped[int | None] = mapped_column(
        ForeignKey("teams.id", ondelete="SET NULL"), nullable=True, index=True
    )
    team: Mapped[Team | None] = relationship("Team", lazy="joined")
