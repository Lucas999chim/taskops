"""Audit record.

Business writes are append-only. The ORM before_update / before_delete listeners reject changes,
and init_db also installs PostgreSQL triggers, so ordinary SQL UPDATE and DELETE fail as well.
Writes go through app.services.audit_log.append_audit. Admin purge goes through
app.services.audit_purge, which sets audit_purge_guard.flag to 1 only for the current transaction.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, DateTime, String, event, func
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class AuditAppendOnlyError(RuntimeError):
    """Raised when code tries to update or delete an audit row."""


class Audit(Base):
    __tablename__ = "audits"

    id: Mapped[int] = mapped_column(primary_key=True)
    actor: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    action: Mapped[str] = mapped_column(String(128), nullable=False)
    resource_type: Mapped[str] = mapped_column(String(64), nullable=False)
    resource_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    detail: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime,
        server_default=func.now(),
        nullable=False,
        index=True,
    )


@event.listens_for(Audit, "before_update")
def _reject_audit_update(_mapper, _connection, _target) -> None:
    raise AuditAppendOnlyError("audit is append-only")


@event.listens_for(Audit, "before_delete")
def _reject_audit_delete(_mapper, _connection, _target) -> None:
    raise AuditAppendOnlyError("audit is append-only")
