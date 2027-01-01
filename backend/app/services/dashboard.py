"""Homepage dashboard aggregation.

One entry point, :func:`dashboard_summary`, answers every widget on ``/``:
KPI cards, the task health matrix, recent failures and active runs, plus the
admin-only system health card.

Authorization is enforced in exactly one place: the visible task ids come from
:func:`app.services.access.visible_dag_ids`, and every downstream query is
filtered by them. A restricted identity therefore cannot see metadata about a
task it may not view, and an identity with no visible task gets an empty
payload instead of a 403.

Time windows arrive as ``24h``, ``7d``, ``30d`` or ``custom``. Custom windows
are calendar dates in the Macau time zone (UTC+8); the server translates their
local midnight boundaries to UTC before querying, so a range never drifts with
the browser's own time zone.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models.access import TaskFolder
from app.models.attempt import Attempt, AttemptStatus
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.models.runtime_counter import RUNTIME_COUNTER_ID, RuntimeCounter
from app.services.access import (
    can_view_run_dag,
    can_view_technical_logs_many,
    is_global_admin,
    is_service_account,
    task_permissions_many,
    visible_task_ids,
)
from app.services.graph import is_empty_graph
from app.services.heartbeat import latest_worker_heartbeat
from app.services.manual_marks import manual_marks_by_run
from app.services.rbac import Actor
from app.services.schedule import summarize_schedule
from app.services.heartbeat import worker_oracle_driver_health
from app.services.sql_driver import get_oracle_driver_mode

MACAU_ZONE = "Asia/Macau"
RANGE_24H = "24h"
RANGE_7D = "7d"
RANGE_30D = "30d"
RANGE_CUSTOM = "custom"
RANGE_KINDS = (RANGE_24H, RANGE_7D, RANGE_30D, RANGE_CUSTOM)

# Widget limits. The dashboard is a summary, not a list page.
RECENT_RUNS_PER_TASK = 8
ISSUE_LIMIT = 8
MAX_CUSTOM_DAYS = 366


class RangeRejected(ValueError):
    """Raised for an unknown range kind or unusable custom boundaries."""


@dataclass(frozen=True)
class Window:
    kind: str
    start_utc: datetime
    end_utc: datetime

    @property
    def start_iso(self) -> str:
        return self.start_utc.isoformat()

    @property
    def end_iso(self) -> str:
        return self.end_utc.isoformat()


def _utc_naive(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return _utc_naive(value).isoformat()


def _macau_zone() -> ZoneInfo:
    try:
        return ZoneInfo(MACAU_ZONE)
    except ZoneInfoNotFoundError:  # pragma: no cover - tzdata is a runtime dep
        return ZoneInfo("UTC")


def _parse_date(value: str | None, field: str) -> date:
    if not value:
        raise RangeRejected(f"{field} is required for a custom range")
    try:
        return date.fromisoformat(value)
    except ValueError:
        raise RangeRejected(f"{field} must be a calendar date (YYYY-MM-DD)") from None


def resolve_window(
    kind: str,
    date_from: str | None,
    date_to: str | None,
    *,
    now: datetime | None = None,
) -> Window:
    """Translate the requested range into naive UTC boundaries."""
    if kind not in RANGE_KINDS:
        raise RangeRejected("range must be one of 24h, 7d, 30d, custom")

    moment = _utc_naive(now or datetime.now(timezone.utc))
    if kind == RANGE_24H:
        return Window(kind, moment - timedelta(hours=24), moment)
    if kind == RANGE_7D:
        return Window(kind, moment - timedelta(days=7), moment)
    if kind == RANGE_30D:
        return Window(kind, moment - timedelta(days=30), moment)

    start_day = _parse_date(date_from, "date_from")
    end_day = _parse_date(date_to, "date_to")
    if end_day < start_day:
        raise RangeRejected("date_to must not be before date_from")
    if (end_day - start_day).days > MAX_CUSTOM_DAYS:
        raise RangeRejected(f"custom range is limited to {MAX_CUSTOM_DAYS} days")

    zone = _macau_zone()
    start_local = datetime.combine(start_day, time.min, tzinfo=zone)
    end_local = datetime.combine(end_day, time.max, tzinfo=zone)
    return Window(
        kind,
        start_local.astimezone(timezone.utc).replace(tzinfo=None),
        end_local.astimezone(timezone.utc).replace(tzinfo=None),
    )


def _started_expr():
    """Runs are bucketed by when they actually started, else when queued."""
    return func.coalesce(Run.started_at, Run.created_at)


def _status_text(value) -> str:
    return value.value if hasattr(value, "value") else str(value)


def _queue_delay_ms(run: Run) -> int | None:
    if run.started_at is None:
        return None
    reference = run.scheduled_for or run.created_at
    if reference is None:
        return None
    seconds = (_utc_naive(run.started_at) - _utc_naive(reference)).total_seconds()
    return max(0, int(seconds * 1000))


def _published_ids(session: Session, dag_ids: set[int]) -> set[int]:
    """Task ids with at least one published, non-empty graph version.

    Only the two columns needed for the decision are read, so the dashboard
    never hydrates a whole ``DagVersion`` ORM object (and its large JSON
    snapshot) for every published version of every visible task.
    """
    if not dag_ids:
        return set()
    rows = session.execute(
        select(DagVersion.dag_id, DagVersion.definition).where(
            DagVersion.dag_id.in_(dag_ids),
            DagVersion.published.is_(True),
            DagVersion.archived.is_(False),
        )
    ).all()
    return {int(dag_id) for dag_id, definition in rows if not is_empty_graph(definition)}


def _status_counts(session: Session, dag_ids: set[int], window: Window) -> dict:
    started = _started_expr()
    delay_seconds = func.extract(
        "epoch",
        Run.started_at - func.coalesce(Run.scheduled_for, Run.created_at),
    )
    row = session.execute(
        select(
            func.count(Run.id),
            func.count(Run.id).filter(Run.status == RunStatus.SUCCESS),
            func.count(Run.id).filter(Run.status == RunStatus.FAILED),
            func.count(Run.id).filter(Run.status == RunStatus.CANCELLED),
            func.count(Run.id).filter(Run.status == RunStatus.RUNNING),
            func.count(Run.id).filter(Run.status == RunStatus.QUEUED),
            func.avg(func.greatest(delay_seconds, 0.0)),
        ).where(
            Run.dag_id.in_(dag_ids),
            Run.listed_as("formal"),
            started >= window.start_utc,
            started <= window.end_utc,
        )
    ).one()
    total, succeeded, failed, cancelled, running, queued, avg_delay = row
    succeeded_ids = list(
        session.scalars(
            select(Run.id).where(
                Run.dag_id.in_(dag_ids),
                Run.listed_as("formal"),
                started >= window.start_utc,
                started <= window.end_utc,
                Run.status == RunStatus.SUCCESS,
            )
        ).all()
    )
    succeeded_marks = manual_marks_by_run(session, succeeded_ids)
    marked_succeeded = sum(
        1
        for run_id in succeeded_ids
        if (succeeded_marks.get(int(run_id)) or {}).get("is_marked_success")
    )
    return {
        "total_runs": int(total or 0),
        "succeeded": int(succeeded or 0),
        "marked_succeeded": marked_succeeded,
        "failed": int(failed or 0),
        "cancelled": int(cancelled or 0),
        "running": int(running or 0),
        "queued": int(queued or 0),
        "avg_queue_delay_seconds": (
            round(float(avg_delay), 3) if avg_delay is not None else None
        ),
    }


def _failed_node_counts(
    session: Session, dag_ids: set[int], window: Window
) -> dict[int, dict]:
    """Failed node attempts per run, for runs inside the window."""
    started = _started_expr()
    rows = session.execute(
        select(
            Attempt.run_id,
            func.count(Attempt.id),
            func.min(Attempt.node_id),
            func.min(Attempt.failure_cause),
        )
        .join(Run, Run.id == Attempt.run_id)
        .where(
            Run.dag_id.in_(dag_ids),
            Run.listed_as("formal"),
            started >= window.start_utc,
            started <= window.end_utc,
            Run.status != RunStatus.SUCCESS,
            Attempt.node_id.is_not(None),
            Attempt.status == RunStatus.FAILED,
            Attempt.read_only.is_(False),
        )
        .group_by(Attempt.run_id)
    ).all()
    return {
        int(run_id): {
            "count": int(count or 0),
            "node_id": node_id,
            "failure_cause": cause,
        }
        for run_id, count, node_id, cause in rows
    }


def _task_rows(
    session: Session, actor: Actor, dag_ids: set[int], window: Window
) -> list[dict]:
    if not dag_ids:
        return []

    started = _started_expr()
    window_stats = {
        int(dag_id): {
            "runs": int(total),
            "succeeded": int(ok),
            "failed": int(bad),
            "cancelled": int(cancelled),
        }
        for dag_id, total, ok, bad, cancelled in session.execute(
            select(
                Run.dag_id,
                func.count(Run.id),
                func.count(Run.id).filter(Run.status == RunStatus.SUCCESS),
                func.count(Run.id).filter(Run.status == RunStatus.FAILED),
                func.count(Run.id).filter(Run.status == RunStatus.CANCELLED),
            )
            .where(
                Run.dag_id.in_(dag_ids),
                Run.listed_as("formal"),
                started >= window.start_utc,
                started <= window.end_utc,
            )
            .group_by(Run.dag_id)
        ).all()
    }

    ranked = (
        select(
            Run.id.label("id"),
            Run.dag_id.label("dag_id"),
            Run.status.label("status"),
            Run.created_at.label("created_at"),
            Run.started_at.label("started_at"),
            Run.finished_at.label("finished_at"),
            func.row_number()
            .over(partition_by=Run.dag_id, order_by=Run.id.desc())
            .label("position"),
        )
        .where(Run.dag_id.in_(dag_ids), Run.listed_as("formal"))
        .subquery()
    )
    recent_rows = session.execute(
        select(ranked).where(ranked.c.position <= RECENT_RUNS_PER_TASK)
    ).all()
    window_succeeded_rows = session.execute(
        select(Run.id, Run.dag_id).where(
            Run.dag_id.in_(dag_ids),
            Run.listed_as("formal"),
            started >= window.start_utc,
            started <= window.end_utc,
            Run.status == RunStatus.SUCCESS,
        )
    ).all()
    marked_run_ids = {int(row.id) for row in recent_rows} | {
        int(row.id) for row in window_succeeded_rows
    }
    marks = manual_marks_by_run(session, marked_run_ids)
    marked_by_dag: dict[int, int] = {}
    for row in window_succeeded_rows:
        if (marks.get(int(row.id)) or {}).get("is_marked_success"):
            marked_by_dag[int(row.dag_id)] = marked_by_dag.get(int(row.dag_id), 0) + 1

    recent: dict[int, list[dict]] = {}
    for row in recent_rows:
        mark = marks.get(int(row.id)) or {}
        recent.setdefault(int(row.dag_id), []).append(
            {
                "id": int(row.id),
                "status": _status_text(row.status),
                "created_at": _iso(row.created_at),
                "started_at": _iso(row.started_at),
                "finished_at": _iso(row.finished_at),
                "is_marked_success": bool(mark.get("is_marked_success")),
                "marked_success_actors": list(mark.get("actors") or []),
                "marked_success_at": mark.get("latest_marked_at"),
                "manual_marks": mark,
            }
        )

    folder_names = {row.id: row.name for row in session.scalars(select(TaskFolder)).all()}
    published_ids = _published_ids(session, dag_ids)
    dags = session.scalars(
        select(Dag).where(Dag.id.in_(dag_ids)).order_by(Dag.name.asc(), Dag.id.asc())
    ).all()
    permissions = task_permissions_many(session, actor, dags)

    tasks: list[dict] = []
    for dag in dags:
        stats = window_stats.get(
            dag.id, {"runs": 0, "succeeded": 0, "failed": 0, "cancelled": 0}
        )
        finished = stats["succeeded"] + stats["failed"] + stats["cancelled"]
        history = recent.get(dag.id, [])
        published = dag.id in published_ids
        tasks.append(
            {
                "id": dag.id,
                "name": dag.name,
                "folder_id": dag.folder_id,
                "folder_name": folder_names.get(dag.folder_id) if dag.folder_id else None,
                "is_enabled": bool(dag.is_enabled),
                "published": published,
                "permissions": sorted(permissions.get(dag.id, frozenset())),
                "last_run": history[0] if history else None,
                "recent_runs": history,
                "runs_in_range": stats["runs"],
                "failed_in_range": stats["failed"],
                "marked_succeeded": marked_by_dag.get(dag.id, 0),
                "success_rate": (
                    round(stats["succeeded"] / finished * 100, 1) if finished else None
                ),
                **summarize_schedule(dag, published=published),
            }
        )
    return tasks


def _issues(
    session: Session, actor: Actor, dag_ids: set[int], window: Window
) -> dict:
    """Failed runs in the window, plus anything still running or queued now."""
    if not dag_ids:
        return {"recent_runs": [], "failed_nodes": 0}

    started = _started_expr()
    # Active runs are shown regardless of the window: a run that has been
    # running for longer than 24h is exactly the kind of thing to surface.
    active = select(Run.id).where(
        Run.dag_id.in_(dag_ids),
        Run.listed_as("formal"),
        Run.status.in_((RunStatus.RUNNING, RunStatus.QUEUED)),
    )
    failed = select(Run.id).where(
        Run.dag_id.in_(dag_ids),
        Run.listed_as("formal"),
        Run.status == RunStatus.FAILED,
        started >= window.start_utc,
        started <= window.end_utc,
    )
    ids = list(session.scalars(failed.union(active)).all())

    if not ids:
        return {"recent_runs": [], "failed_nodes": 0}

    # Failed runs first, then active ones; newest first inside each group.
    severity = case((Run.status == RunStatus.FAILED, 0), else_=1)
    rows = session.execute(
        select(Run, Dag.name)
        .join(Dag, Dag.id == Run.dag_id)
        .where(Run.id.in_(ids))
        .order_by(severity.asc(), Run.id.desc())
        .limit(ISSUE_LIMIT)
    ).all()

    node_errors = _failed_node_counts(session, dag_ids, window)
    failed_nodes_total = sum(entry["count"] for entry in node_errors.values())
    run_dags = {
        row.id: row
        for row in session.scalars(
            select(Dag).where(Dag.id.in_({run.dag_id for run, _name in rows}))
        ).all()
    }
    permissions = task_permissions_many(session, actor, run_dags.values())
    can_tech_by_dag = can_view_technical_logs_many(session, actor, run_dags.keys())
    items: list[dict] = []
    for run, dag_name in rows:
        run_permissions = permissions.get(run.dag_id, frozenset())
        can_clear = (
            "task.clear" in run_permissions
            and "task.view_node_runs" in run_permissions
        )
        can_tech = can_tech_by_dag.get(run.dag_id, False)
        can_see_nodes = can_view_run_dag(actor, run_permissions)
        nodes = node_errors.get(run.id)
        items.append(
            {
                "run_id": run.id,
                "dag_id": run.dag_id,
                "dag_name": dag_name,
                "status": _status_text(run.status),
                "triggered_by": run.triggered_by,
                "created_at": _iso(run.created_at),
                "started_at": _iso(run.started_at),
                "finished_at": _iso(run.finished_at),
                "queue_delay_ms": _queue_delay_ms(run),
                "failed_nodes": nodes["count"] if nodes else 0,
                "node_id": nodes["node_id"] if (nodes and can_see_nodes) else None,
                "failure_cause": nodes["failure_cause"] if (nodes and can_tech) else None,
                "can_clear": can_clear,
            }
        )
    return {"recent_runs": items, "failed_nodes": failed_nodes_total}


def _system_health(session: Session, actor: Actor, dag_ids: set[int]) -> dict | None:
    """Worker and queue signals. Global admin only."""
    if not is_global_admin(actor):
        return None

    running = session.scalar(
        select(func.count(Run.id)).where(
            Run.dag_id.in_(dag_ids) if dag_ids else False,
            Run.listed_as("formal"),
            Run.status == RunStatus.RUNNING,
        )
    )
    queued = session.scalar(
        select(func.count(Run.id)).where(
            Run.dag_id.in_(dag_ids) if dag_ids else False,
            Run.listed_as("formal"),
            Run.status == RunStatus.QUEUED,
        )
    )
    last_heartbeat = latest_worker_heartbeat(session)
    if last_heartbeat is None:
        # Backward compatibility: an installation that has not polled a new
        # worker yet still reports the newest run heartbeat.
        last_heartbeat = session.scalar(
            select(func.max(Run.heartbeat_at)).where(
                Run.dag_id.in_(dag_ids) if dag_ids else False,
                Run.listed_as("formal"),
                Run.status == RunStatus.RUNNING,
            )
        )
    counter = session.get(RuntimeCounter, RUNTIME_COUNTER_ID)
    stale_after = get_settings().worker_stale_timeout_seconds
    node_stall_after = get_settings().node_run_stall_seconds

    stale = 0
    if running:
        stale = _stale_runs(
            session,
            dag_ids,
            stale_after=stale_after,
            node_stall_after=node_stall_after,
        )
    return {
        "queue_depth": int(queued or 0),
        "running_runs": int(running or 0),
        "running_nodes": int(counter.running_nodes) if counter is not None else 0,
        "last_worker_heartbeat_at": _iso(last_heartbeat),
        "stale_after_seconds": int(stale_after),
        # Node-mode runs report their own stall window so the dashboard can
        # explain both thresholds instead of implying 60 s applies to every run.
        "node_stall_after_seconds": int(node_stall_after),
        "stale_runs": stale,
        **worker_oracle_driver_health(
            session, api_mode=get_oracle_driver_mode()
        ),
    }


def _stale_runs(
    session: Session,
    dag_ids: set[int],
    *,
    stale_after: int,
    node_stall_after: int,
) -> int:
    """Running formal runs whose worker is gone.

    Sequential runs move ``runs.heartbeat_at`` during execution, so the run
    heartbeat is the proof of life. Node-mode runs refresh attempt leases
    instead: their run heartbeat is legitimately old while a long node runs, so
    only an expired executable lease, a fully stalled run, or a reschedule that
    nobody woke counts. The stall branch mirrors ``finalizer._stalled()``: a
    live lease or a parked ``RESCHEDULED`` attempt proves someone is still
    driving the run. Waiting is only legitimate while ``reschedule_at`` is in
    the future or inside one wake window; a live worker polls due reschedules
    every couple of seconds, so a wake that is overdue for ``stale_after``
    seconds means the run is no longer being driven.
    """
    if not dag_ids:
        return 0
    now = datetime.now(timezone.utc)
    now_naive = now.replace(tzinfo=None)
    # The bind value stays timezone-aware for PostgreSQL TIMESTAMPTZ. SQLite
    # stores naive UTC and compares the same wall-clock fields, so both
    # backends see one instant. Never compare stored values in Python here.
    reschedule_cutoff = now - timedelta(seconds=max(0, stale_after))
    base = (
        Run.dag_id.in_(dag_ids),
        Run.listed_as("formal"),
        Run.status == RunStatus.RUNNING,
    )
    legacy = session.scalar(
        select(func.count(Run.id)).where(
            *base,
            Run.node_mode.is_(False),
            or_(
                Run.heartbeat_at.is_(None),
                Run.heartbeat_at < now_naive - timedelta(seconds=stale_after),
            ),
        )
    )
    # (a) A claim that never renewed its lease. A missing expiry cannot be
    # proven live, so a claimed attempt without one counts as expired.
    expired_lease = (
        select(Attempt.id)
        .where(
            Attempt.run_id == Run.id,
            Attempt.read_only.is_(False),
            Attempt.status == AttemptStatus.RUNNING,
            Attempt.lease_owner.is_not(None),
            or_(
                Attempt.lease_expires_at.is_(None),
                Attempt.lease_expires_at < now,
            ),
        )
        .exists()
    )
    # (b) Nobody holds a renewed lease and no node is parked for a future wake.
    live_lease = (
        select(Attempt.id)
        .where(
            Attempt.run_id == Run.id,
            Attempt.read_only.is_(False),
            Attempt.status == AttemptStatus.RUNNING,
            Attempt.lease_expires_at.is_not(None),
            Attempt.lease_expires_at >= now,
        )
        .exists()
    )
    waiting_reschedule = (
        select(Attempt.id)
        .where(
            Attempt.run_id == Run.id,
            Attempt.read_only.is_(False),
            Attempt.status == AttemptStatus.RESCHEDULED,
            Attempt.reschedule_at.is_not(None),
            Attempt.reschedule_at >= reschedule_cutoff,
        )
        .exists()
    )
    # A parked row with no wake time can never be woken, and one past the
    # wake window was not picked up by any worker. Both are stale signals
    # even when the progress clock was touched recently.
    overdue_reschedule = (
        select(Attempt.id)
        .where(
            Attempt.run_id == Run.id,
            Attempt.read_only.is_(False),
            Attempt.status == AttemptStatus.RESCHEDULED,
            or_(
                Attempt.reschedule_at.is_(None),
                Attempt.reschedule_at < reschedule_cutoff,
            ),
        )
        .exists()
    )
    stall_cutoff = timedelta(seconds=node_stall_after)
    stalled_progress = or_(
        and_(
            Run.last_progress_at.is_not(None),
            Run.last_progress_at < now - stall_cutoff,
        ),
        and_(
            Run.last_progress_at.is_(None),
            func.coalesce(Run.started_at, Run.created_at)
            < now_naive - stall_cutoff,
        ),
    )
    node_mode = session.scalar(
        select(func.count(Run.id)).where(
            *base,
            Run.node_mode.is_(True),
            or_(
                expired_lease,
                and_(
                    ~live_lease,
                    or_(
                        overdue_reschedule,
                        and_(~waiting_reschedule, stalled_progress),
                    ),
                ),
            ),
        )
    )
    return int(legacy or 0) + int(node_mode or 0)


def _folders(session: Session, dag_ids: set[int]) -> list[dict]:
    """Folders that hold at least one task this actor may view."""
    if not dag_ids:
        return []
    counts = dict(
        session.execute(
            select(Dag.folder_id, func.count(Dag.id))
            .where(Dag.id.in_(dag_ids), Dag.folder_id.is_not(None))
            .group_by(Dag.folder_id)
        ).all()
    )
    if not counts:
        return []
    names = {
        row.id: row.name
        for row in session.scalars(
            select(TaskFolder).where(TaskFolder.id.in_(counts.keys()))
        ).all()
    }
    return sorted(
        (
            {"id": int(folder_id), "name": names[folder_id], "task_count": int(count)}
            for folder_id, count in counts.items()
            if folder_id is not None and folder_id in names
        ),
        key=lambda row: row["name"].lower(),
    )


def dashboard_summary(
    session: Session,
    actor: Actor,
    *,
    kind: str,
    date_from: str | None,
    date_to: str | None,
    folder_id: int | None,
) -> dict:
    """Aggregate every dashboard widget for this actor and time range."""
    window = resolve_window(kind, date_from, date_to)
    if is_service_account(actor):
        return _empty(session, actor, folder_id, window=window)

    visible = visible_task_ids(session, actor)
    if folder_id is not None:
        folder_dag_ids = set(
            session.scalars(select(Dag.id).where(Dag.folder_id == folder_id)).all()
        )
        visible = visible & folder_dag_ids

    if not visible:
        return _empty(session, actor, folder_id, window=window)

    status = _status_counts(session, visible, window)
    issues = _issues(session, actor, visible, window)
    tasks = _task_rows(session, actor, visible, window)

    finished = status["succeeded"] + status["failed"] + status["cancelled"]
    return {
        "range": {
            "kind": window.kind,
            "from": window.start_iso,
            "to": window.end_iso,
            "timezone": MACAU_ZONE,
        },
        "folder_id": folder_id,
        "kpis": {
            **status,
            "success_rate": (
                round(status["succeeded"] / finished * 100, 1) if finished else None
            ),
            "failed_nodes": issues["failed_nodes"],
            "active_issues": status["failed"] + status["running"] + status["queued"],
        },
        "failure_alert": {
            "has_failures": status["failed"] > 0 or issues["failed_nodes"] > 0,
            "failed_runs": status["failed"],
            "failed_nodes": issues["failed_nodes"],
        },
        "folders": _folders(session, visible),
        "tasks": tasks,
        "issues": issues,
        "system_health": _system_health(session, actor, visible),
    }


def _empty(
    session: Session,
    actor: Actor,
    folder_id: int | None,
    *,
    window: Window,
) -> dict:
    """No visible task: a friendly zero payload, never a 403."""
    return {
        "range": {
            "kind": window.kind,
            "from": window.start_iso,
            "to": window.end_iso,
            "timezone": MACAU_ZONE,
        },
        "folder_id": folder_id,
        "kpis": {
            "total_runs": 0,
            "succeeded": 0,
            "marked_succeeded": 0,
            "failed": 0,
            "cancelled": 0,
            "running": 0,
            "queued": 0,
            "avg_queue_delay_seconds": None,
            "success_rate": None,
            "failed_nodes": 0,
            "active_issues": 0,
        },
        "failure_alert": {"has_failures": False, "failed_runs": 0, "failed_nodes": 0},
        "folders": [],
        "tasks": [],
        "issues": {"recent_runs": [], "failed_nodes": 0},
        "system_health": _system_health(session, actor, set()),
    }
