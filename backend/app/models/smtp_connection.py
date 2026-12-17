from __future__ import annotations

from sqlalchemy import CheckConstraint, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.models.access import Team
from app.models.base import Base, TimestampMixin


class SmtpConnection(Base, TimestampMixin):
    __tablename__ = "smtp_connections"
    __table_args__ = (
        CheckConstraint("port >= 1 AND port <= 65535", name="ck_smtp_connections_port"),
        CheckConstraint(
            "security IN ('starttls', 'ssl', 'none')",
            name="ck_smtp_connections_security",
        ),
        CheckConstraint(
            "max_concurrency IS NULL OR max_concurrency >= 1",
            name="ck_smtp_connections_max_concurrency_min",
        ),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    host: Mapped[str] = mapped_column(String(255), nullable=False)
    port: Mapped[int] = mapped_column(Integer, nullable=False, default=587, server_default="587")
    security: Mapped[str] = mapped_column(
        String(16),
        nullable=False,
        default="starttls",
        server_default="starttls",
    )
    username: Mapped[str | None] = mapped_column(String(255), nullable=True)
    password_ciphertext: Mapped[str | None] = mapped_column(Text, nullable=True)
    from_address: Mapped[str] = mapped_column(String(320), nullable=False)
    max_concurrency: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Optional team scope. NULL means Global: visible to every editor.
    team_id: Mapped[int | None] = mapped_column(
        ForeignKey("teams.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    team: Mapped[Team | None] = relationship("Team", lazy="joined")
