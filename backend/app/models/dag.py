"""Task definition (Dag).

Locked constraints:
- ``concurrency`` is the maximum number of simultaneous formal runs (queued or running).
  It is an integer >= 1 and defaults to 1. A user or API trigger locks inside the
  transaction (app.services.trigger). When that many formal runs already exist, the API
  returns 409 with occupancy (run_id, status, triggered_by) and appends a trigger_rejected
  audit. Debug, try-run, and dry-run do not count. This is not the worker claim lock.
  The worker only claims queued runs that were already accepted.
- pass_output_to_downstream defaults to false.
  When false, XCom is not published. The node-level switch lives in DagVersion.definition.
  When the DAG-level or node-level switch is true, a successful node may publish key/value pairs.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import (
    JSON,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin

# Locked: do not pass output downstream by default.
DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM = False
# New tasks allow one formal run at a time. There is no unlimited value.
DEFAULT_CONCURRENCY = 1


class Dag(Base, TimestampMixin):
    __tablename__ = "dags"
    __table_args__ = (
        CheckConstraint("concurrency >= 1", name="ck_dags_concurrency_min"),
        CheckConstraint(
            "sla_seconds IS NULL OR sla_seconds >= 60",
            name="ck_dags_sla_seconds_min",
        ),
        # One row per non-null example key. Declared on the model so Alembic
        # and ``create_all`` create the same partial unique index that
        # ``_ensure_builtin_example_columns`` installs on legacy databases.
        Index(
            "ux_dags_example_key",
            "example_key",
            unique=True,
            postgresql_where=text("example_key IS NOT NULL"),
        ),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    # A task belongs to at most one folder. Folder ACLs are the only
    # folder-level access inheritance; tags never grant permissions.
    folder_id: Mapped[int | None] = mapped_column(
        ForeignKey("task_folders.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    concurrency: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=DEFAULT_CONCURRENCY,
        server_default="1",
    )
    pass_output_to_downstream: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM,
        server_default="0",
    )
    # Master switch: disabled tasks keep their versions, runs, alerts and
    # saved schedule configuration, but are hidden from non-editors, skipped
    # by the scheduler, and rejected by formal triggers.
    is_enabled: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=True,
        server_default="true",
        index=True,
    )
    # Per-task failure alerts. Channel recipients and switches live in
    # ``alert_config``; the two nullable FKs bind Team-scoped connections and
    # use RESTRICT so deleting a referenced connection cannot silently break
    # alerts.
    alert_on_failure: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default="false",
    )
    alert_smtp_connection_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey(
            "smtp_connections.id",
            ondelete="RESTRICT",
            name="fk_dags_alert_smtp_connection_id",
        ),
        nullable=True,
        index=True,
    )
    alert_http_connection_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey(
            "http_connections.id",
            ondelete="RESTRICT",
            name="fk_dags_alert_http_connection_id",
        ),
        nullable=True,
        index=True,
    )
    alert_config: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    # Optional duration SLA warning threshold in seconds for formal runs.
    # NULL disables SLA warnings. The 0006 revision enforces the lower bound
    # (>= 60) with ``ck_dags_sla_seconds_min``; the API also caps at 7 days.
    sla_seconds: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Formal schedule. Debug and dry-run do not use these columns.
    # A tick reads the latest published version and queues one run per fire.
    schedule_enabled: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default="0",
    )
    schedule_cron: Mapped[str | None] = mapped_column(String(128), nullable=True)
    schedule_daily_time: Mapped[str | None] = mapped_column(String(5), nullable=True)
    schedule_timezone: Mapped[str | None] = mapped_column(String(64), nullable=True)
    schedule_start: Mapped[str | None] = mapped_column(String(16), nullable=True)
    schedule_end: Mapped[str | None] = mapped_column(String(16), nullable=True)
    schedule_catch_up: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=True,
        server_default="1",
    )
    # Last minute the tick has already considered. Fires at or before this stay put.
    schedule_cursor: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    schedule_updated_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    # Canvas draft. Not a published version. Formal trigger does not read it.
    draft_definition: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    # Active published version. Schedules and runners execute this snapshot.
    # NULL on a legacy database falls back to the newest selectable published
    # version. ``use_alter`` breaks the dags <-> dag_versions FK cycle on
    # PostgreSQL ``create_all``; the 0003 revision adds the same named FK.
    active_version_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey(
            "dag_versions.id",
            ondelete="SET NULL",
            use_alter=True,
            name="fk_dags_active_version_id",
        ),
        nullable=True,
        index=True,
    )

    # Built-in example task. Seeded once at startup by
    # app.services.builtin_examples, never updated afterwards. The admin
    # "show built-in examples" switch hides these from every task list while
    # leaving the rows, versions, and run history intact.
    is_example: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default="0",
        index=True,
    )
    # Stable seed key ("01-hello-parameters", ...). A renamed example keeps the
    # key, so a restart never creates a duplicate of a task the user edited.
    # The partial unique index below (also installed by ``init_db`` on legacy
    # databases) enforces one row per non-null key.
    example_key: Mapped[str | None] = mapped_column(String(64), nullable=True)
