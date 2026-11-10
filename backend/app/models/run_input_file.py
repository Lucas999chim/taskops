"""Bytes of one file input for one run.

``data`` is the raw bytes, or Fernet ciphertext when the field is sensitive.
Run lists do not load this table. ``app.services.run_inputs`` is the only reader.
"""

from __future__ import annotations

from sqlalchemy import ForeignKey, LargeBinary, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class RunInputFile(Base):
    __tablename__ = "run_input_files"
    __table_args__ = (UniqueConstraint("run_id", "field", name="uq_run_input_files_run_field"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    run_id: Mapped[int] = mapped_column(ForeignKey("runs.id"), nullable=False, index=True)
    field: Mapped[str] = mapped_column(String(64), nullable=False)
    data: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
