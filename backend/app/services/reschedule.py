"""Reschedule foundation: park, wake, and timeout bookkeeping for attempts.

An operator may ask for a future wake instead of blocking a worker slot. The
engine stores the wake time on the attempt row, releases the lease and the
global executable slot, and keeps ``Run.status`` on its five existing values.
A later poll wakes due rows by moving them back to ``queued``.

The engine owns three things the operator must not reimplement:

* ``first_started_at`` is written once. A wake never restarts the timeout.
* ``sensor_state`` is bounded, round-tripped across wakes, and carries the
  engine's summary/round keys used for log throttling.
* A ``soft_fail`` timeout lands on ``skipped``; otherwise it lands on
  ``failed``.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from datetime import datetime, timedelta, timezone

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.database import immediate_transaction
from app.models.attempt import Attempt, AttemptStatus
from app.models.run import Run, RunStatus
from app.models.runtime_counter import RUNTIME_COUNTER_ID, RuntimeCounter
from app.services.lifecycle import status_value, utcnow
from app.services.logs import append_log, attempt_log_file, bounded_error_summary

MAX_SENSOR_STATE_BYTES = 4096
ENGINE_SUMMARY_KEY = "__summary__"
ENGINE_ROUND_KEY = "__round__"
ENGINE_SOFT_FAIL_KEY = "__soft_fail__"
ENGINE_WAKE_HIDDEN_KEY = "__wake_hidden__"
LOG_EVERY_ROUNDS = 10


def wake_hidden(state: object) -> bool:
    """True when a parked attempt's wake time came from a secret value."""
    return isinstance(state, Mapping) and state.get(ENGINE_WAKE_HIDDEN_KEY) is True


class SensorStateTooLarge(ValueError):
    """The operator returned a state the 4 KiB bound cannot hold."""


def aware(value: datetime | None) -> datetime | None:
    """Return an aware UTC datetime; stored naive values are read as UTC."""
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def parse_wake_at(value: object) -> datetime | None:
    """Accept the ISO form produced by the node runner or an aware datetime."""
    if isinstance(value, datetime):
        return aware(value)
    if not isinstance(value, str) or value.strip() == "":
        return None
    text = value.strip()
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    return aware(parsed)


def remaining_timeout(
    first_started_at: datetime | None,
    timeout_seconds: float | None,
    *,
    now: datetime | None = None,
) -> float | None:
    """Seconds left on the original deadline, or ``None`` when unbounded."""
    if timeout_seconds is None:
        return None
    started = aware(first_started_at)
    if started is None:
        return max(0.0, float(timeout_seconds))
    moment = aware(now) or datetime.now(timezone.utc)
    elapsed = (moment - started).total_seconds()
    return max(0.0, float(timeout_seconds) - elapsed)


def timeout_target(
    config: Mapping[str, object] | None,
    sensor_state: Mapping[str, object] | None = None,
) -> AttemptStatus:
    """A ``soft_fail`` timeout skips the node; everything else fails.

    The operator's outcome is the source of truth, so a plugin that asks for
    soft_fail is honoured even when its node config has no such key.
    """
    if isinstance(sensor_state, Mapping) and sensor_state.get(ENGINE_SOFT_FAIL_KEY) is True:
        return AttemptStatus.SKIPPED
    if isinstance(config, Mapping) and config.get("soft_fail") is True:
        return AttemptStatus.SKIPPED
    return AttemptStatus.FAILED


def engine_state(
    operator_state: Mapping[str, object] | None,
    *,
    summary: str,
    round_no: int,
    soft_fail: bool = False,
    hide_wake: bool = False,
) -> dict:
    """Merge engine bookkeeping into the operator state and enforce the bound."""
    state = dict(operator_state or {})
    state[ENGINE_SUMMARY_KEY] = summary
    state[ENGINE_ROUND_KEY] = round_no
    state[ENGINE_SOFT_FAIL_KEY] = bool(soft_fail)
    if hide_wake:
        state[ENGINE_WAKE_HIDDEN_KEY] = True
    try:
        encoded = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError) as exc:
        raise SensorStateTooLarge("sensor_state is not JSON") from exc
    if len(encoded.encode("utf-8")) > MAX_SENSOR_STATE_BYTES:
        raise SensorStateTooLarge(
            f"sensor_state exceeds {MAX_SENSOR_STATE_BYTES} bytes"
        )
    return state


