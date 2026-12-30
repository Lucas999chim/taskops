"""Worker heartbeat and stale ``running`` recovery.

The queue stays in PostgreSQL. There is no Celery and no Redis.

Claim writes ``worker_id`` and ``heartbeat_at``. While that worker executes the
run it refreshes ``heartbeat_at``. A running row whose heartbeat is missing or
older than ``WORKER_STALE_TIMEOUT_SECONDS`` is no longer owned and is marked
failed through ``transition_run`` with ``cause=stale_heartbeat``. There is no
automatic requeue: a live node that already succeeded is not run again. Use
Clear to pick the nodes to retry.

``worker_heartbeats`` is separate from run heartbeats: one row per worker
process, refreshed on every poll and by the run heartbeat thread while a long
legacy run blocks the poll lane. It answers "is a worker alive while idle?"
for the dashboard and the compose healthcheck. The healthcheck scopes its read
to this host so a live replica never masks a dead one.

``WORKER_STALE_REQUEUE`` is ignored. Old ``.env`` files that still set it keep
loading because unknown settings are ignored.
"""

from __future__ import annotations

import logging
import os
import socket
import threading
from datetime import datetime, timedelta, timezone
from typing import Literal

from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_session_factory, immediate_transaction
from app.errors import InvalidTransition
from app.models.run import Run, RunStatus
from app.models.system_setting import SystemSetting
from app.models.worker_heartbeat import WorkerHeartbeat
from app.services.audit_log import RUN_COMPLETED, STALE_FAILED, append_audit
from app.services.lifecycle import (
    as_status,
    notify_failed_run,
    transition_run,
    utcnow,
)
from app.services.sql_driver import get_oracle_driver_mode

logger = logging.getLogger("task_orchestrator.worker")


def current_hostname() -> str:
    """Host that scopes this worker's ``worker_heartbeats`` rows.

    The compose healthcheck runs in a separate process, so it cannot reuse the
    worker process id. Both sides therefore agree on the host prefix:
    ``WORKER_HOSTNAME`` when a deployment pins one, otherwise
    ``socket.gethostname()``. A container or pod normally has its own hostname,
    so a sibling replica can never satisfy this host's healthcheck.
    """
    override = os.environ.get("WORKER_HOSTNAME", "").strip()
    return override or socket.gethostname()


def current_worker_id() -> str:
    """Identity of this worker process. Stable until the process exits."""
    return f"{current_hostname()}:{os.getpid()}"


WORKER_ORACLE_DRIVER_MODES_KEY = "worker_oracle_driver_modes"
OracleDriverMode = Literal["thin", "thick"]


def _oracle_mode_cutoff(now: datetime) -> datetime:
    timeout = get_settings().worker_stale_timeout_seconds
    if timeout < 0:
        timeout = 0
    return now - timedelta(seconds=timeout)


def _parse_oracle_seen_at(value: object) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _clean_oracle_mode_entries(
    raw: object, *, cutoff: datetime
) -> dict[str, dict[str, str]]:
    if not isinstance(raw, dict):
        return {}
    cleaned: dict[str, dict[str, str]] = {}
    for worker_id, item in raw.items():
        if not isinstance(worker_id, str) or not worker_id or not isinstance(item, dict):
            continue
        mode = item.get("mode")
        if mode not in ("thin", "thick"):
            continue
        seen_at = _parse_oracle_seen_at(item.get("seen_at"))
        if seen_at is None or seen_at < cutoff:
            continue
        cleaned[worker_id] = {
            "mode": mode,
            "seen_at": seen_at.astimezone(timezone.utc).isoformat(),
        }
    return cleaned


def record_worker_oracle_driver_mode(
    worker_id: str,
    mode: OracleDriverMode | None = None,
    *,
    now: datetime | None = None,
) -> None:
    """Store this worker's active Oracle driver mode in ``system_settings``.

    Expired worker entries are pruned on every write. Row locking plus a retry
    after a concurrent first-insert unique conflict keeps multiple workers from
    losing each other's entries; a failure is logged and never aborts the
    caller's heartbeat.
    """
    selected = mode or get_oracle_driver_mode()
    if selected not in ("thin", "thick"):
        return
    moment = now or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    moment = moment.astimezone(timezone.utc)
    cutoff = _oracle_mode_cutoff(moment)
    for _attempt in range(10):
        session = get_session_factory()()
        try:
            row = session.scalar(
                select(SystemSetting)
                .where(SystemSetting.key == WORKER_ORACLE_DRIVER_MODES_KEY)
                .with_for_update()
            )
            entries = _clean_oracle_mode_entries(
                row.value if row is not None else None, cutoff=cutoff
            )
            entries[worker_id] = {
                "mode": selected,
                "seen_at": moment.isoformat(),
            }
            if row is None:
                session.add(
                    SystemSetting(
                        key=WORKER_ORACLE_DRIVER_MODES_KEY, value=entries
                    )
                )
            else:
                row.value = entries
            session.commit()
            return
        except IntegrityError:
            session.rollback()
            continue
        except Exception:
            session.rollback()
            logger.warning(
                "could not record worker Oracle driver mode", exc_info=True
            )
            return
        finally:
            session.close()
    logger.warning(
        "could not record worker Oracle driver mode after concurrent updates"
    )


