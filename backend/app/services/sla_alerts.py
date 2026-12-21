"""Duration SLA warnings for long-running formal task runs.

Every worker poll runs one bounded sweep. A formal run that is still
``running`` (including while an attempt waits in ``rescheduled``) after its
task's ``sla_seconds`` threshold is claimed exactly once with an atomic
``UPDATE`` on ``runs.sla_alerted_at``, then an alert is delivered through the
task's configured Email/Webhook channels (the same channels failure alerts
use). Claimed alerts are dispatched concurrently within a fixed wall-clock
budget, so several timing-out targets cannot multiply into a poll stall.
Delivery is best-effort, capped by the shared alert timeout, never raises
into the worker loop, and never changes the run status.
"""

from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone

from sqlalchemy import func, literal, select, update

from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.dag import Dag
from app.models.run import Run, RunStatus
from app.services.audit_log import SLA_ALERT_FAILED, SLA_ALERT_SENT
from app.services.failure_alerts import (
    SLA_MIN_SECONDS,
    _iso_utc,
    _trigger_type,
    _write_alert_audit,
    read_alert_config,
    run_alert_channels,
    run_url_for,
)
from app.services.lifecycle import as_attempt_status, as_status, utcnow
from app.services.logs import bounded_error_summary

logger = logging.getLogger("task_orchestrator.sla_alerts")

# One sweep dispatches at most this many alerts, so a backlog can never make a
# worker poll unbounded. The breach condition is filtered in SQL, so earlier
# runs with a longer (not yet elapsed) threshold cannot starve breached runs.
SLA_SWEEP_DISPATCH_LIMIT = 10
# Claimed alerts run concurrently, one worker per dispatch slot. With the
# shared 10-second channel timeout every claimed alert finishes in one wave
# even when all targets time out. A sweep never waits past this wall-clock
# budget; an alert that outlives it keeps its at-most-once claim and writes
# its audit when delivery finally returns.
SLA_SWEEP_MAX_WORKERS = SLA_SWEEP_DISPATCH_LIMIT
SLA_SWEEP_TIME_BUDGET_SECONDS = 14.0


def format_sla_duration(seconds: int) -> str:
    """Render a duration in the largest whole unit that divides it evenly."""
    total = max(0, int(seconds))
    for unit_seconds, unit in ((86400, "day"), (3600, "hour"), (60, "minute")):
        if total > 0 and total % unit_seconds == 0:
            count = total // unit_seconds
            return f"{count} {unit}{'' if count == 1 else 's'}"
    return f"{total} second{'' if total == 1 else 's'}"


def _naive_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def _active_nodes(session, run_id: int) -> list[str]:
    """Node IDs with an attempt currently running or waiting to be woken."""
    attempts = session.scalars(
        select(Attempt)
        .where(Attempt.run_id == run_id, Attempt.read_only.is_(False))
        .order_by(Attempt.id.asc())
    ).all()
    active: set[str] = set()
    for attempt in attempts:
        if attempt.node_id is None:
            continue
        status = as_attempt_status(attempt.status)
        if status in (AttemptStatus.RUNNING, AttemptStatus.RESCHEDULED):
            active.add(str(attempt.node_id))
    return sorted(active)


def _breached_expression(dialect: str, now: datetime):
    """SQL predicate ``now - runs.started_at >= dags.sla_seconds``.

    The comparison runs in SQL so runs with an earlier start but a longer,
    not-yet-elapsed threshold can never crowd breached runs out of the
    result limit. PostgreSQL extracts epoch seconds from the timestamp
    difference; SQLite stores datetimes as text, where ``julianday`` gives the
    elapsed days.
    """
    if dialect == "sqlite":
        elapsed_seconds = (
            func.julianday(literal(now)) - func.julianday(Run.started_at)
        ) * 86400.0
    else:
        elapsed_seconds = func.extract("epoch", literal(now) - Run.started_at)
    return elapsed_seconds >= Dag.sla_seconds