def log_round(
    log_path,
    *,
    previous_state: Mapping[str, object] | None,
    state: Mapping[str, object],
    wake_at: datetime,
    summary: str,
    hide_wake: bool = False,
) -> None:
    """Write a wait line only on the first round, a summary change, or N rounds."""
    previous_summary = (
        previous_state.get(ENGINE_SUMMARY_KEY)
        if isinstance(previous_state, Mapping)
        else None
    )
    round_no = int(state.get(ENGINE_ROUND_KEY) or 1)
    if round_no != 1 and previous_summary == summary and round_no % LOG_EVERY_ROUNDS:
        return
    suffix = f": {summary}" if summary else ""
    # A secret-derived target prints as ***: the UTC-normalised wake time can
    # differ textually from the secret while still revealing its value.
    next_check = "***" if hide_wake else wake_at.astimezone(timezone.utc).isoformat()
    append_log(
        log_path,
        f"rescheduled (round {round_no}){suffix}; next check at {next_check}",
        level="INFO",
    )


def park_running_attempt(
    *,
    attempt_id: int,
    identity: str,
    wake_at: datetime,
    operator_state: Mapping[str, object] | None,
    summary: str,
    log_path,
    soft_fail: bool = False,
) -> str:
    """Move one lease-owned running attempt to rescheduled and free its slot.

    Returns ``"parked"``, ``"cancelled"`` when the run ended while the poke was
    finishing, or ``"lost_lease"`` when another writer already owns the row.
    """
    moment = datetime.now(timezone.utc)
    wake = aware(wake_at) or moment
    previous_state: dict | None = None
    state: dict = {}
    round_no = 1
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        attempt = session.scalar(
            select(Attempt)
            .where(Attempt.id == attempt_id)
            .with_for_update(skip_locked=True)
        )
        if (
            attempt is None
            or attempt.read_only
            or attempt.status != AttemptStatus.RUNNING
            or attempt.lease_owner != identity
        ):
            tx.commit()
            return "lost_lease"
        run = session.get(Run, attempt.run_id)
        if run is None or run.status != RunStatus.RUNNING:
            tx.commit()
            return "cancelled"
        previous_state = dict(attempt.sensor_state or {})
        round_no = int(previous_state.get(ENGINE_ROUND_KEY) or 0) + 1
        try:
            state = engine_state(
                operator_state,
                summary=summary,
                round_no=round_no,
                soft_fail=soft_fail,
            )
        except SensorStateTooLarge:
            tx.commit()
            raise
        result = session.execute(
            update(Attempt)
            .where(
                Attempt.id == attempt.id,
                Attempt.read_only.is_(False),
                Attempt.status == AttemptStatus.RUNNING,
                Attempt.lease_owner == identity,
            )
            .values(
                status=AttemptStatus.RESCHEDULED,
                reschedule_at=wake,
                sensor_state=state,
                failure_cause=None,
                lease_owner=None,
                lease_expires_at=None,
                heartbeat_at=None,
                cancel_requested_at=None,
            )
        )
        if result.rowcount != 1:
            tx.rollback()
            return "lost_lease"
        # The parked attempt no longer owns an executable slot.
        session.execute(
            update(RuntimeCounter)
            .where(RuntimeCounter.id == RUNTIME_COUNTER_ID)
            .values(
                running_nodes=func.greatest(RuntimeCounter.running_nodes - 1, 0),
                updated_at=moment,
            )
        )
        session.execute(
            update(Run)
            .where(Run.id == run.id)
            .values(last_progress_at=moment)
        )
        tx.commit()
    log_round(
        log_path,
        previous_state=previous_state,
        state=state,
        wake_at=wake,
        summary=summary,
    )
    return "parked"


