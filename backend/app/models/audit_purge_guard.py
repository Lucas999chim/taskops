"""Single-row switch the audit append-only delete trigger reads.

Admin purge sets ``flag`` to 1 for one transaction. The PostgreSQL trigger
``audits_no_delete`` allows deletes only while the flag is set, and the ORM
listener on :class:`app.models.audit.Audit` is bypassed by the purge service.
"""

from __future__ import annotations

from sqlalchemy import CheckConstraint, Integer
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

AUDIT_PURGE_GUARD_ID = 1


class AuditPurgeGuard(Base):
    __tablename__ = "audit_purge_guard"
    __table_args__ = (
        CheckConstraint("id = 1", name="ck_audit_purge_guard_single_row"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=AUDIT_PURGE_GUARD_ID)
    flag: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
