"""JDBC data source.

The password is stored only as ciphertext in password_ciphertext. Decryption happens only in
app.services.secrets, and only app.services.credentials calls it to open a connection.
Operators do not read this column and do not receive plaintext. password_ref remains an external reference and operators do not use it.
Connectivity tests go through app.services.connection_probe. Plaintext does not leave the credentials module.
"""

from __future__ import annotations

from sqlalchemy import JSON, CheckConstraint, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.models.access import Team
from app.models.base import Base, TimestampMixin


class DataSource(Base, TimestampMixin):
    __tablename__ = "data_sources"
    __table_args__ = (
        CheckConstraint(
            "max_concurrency IS NULL OR max_concurrency >= 1",
            name="ck_data_sources_max_concurrency_min",
        ),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    jdbc_url: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    driver: Mapped[str | None] = mapped_column(String(255), nullable=True)
    username: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # External credential reference. Do not store the password itself in this column. Operators do not read it.
    password_ref: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # Fernet ciphertext. Plaintext is not stored. Operators do not read this column.
    password_ciphertext: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Airflow-style JSON. NULL matches an empty object. See connection_extra.
    extra: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    max_concurrency: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Optional team scope. NULL means Global: visible to every editor.
    team_id: Mapped[int | None] = mapped_column(
        ForeignKey("teams.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    team: Mapped[Team | None] = relationship("Team", lazy="joined")