def _candidates(session, now: datetime) -> list[int]:
    """Bounded read of breached active formal runs whose task has an SLA."""
    # Thresholds are validated to >= 60 seconds, so a younger run cannot have
    # breached yet; this coarse bound narrows the scan before the exact SQL
    # comparison and the dispatch limit keep the result bounded.
    earliest = now - timedelta(seconds=SLA_MIN_SECONDS)
    dialect = session.get_bind().dialect.name
    rows = session.execute(
        select(Run.id)
        .join(Dag, Dag.id == Run.dag_id)
        .where(
            Run.status == RunStatus.RUNNING,
            Run.debug.is_(False),
            Run.dry_run.is_(False),
            Run.started_at.is_not(None),
            Run.sla_alerted_at.is_(None),
            Dag.sla_seconds.is_not(None),
            Run.started_at <= earliest,
            _breached_expression(dialect, now),
        )
        .order_by(Run.started_at.asc(), Run.id.asc())
        .limit(SLA_SWEEP_DISPATCH_LIMIT)
    ).scalars().all()
    return [int(run_id) for run_id in rows]


def _claim_run(run_id: int, claimed_at: datetime) -> bool:
    """Atomically claim one breached run; only one worker can win the row."""
    with get_session_factory()() as session:
        result = session.execute(
            update(Run)
            .where(
                Run.id == run_id,
                Run.status == RunStatus.RUNNING,
                Run.debug.is_(False),
                Run.dry_run.is_(False),
                Run.sla_alerted_at.is_(None),
            )
            .values(sla_alerted_at=claimed_at)
        )
        if result.rowcount != 1:
            session.rollback()
            return False
        session.commit()
        return True


def _dispatch(run_id: int, now: datetime) -> None:
    """Send one claimed run's SLA warning through the task alert channels."""
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        if run is None or as_status(run.status) is not RunStatus.RUNNING:
            return
        # Only formal runs warn. Debug, try-run, and dry-run never do.
        if run.kind != "formal":
            return
        dag = session.get(Dag, run.dag_id)
        if dag is None or dag.sla_seconds is None:
            return
        config = read_alert_config(dag.alert_config)
        email_enabled = bool(config["email_enabled"])
        webhook_enabled = bool(config["webhook_enabled"])
        email_to = list(config["email_to"])
        email_cc = list(config["email_cc"])
        email_bcc = list(config["email_bcc"])
        webhook_path = str(config["webhook_path"])
        smtp_connection_id = dag.alert_smtp_connection_id
        http_connection_id = dag.alert_http_connection_id
        sla_seconds = int(dag.sla_seconds)
        started_at = _naive_utc(run.started_at) if run.started_at is not None else now
        elapsed_seconds = max(0, int((now - started_at).total_seconds()))
        active_nodes = _active_nodes(session, run_id)
        trigger_type = _trigger_type(run)
        started_at_iso = _iso_utc(started_at)
        task_id = dag.id
        task_name = dag.name
        run_url = run_url_for(run_id)

    sla_human = format_sla_duration(sla_seconds)
    elapsed_human = format_sla_duration(elapsed_seconds)
    task_name_header = " ".join(str(task_name).split())
    subject = (
        f'[TaskOps SLA Warning] Task "{task_name_header}" Run {run_id} '
        f"exceeded {sla_human}"
    )
    body_lines = [
        f"Task: {task_name}",
        f"Run ID: {run_id}",
        f"Trigger: {trigger_type}",
        f"Started at: {started_at_iso}",
        f"Elapsed: {elapsed_human} ({elapsed_seconds} seconds)",
        f"SLA threshold: {sla_human} ({sla_seconds} seconds)",
        f"Active nodes: {', '.join(active_nodes) if active_nodes else 'none'}",
    ]
    if run_url:
        body_lines.append(f"Run URL: {run_url}")
    body = "\n".join(body_lines) + "\n"
    webhook_payload = {
        "event": "run_sla_exceeded",
        "task_id": task_id,
        "task_name": task_name,
        "run_id": run_id,
        "status": "running",
        "trigger_type": trigger_type,
        "started_at": started_at_iso,
        "elapsed_seconds": elapsed_seconds,
        "sla_seconds": sla_seconds,
        "active_nodes": active_nodes,
        "run_url": run_url,
    }
    try:
        results = run_alert_channels(
            email_enabled=email_enabled,
            email_connection_id=smtp_connection_id,
            email_to=email_to,
            email_cc=email_cc,
            email_bcc=email_bcc,
            email_subject=subject,
            email_body=body,
            webhook_enabled=webhook_enabled,
            http_connection_id=http_connection_id,
            webhook_path=webhook_path,
            webhook_payload=webhook_payload,
        )
    except Exception as exc:
        logger.exception("SLA alert delivery failed for run %s", run_id)
        error_text = bounded_error_summary(str(exc), max_chars=240) or "delivery failed"
        results = {
            "email": {"ok": False, "error": error_text},
            "webhook": {"ok": False, "error": "delivery failed"},
        }

    channels = [
        name
        for name, enabled in (("email", email_enabled), ("webhook", webhook_enabled))
        if enabled
    ]
    failed_channels = [
        name for name in channels if not bool(results.get(name, {}).get("ok"))
    ]
    first_error = next(
        (
            str(results.get(name, {}).get("error") or "delivery failed")
            for name in failed_channels
        ),
        None,
    )
    if not channels:
        first_error = "no alert channel is enabled"
    action = SLA_ALERT_FAILED if failed_channels or not channels else SLA_ALERT_SENT
    summary_error = (
        bounded_error_summary(first_error, max_chars=240) if first_error else None
    )
    audited_results: dict[str, dict[str, object]] = {}
    for name in channels:
        item = results.get(name, {})
        error = item.get("error")
        audited_results[name] = {
            "ok": bool(item.get("ok")),
            "error": bounded_error_summary(str(error), max_chars=240) if error else None,
        }
    _write_alert_audit(
        run_id,
        action,
        {
            "status": "failed" if action == SLA_ALERT_FAILED else "sent",
            "channels": channels,
            "failed_channels": failed_channels,
            "results": audited_results,
            "task_id": task_id,
            "run_id": run_id,
            "trigger_type": trigger_type,
            "sla_seconds": sla_seconds,
            "elapsed_seconds": elapsed_seconds,
            "active_nodes": active_nodes,
            "error_summary": summary_error,
        },
    )


