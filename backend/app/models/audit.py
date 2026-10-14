"""审计记录。

业务写入只允许追加。ORM 的 before_update / before_delete 会拒绝，
init_db 还会装上 SQLite 触发器，因此普通 SQL 的 UPDATE 与 DELETE 同样失败。
写入走 app.services.audit_log.append_audit。管理员清理走
app.services.audit_purge，只在当前事务里把 audit_purge_guard.flag 设为 1。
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
    actor: Mapped[str] = mapped_column(String(255), nullable=False)
    action: Mapped[str] = mapped_column(String(128), nullable=False)
    resource_type: Mapped[str] = mapped_column(String(64), nullable=False)
    resource_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    detail: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime,
        server_default=func.now(),
        nullable=False,
    )


@event.listens_for(Audit, "before_update")
def _reject_audit_update(_mapper, _connection, _target) -> None:
    raise AuditAppendOnlyError("audit is append-only")


@event.listens_for(Audit, "before_delete")
def _reject_audit_delete(_mapper, _connection, _target) -> None:
    raise AuditAppendOnlyError("audit is append-only")