def worker_oracle_driver_health(
    session: Session,
    *,
    api_mode: OracleDriverMode | None = None,
    now: datetime | None = None,
) -> dict:
    """Report API and active-worker Oracle modes plus mismatch state."""
    api = api_mode or get_oracle_driver_mode()
    moment = now or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    moment = moment.astimezone(timezone.utc)
    cutoff = _oracle_mode_cutoff(moment)
    row = session.get(SystemSetting, WORKER_ORACLE_DRIVER_MODES_KEY)
    entries = _clean_oracle_mode_entries(
        row.value if row is not None else None, cutoff=cutoff
    )
    modes = [entry["mode"] for entry in entries.values()]
    worker_mode: OracleDriverMode | None = None
    if entries:
        if len(set(modes)) == 1:
            worker_mode = modes[0]  # type: ignore[assignment]
        else:
            latest = max(
                entries.items(),
                key=lambda item: _parse_oracle_seen_at(item[1]["seen_at"])
                or cutoff,
            )[1]
            worker_mode = latest["mode"]  # type: ignore[assignment]
    return {
        "oracle_driver_mode": api,
        "worker_oracle_driver_mode": worker_mode,
        "worker_oracle_driver_modes": entries,
        "oracle_driver_mismatch": any(mode != api for mode in modes),
    }


def record_worker_heartbeat(
    worker_id: str,
    *,
    active_slots: int = 0,
    max_slots: int = 4,
    started_at: datetime | None = None,
) -> None:
    """Upsert this worker's row so idle workers stay visible.

    ``ON CONFLICT (worker_id) DO UPDATE`` keeps concurrent workers and repeated
    polls race-free. ``started_at`` is written only by the first insert.
    """
    now = datetime.now(timezone.utc)
    statement = postgres_insert(WorkerHeartbeat).values(
        worker_id=worker_id,
        last_seen_at=now,
        active_slots=max(0, int(active_slots)),
        max_slots=max(1, int(max_slots)),
        started_at=started_at or now,
    )
    statement = statement.on_conflict_do_update(
        index_elements=[WorkerHeartbeat.worker_id],
        set_={
            "last_seen_at": statement.excluded.last_seen_at,
            "active_slots": statement.excluded.active_slots,
            "max_slots": statement.excluded.max_slots,
        },
    )
    session = get_session_factory()()
    try:
        session.execute(statement)
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()
    try:
        record_worker_oracle_driver_mode(worker_id)
    except Exception:
        logger.warning("worker Oracle driver mode update failed", exc_info=True)


def touch_worker_heartbeat(worker_id: str) -> None:
    """Refresh only ``last_seen_at`` for this worker, keeping its slot counts.

    The run heartbeat thread calls this while a long legacy run blocks the poll
    lane. A full upsert there would overwrite the node pool's live slot numbers
    with values the heartbeat thread does not know, so this update leaves them
    alone. When the row is missing (first boot ordering), fall back to the full
    upsert so the healthcheck still sees this process.
    """
    now = datetime.now(timezone.utc)
    session = get_session_factory()()
    try:
        result = session.execute(
            update(WorkerHeartbeat)
            .where(WorkerHeartbeat.worker_id == worker_id)
            .values(last_seen_at=now)
        )
        session.commit()
        updated = result.rowcount == 1
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()
    if not updated:
        record_worker_heartbeat(worker_id)
        return
    try:
        record_worker_oracle_driver_mode(worker_id)
    except Exception:
        logger.warning("worker Oracle driver mode update failed", exc_info=True)


def latest_worker_heartbeat(session: Session) -> datetime | None:
    """Newest ``last_seen_at`` across every worker, or ``None`` on an old DB."""
    return session.scalar(select(func.max(WorkerHeartbeat.last_seen_at)))


def has_other_live_worker(
    exclude_worker_id: str,
    *,
    stale_after_seconds: float | None = None,
) -> bool:
    """True when another worker row has a fresh ``last_seen_at`` heartbeat."""
    timeout = (
        get_settings().worker_stale_timeout_seconds
        if stale_after_seconds is None
        else stale_after_seconds
    )
    if timeout < 0:
        timeout = 0
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=timeout)
    with get_session_factory()() as session:
        other = session.scalar(
            select(WorkerHeartbeat.worker_id)
            .where(
                WorkerHeartbeat.worker_id != exclude_worker_id,
                WorkerHeartbeat.last_seen_at >= cutoff,
            )
            .limit(1)
        )
    return other is not None


def record_heartbeat(run_id: int, worker_id: str | None) -> bool:
    """Refresh ``heartbeat_at`` while this worker still owns a running run.

    Returns False when the run is no longer running for this worker. A live
    worker treats that as "stop heartbeating", not as a license to keep writing.
    """
    now = utcnow()
    session = get_session_factory()()
    try:
        stmt = update(Run).where(Run.id == run_id, Run.status == RunStatus.RUNNING)
        if worker_id is None:
            stmt = stmt.where(Run.worker_id.is_(None))
        else:
            stmt = stmt.where(Run.worker_id == worker_id)
        result = session.execute(stmt.values(heartbeat_at=now))
        session.commit()
        return result.rowcount == 1
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


