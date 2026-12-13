"""Live presence of every worker process.

``runs.heartbeat_at`` only moves while a worker executes a claimed run, so it
cannot answer "is the worker alive while idle?". This table is refreshed on
every worker poll instead. The dashboard uses it for
``system_health.last_worker_heartbeat_at`` and the compose healthcheck uses it
to mark a crashed or wedged worker unhealthy.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import DateTime, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class WorkerHeartbeat(Base):
    __tablename__ = "worker_heartbeats"

    worker_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    last_seen_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
    )
    # Executable slots currently busy in this process.
    active_slots: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=0,
        server_default="0",
    )
    # Slots this process can hold. Default matches WORKER_NODE_SLOTS.
    max_slots: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=4,
        server_default="4",
    )
    # First poll of this process. An upsert never moves it.
    started_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