def park_control_attempt(
    session: Session,
    attempt: Attempt,
    run: Run,
    *,
    wake_at: datetime,
    operator_state: Mapping[str, object] | None,
    summary: str,
    log_path,
    first_started_at: datetime,
    soft_fail: bool = False,
    hide_wake: bool = False,
) -> bool:
    """Park a queued inline attempt (the Wait control node) inside a transaction."""
    moment = datetime.now(timezone.utc)
    wake = aware(wake_at) or moment
    previous_state = dict(attempt.sensor_state or {})
    round_no = int(previous_state.get(ENGINE_ROUND_KEY) or 0) + 1
    state = engine_state(
        operator_state,
        summary=summary,
        round_no=round_no,
        soft_fail=soft_fail,
        hide_wake=hide_wake,
    )
    result = session.execute(
        update(Attempt)
        .where(
            Attempt.id == attempt.id,
            Attempt.read_only.is_(False),
            Attempt.status == AttemptStatus.QUEUED,
        )
        .values(
            status=AttemptStatus.RESCHEDULED,
            reschedule_at=wake,
            sensor_state=state,
            first_started_at=first_started_at,
            started_at=func.coalesce(Attempt.started_at, first_started_at),
            error_summary=None,
            failure_cause=None,
        )
    )
    if result.rowcount != 1:
        return False
    session.execute(
        update(Run).where(Run.id == run.id).values(last_progress_at=moment)
    )
    log_round(
        log_path,
        previous_state=previous_state,
        state=state,
        wake_at=wake,
        summary=summary,
        hide_wake=hide_wake,
    )
    return True


def wake_due_reschedules(now: datetime | None = None, limit: int = 200) -> int:
    """Move due rescheduled attempts back to queued.

    A terminal run wins: its waiting attempts settle on the run's status
    instead of waking, so a cancel can never be undone by a timer.
    """
    moment = aware(now) or datetime.now(timezone.utc)
    woken = 0
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        rows = session.scalars(
            select(Attempt)
            .where(
                Attempt.status == AttemptStatus.RESCHEDULED,
                Attempt.read_only.is_(False),
                Attempt.reschedule_at.is_not(None),
                Attempt.reschedule_at <= moment,
            )
            .order_by(Attempt.reschedule_at.asc(), Attempt.id.asc())
            .limit(max(1, limit))
            .with_for_update(skip_locked=True)
        ).all()
        for attempt in rows:
            run = session.get(Run, attempt.run_id)
            if run is None:
                continue
            if run.status == RunStatus.RUNNING:
                wake_state = (
                    attempt.sensor_state
                    if isinstance(attempt.sensor_state, dict)
                    else {}
                )
                wake_values: dict[str, object] = {
                    "status": AttemptStatus.QUEUED,
                    "reschedule_at": None,
                    "started_at": func.coalesce(
                        Attempt.started_at, attempt.first_started_at
                    ),
                }
                if wake_state.get("kind") == "retry_backoff":
                    # The retry wait metadata is engine-only; the retried
                    # attempt starts with a clean operator sensor_state.
                    wake_values["sensor_state"] = None
                result = session.execute(
                    update(Attempt)
                    .where(
                        Attempt.id == attempt.id,
                        Attempt.read_only.is_(False),
                        Attempt.status == AttemptStatus.RESCHEDULED,
                    )
                    .values(**wake_values)
                )
                if result.rowcount == 1:
                    session.execute(
                        update(Run)
                        .where(Run.id == run.id)
                        .values(last_progress_at=moment)
                    )
                    state = (
                        attempt.sensor_state
                        if isinstance(attempt.sensor_state, dict)
                        else {}
                    )
                    round_no = int(state.get(ENGINE_ROUND_KEY) or 1)
                    # Same throttle as the reschedule line: first wake and then
                    # every N rounds, so a five-second sensor cannot write one
                    # identical line per wake all day.
                    if round_no == 1 or round_no % LOG_EVERY_ROUNDS == 0:
                        append_log(
                            attempt_log_file(run.dag_id, run.id, attempt.id),
                            "wake: continuing after reschedule",
                            level="INFO",
                        )
                    woken += 1
            else:
                session.execute(
                    update(Attempt)
                    .where(
                        Attempt.id == attempt.id,
                        Attempt.read_only.is_(False),
                        Attempt.status == AttemptStatus.RESCHEDULED,
                    )
                    .values(
                        status=AttemptStatus(status_value(run.status)),
                        reschedule_at=None,
                        sensor_state=None,
                        finished_at=moment,
                        error_summary=(
                            bounded_error_summary(status_value(run.status))
                            if status_value(run.status)
                            in {"failed", "cancelled"}
                            else None
                        ),
                    )
                )
        tx.commit()
    return woken


