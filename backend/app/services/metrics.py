"""Read-only operational metrics for the Prometheus ``GET /metrics`` endpoint.

Every sample comes from bounded SQL aggregations over the live database:
worker liveness (``worker_heartbeats`` within ``WORKER_STALE_TIMEOUT_SECONDS``),
formal run backlog and terminal totals, rescheduled attempts, and database
reachability. Debug, try, and dry runs are excluded from formal run metrics.
Rendering is plain Prometheus text exposition format 0.0.4 with no Prometheus
client dependency.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy import and_, func, select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.run import Run, RunStatus
from app.models.worker_heartbeat import WorkerHeartbeat

logger = logging.getLogger("task_orchestrator.metrics")

PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8"

ACTIVE_RUN_STATUSES = (RunStatus.QUEUED, RunStatus.RUNNING)
TERMINAL_RUN_STATUSES = (RunStatus.SUCCESS, RunStatus.FAILED, RunStatus.CANCELLED)


@dataclass(frozen=True)
class MetricsSnapshot:
    """One point-in-time reading of every exposed TaskOps metric."""

    db_up: bool
    workers_online: int
    runs_active: dict[str, int]
    runs_total: dict[str, int]
    attempts_rescheduled: int


def _empty_snapshot(*, db_up: bool) -> MetricsSnapshot:
    return MetricsSnapshot(
        db_up=db_up,
        workers_online=0,
        runs_active={status.value: 0 for status in ACTIVE_RUN_STATUSES},
        runs_total={status.value: 0 for status in TERMINAL_RUN_STATUSES},
        attempts_rescheduled=0,
    )


def _formal_run_filter():
    """Restrict run aggregates to formal runs (no debug, try, or dry runs)."""
    return and_(Run.debug.is_(False), Run.dry_run.is_(False))


def worker_online_cutoff(now: datetime | None = None) -> datetime:
    """Oldest heartbeat considered fresh under WORKER_STALE_TIMEOUT_SECONDS."""
    timeout = get_settings().worker_stale_timeout_seconds
    if timeout < 0:
        timeout = 0
    current = now or datetime.now(timezone.utc)
    return current - timedelta(seconds=timeout)


def collect_metrics(session: Session | None = None) -> MetricsSnapshot:
    """Read the current metric values from PostgreSQL.

    Any database failure yields ``db_up=False`` with every other value zero so
    Prometheus still receives a valid exposition that reports the outage.
    """
    own_session = session is None
    try:
        if session is None:
            session = get_session_factory()()
        cutoff = worker_online_cutoff()
        workers_online = int(
            session.scalar(
                select(func.count())
                .select_from(WorkerHeartbeat)
                .where(WorkerHeartbeat.last_seen_at >= cutoff)
            )
            or 0
        )
        formal_counts: dict[str, int] = {}
        rows = session.execute(
            select(Run.status, func.count())
            .where(_formal_run_filter())
            .group_by(Run.status)
        ).all()
        for status, total in rows:
            key = status.value if isinstance(status, RunStatus) else str(status)
            formal_counts[key] = int(total)
        attempts_rescheduled = int(
            session.scalar(
                select(func.count())
                .select_from(Attempt)
                .join(Run, Run.id == Attempt.run_id)
                .where(
                    Attempt.status == AttemptStatus.RESCHEDULED,
                    Attempt.read_only.is_(False),
                    _formal_run_filter(),
                )
            )
            or 0
        )
        if own_session:
            session.commit()
        return MetricsSnapshot(
            db_up=True,
            workers_online=workers_online,
            runs_active={
                status.value: formal_counts.get(status.value, 0)
                for status in ACTIVE_RUN_STATUSES
            },
            runs_total={
                status.value: formal_counts.get(status.value, 0)
                for status in TERMINAL_RUN_STATUSES
            },
            attempts_rescheduled=attempts_rescheduled,
        )
    except Exception as exc:  # noqa: BLE001 - a DB outage is a metric, not a 500
        logger.warning("metrics database query failed: %s", type(exc).__name__)
        if session is not None:
            try:
                session.rollback()
            except Exception:  # noqa: BLE001 - best effort on a broken session
                pass
        return _empty_snapshot(db_up=False)
    finally:
        if own_session and session is not None:
            session.close()


def render_prometheus(snapshot: MetricsSnapshot) -> str:
    """Render ``snapshot`` in Prometheus text exposition format 0.0.4."""
    lines: list[str] = []

    def add_family(
        name: str,
        help_text: str,
        metric_type: str,
        samples: list[tuple[dict[str, str], int]],
    ) -> None:
        lines.append(f"# HELP {name} {help_text}")
        lines.append(f"# TYPE {name} {metric_type}")
        for labels, value in samples:
            if labels:
                rendered = ",".join(
                    f'{key}="{label_value}"' for key, label_value in labels.items()
                )
                lines.append(f"{name}{{{rendered}}} {value}")
            else:
                lines.append(f"{name} {value}")

    add_family(
        "taskops_db_up",
        "Whether the TaskOps database answered the metrics queries (1 = up, 0 = down).",
        "gauge",
        [({}, 1 if snapshot.db_up else 0)],
    )
    add_family(
        "taskops_workers_online",
        "Workers whose worker_heartbeats row is fresh within WORKER_STALE_TIMEOUT_SECONDS.",
        "gauge",
        [({}, snapshot.workers_online)],
    )
    add_family(
        "taskops_runs_active",
        "Formal runs currently queued or running (debug, try, and dry runs excluded).",
        "gauge",
        [
            ({"status": status.value}, snapshot.runs_active.get(status.value, 0))
            for status in ACTIVE_RUN_STATUSES
        ],
    )
    add_family(
        "taskops_runs_total",
        "Formal runs in each terminal status (debug, try, and dry runs excluded).",
        "gauge",
        [
            ({"status": status.value}, snapshot.runs_total.get(status.value, 0))
            for status in TERMINAL_RUN_STATUSES
        ],
    )
    add_family(
        "taskops_attempts_rescheduled",
        "Formal, non read-only attempts currently in rescheduled status.",
        "gauge",
        [({}, snapshot.attempts_rescheduled)],
    )
    return "\n".join(lines) + "\n"
