"""HTTP connection available to the http operator.

The password is stored only as ciphertext. Decryption happens only in
``app.services.credentials``. The API returns ``has_password`` and never the
secret. There is no extra column.
"""

from __future__ import annotations

from sqlalchemy import CheckConstraint, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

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