def expire_due_timeouts(now: datetime | None = None, limit: int = 200) -> int:
    """Fail or cancel rescheduled attempts whose original timeout has passed.

    This is a safety net for a wake that lands after the deadline: the normal
    slot path also checks ``first_started_at`` before spawning a child.
    """
    moment = aware(now) or datetime.now(timezone.utc)
    expired = 0
    with immediate_transaction(advisory_lock=False) as tx:
        session = tx.session
        rows = session.scalars(
            select(Attempt)
            .where(
                Attempt.status == AttemptStatus.RESCHEDULED,
                Attempt.read_only.is_(False),
            )
            .order_by(Attempt.id.asc())
            .limit(max(1, limit))
            .with_for_update(skip_locked=True)
        ).all()
        for attempt in rows:
            run = session.get(Run, attempt.run_id)
            if run is None or run.status != RunStatus.RUNNING:
                continue
            started = aware(attempt.first_started_at)
            if started is None:
                continue
            timeout = _attempt_timeout(session, run, attempt)
            if timeout is None or moment < started + timedelta(seconds=timeout):
                continue
            target = timeout_target(
                _node_config(session, run, attempt), attempt.sensor_state
            )
            message = (
                "wait timeout: deadline reached before the next wake"
                if target is AttemptStatus.FAILED
                else "wait timeout: soft_fail skipped the wait"
            )
            append_log(
                attempt_log_file(run.dag_id, run.id, attempt.id),
                message,
                level="ERROR" if target is AttemptStatus.FAILED else "INFO",
            )
            session.execute(
                update(Attempt)
                .where(
                    Attempt.id == attempt.id,
                    Attempt.read_only.is_(False),
                    Attempt.status == AttemptStatus.RESCHEDULED,
                )
                .values(
                    status=target,
                    reschedule_at=None,
                    sensor_state=None,
                    failure_cause="timeout",
                    finished_at=moment,
                    error_summary=(
                        bounded_error_summary(message)
                        if target is AttemptStatus.FAILED
                        else None
                    ),
                )
            )
            session.execute(
                update(Run)
                .where(Run.id == run.id)
                .values(last_progress_at=moment)
            )
            expired += 1
        tx.commit()
    return expired


def _node_config(session: Session, run: Run, attempt: Attempt) -> dict:
    from app.models.dag_version import DagVersion
    from app.services.graph import node_map

    version = session.get(DagVersion, run.dag_version_id)
    if version is None or attempt.node_id is None:
        return {}
    node = node_map(version.definition).get(attempt.node_id) or {}
    config = node.get("config")
    return config if isinstance(config, dict) else {}


def _attempt_timeout(session: Session, run: Run, attempt: Attempt) -> float | None:
    from app.services.timeouts import effective_timeout

    return effective_timeout(_node_config(session, run, attempt))


def utcnow_aware() -> datetime:
    return utcnow().replace(tzinfo=timezone.utc)