def _dispatch_logged(run_id: int, now: datetime) -> None:
    try:
        _dispatch(run_id, now)
    except Exception:
        logger.exception("SLA alert failed for run %s", run_id)


def _sweep_sla_alerts(now: datetime | None = None) -> list[int]:
    moment = _naive_utc(now) if now is not None else utcnow()
    with get_session_factory()() as session:
        breached = _candidates(session, moment)
    # Claim in candidate order before dispatching, so the returned list stays
    # deterministic and at-most-once is decided by the atomic UPDATEs first.
    dispatched: list[int] = []
    for run_id in breached:
        try:
            if _claim_run(run_id, moment):
                dispatched.append(run_id)
        except Exception:
            logger.exception("SLA alert claim failed for run %s", run_id)
    if not dispatched:
        return []
    executor = ThreadPoolExecutor(
        max_workers=min(SLA_SWEEP_MAX_WORKERS, len(dispatched)),
        thread_name_prefix="sla-alert",
    )
    try:
        futures = [
            executor.submit(_dispatch_logged, run_id, moment)
            for run_id in dispatched
        ]
        _done, pending = wait(futures, timeout=SLA_SWEEP_TIME_BUDGET_SECONDS)
        if pending:
            logger.warning(
                "SLA alert sweep left %s dispatch(es) running past the %.1fs budget",
                len(pending),
                SLA_SWEEP_TIME_BUDGET_SECONDS,
            )
    finally:
        executor.shutdown(wait=False, cancel_futures=True)
    return dispatched


def sweep_sla_alerts(*, now: datetime | None = None) -> list[int]:
    """Claim and alert every breached active formal run; never raises."""
    try:
        return _sweep_sla_alerts(now=now)
    except Exception:
        logger.exception("SLA alert sweep failed")
        return []
