from __future__ import annotations

from sqlalchemy import CheckConstraint, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.models.access import Team
from app.models.base import Base, TimestampMixin


class HttpConnection(Base, TimestampMixin):
    __tablename__ = "http_connections"
    __table_args__ = (
        CheckConstraint(
            "max_concurrency IS NULL OR max_concurrency >= 1",
            name="ck_http_connections_max_concurrency_min",
        ),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    base_url: Mapped[str] = mapped_column(String(1024), nullable=False)
    username: Mapped[str | None] = mapped_column(String(255), nullable=True)
    password_ciphertext: Mapped[str | None] = mapped_column(Text, nullable=True)
    max_concurrency: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Optional team scope. NULL means Global: visible to every editor.
    team_id: Mapped[int | None] = mapped_column(
        ForeignKey("teams.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    team: Mapped[Team | None] = relationship("Team", lazy="joined")