class Heartbeat:
    """Background refresh of one run's ``heartbeat_at`` and worker liveness.

    The run claim keeps its own timestamp. Only a real worker process also
    touches ``worker_heartbeats`` (``touch_worker=True``) so a long legacy run
    that blocks its poll lane does not make the container healthcheck report a
    healthy process as stale. An API on-demand debug or try-run keeps its own
    run heartbeat but must never create or refresh a worker liveness row.
    """

    def __init__(
        self,
        run_id: int,
        worker_id: str | None,
        *,
        touch_worker: bool = False,
    ) -> None:
        self._stop = threading.Event()
        interval = get_settings().worker_heartbeat_interval_seconds
        if interval <= 0:
            interval = 5.0
        self._thread = threading.Thread(
            target=self._loop,
            name=f"heartbeat-{run_id}",
            args=(run_id, worker_id, interval, touch_worker),
            daemon=True,
        )
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        self._thread.join(timeout=1)

    def _loop(
        self,
        run_id: int,
        worker_id: str | None,
        interval: float,
        touch_worker: bool,
    ) -> None:
        while not self._stop.wait(interval):
            # Liveness is independent of claim ownership: the process is still
            # alive even if the run moved on. A failure here must never stop
            # the run heartbeat below.
            if touch_worker:
                try:
                    touch_worker_heartbeat(current_worker_id())
                except Exception:
                    logger.exception(
                        "worker heartbeat refresh failed during run %s", run_id
                    )
            try:
                owned = record_heartbeat(run_id, worker_id)
            except Exception:
                logger.exception("heartbeat update failed for run %s", run_id)
                continue
            if not owned:
                return


def recover_stale_runs(*, actor: str = "worker") -> list[int]:
    """Fail running runs whose heartbeat has timed out.

    Called on API startup, worker startup, and each worker poll. A heartbeat
    that is still fresh is left running. Returns the run ids that changed.
    """
    settings = get_settings()
    timeout = settings.worker_stale_timeout_seconds
    if timeout < 0:
        timeout = 0
    cutoff = utcnow() - timedelta(seconds=timeout)
    with immediate_transaction() as tx:
        changed = _recover_locked(tx.session, cutoff=cutoff, actor=actor)
        tx.commit()
    for run_id in changed:
        notify_failed_run(run_id, fallback_error="stale_heartbeat")
    return changed


def _recover_locked(
    session: Session,
    *,
    cutoff: datetime,
    actor: str,
) -> list[int]:
    run_ids = list(
        session.scalars(
            select(Run.id).where(Run.status == RunStatus.RUNNING).order_by(Run.id.asc())
        ).all()
    )
    changed: list[int] = []
    for run_id in run_ids:
        run = session.get(Run, run_id)
        if run is None or as_status(run.status) is not RunStatus.RUNNING:
            continue
        if bool(run.node_mode):
            # Node-mode runs are leased per attempt; the stale-lease sweep owns
            # them. A node run can legitimately have no ``heartbeat_at`` update
            # while a long executable node is running, so the run-level timeout
            # must not fail it.
            continue
        if not _is_stale(run.heartbeat_at, cutoff):
            continue
        if _fail(session, run, actor):
            changed.append(run_id)
    return changed


def _is_stale(heartbeat_at: datetime | None, cutoff: datetime) -> bool:
    """Missing heartbeats are stale. Aware timestamps are compared as naive UTC."""
    if heartbeat_at is None:
        return True
    observed = heartbeat_at
    if observed.tzinfo is not None:
        observed = observed.astimezone(timezone.utc).replace(tzinfo=None)
    return observed < cutoff


def _fail(session: Session, run: Run, actor: str) -> bool:
    run_id = run.id
    current = as_status(run.status)
    previous_worker = run.worker_id
    previous_heartbeat = run.heartbeat_at
    requeues = int(run.requeue_count or 0)
    try:
        updated = transition_run(
            session,
            run,
            RunStatus.FAILED,
            error_summary="stale_heartbeat",
        )
    except InvalidTransition as exc:
        if exc.lost_update:
            logger.info("stale run %s changed before it could be failed", run_id)
            return False
        logger.info("stale run %s changed before it could be failed", run_id)
        return False
    append_audit(
        session,
        actor=actor,
        action=STALE_FAILED,
        resource_type="run",
        resource_id=str(run.id),
        detail={
            "cause": "stale_heartbeat",
            "worker_id": previous_worker,
            "heartbeat_at": _iso(previous_heartbeat),
            "requeue_count": requeues,
            "status": RunStatus.FAILED.value,
            "previous_status": current.value,
        },
    )
    append_audit(
        session,
        actor=actor,
        action=RUN_COMPLETED,
        resource_type="run",
        resource_id=str(run.id),
        detail={
            "dag_id": run.dag_id,
            "from_status": current.value,
            "status": RunStatus.FAILED.value,
        },
    )
    logger.info("stale run %s marked failed", run.id)
    return True


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.isoformat()
