"""Host available to the ssh operator.

Passwords and private keys are stored only as ciphertext in password_ciphertext / private_key_ciphertext.
Decryption happens only in app.services.secrets, and only app.services.credentials
calls it to start ssh. Operators do not read these columns and do not receive plaintext.
credential_ref remains an external reference and operators do not use it.
"""

from __future__ import annotations

from sqlalchemy import JSON, CheckConstraint, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.models.access import Team
from app.models.base import Base, TimestampMixin


class Host(Base, TimestampMixin):
    __tablename__ = "hosts"
    __table_args__ = (
        CheckConstraint(
            "max_concurrency IS NULL OR max_concurrency >= 1",
            name="ck_hosts_max_concurrency_min",
        ),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    hostname: Mapped[str] = mapped_column(String(255), nullable=False)
    port: Mapped[int] = mapped_column(Integer, nullable=False, default=22, server_default="22")
    username: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # External credential reference. Do not store a password or private key in this column. Operators do not read it.
    credential_ref: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # Fernet ciphertext. Plaintext is not stored. Operators do not read these columns.
    password_ciphertext: Mapped[str | None] = mapped_column(Text, nullable=True)
    private_key_ciphertext: Mapped[str | None] = mapped_column(Text, nullable=True)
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
