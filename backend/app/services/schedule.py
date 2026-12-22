"""Published-task schedule: cron and/or a daily clock time.

A tick queues one formal run per due fire. The run is not a debug run or a
dry-run. The fire key is unique, so a repeated tick does not queue a second
run for the same occurrence. Debug and dry-run stay on their own paths.

The worker calls ``tick_schedules`` from its poll. There is no Celery job.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Literal, NewType
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.database import immediate_transaction
from app.errors import (
    ConcurrencyConflict,
    DagNotFound,
    FieldError,
    InputSchemaInvalid,
    InputsRejected,
    ScheduleRejected,
)
from app.models.dag import Dag
from app.models.schedule_fire import ScheduleFire
from app.services.audit_log import SCHEDULE_UPDATED, TRIGGER_REJECTED, append_audit
from app.services.cronexpr import CronError, CompiledCron, compile_cron, date_matches, normalize_cron
from app.services.lifecycle import utcnow
from app.services.system_settings import scheduler_maintenance
from app.services.trigger import is_formally_published, trigger_locked_run

logger = logging.getLogger("task_orchestrator.schedule")

SCHEDULER_ACTOR = "scheduler"
MAX_FIRES_PER_TICK = 32
MAX_FIRES_PER_LOCAL_DAY = 24 * 60 + 1
LATEST_FIRE_DAY_PAD = 2
CRON_INVALID = (
    "Cron expression is invalid. Use 5 fields: minute hour day-of-month month day-of-week."
)
TIMEZONE_INVALID = "Timezone is not a valid IANA name."
DAILY_INVALID = "Daily time must be HH:mm in 24-hour form."
ENABLED_INCOMPLETE = (
    "An enabled schedule needs a cron expression or a daily time, and a timezone."
)
TIMEZONE_REQUIRED = "A cron expression or daily time needs a timezone."
UNPUBLISHED = (
    "This task is unpublished. A schedule can be set only after a version is published."
)
START_FORMAT = "Start must be YYYY-MM-DDTHH:mm."
END_FORMAT = "End must be YYYY-MM-DDTHH:mm."
START_UNREAL = "Start is not a real local time in this timezone."
END_UNREAL = "End is not a real local time in this timezone."
END_BEFORE_START = "End is earlier than Start."
BOUNDS_NEED_ZONE = "Start and End need a timezone."
_BOUND_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$")

FireKind = Literal["cron", "daily"]
PREVIEW_CAP = 8
MacauLabel = NewType("MacauLabel", str)


@dataclass(frozen=True)
class ScheduleSpec:
    enabled: bool
    cron: str | None
    daily_time: str | None
    timezone: str | None
    catch_up: bool
    start: str | None
    end: str | None


@dataclass(frozen=True)
class Fire:
    key: str
    kind: FireKind
    scheduled_for: datetime


@dataclass(frozen=True)
class MacauPreview:
    runs: tuple[MacauLabel, ...]
    more: bool


def normalize_schedule(
    *,
    enabled: bool,
    cron: str | None,
    daily_time: str | None,
    timezone_name: str | None,
    catch_up: bool,
    start: str | None,
    end: str | None,
) -> ScheduleSpec:
    """Reject invalid cron, clock time, timezone, or bounds. Blank fields are cleared."""
    cron_text = _blank(cron)
    daily_text = _blank(daily_time)
    zone_text = _blank(timezone_name)
    start_text = _parse_bound(start, START_FORMAT)
    end_text = _parse_bound(end, END_FORMAT)
    if cron_text is not None:
        try:
            cron_text = normalize_cron(cron_text)
        except CronError:
            raise ScheduleRejected(CRON_INVALID) from None
    if daily_text is not None:
        daily_text = _require_daily(daily_text)
    if zone_text is not None:
        zone_text = _require_timezone(zone_text)
    if start_text is not None and end_text is not None and end_text < start_text:
        raise ScheduleRejected(END_BEFORE_START)
    if (start_text or end_text) and not zone_text and not (cron_text or daily_text):
        raise ScheduleRejected(BOUNDS_NEED_ZONE)
    if enabled and (not zone_text or not (cron_text or daily_text)):
        raise ScheduleRejected(ENABLED_INCOMPLETE)
    if (cron_text or daily_text) and not zone_text:
        raise ScheduleRejected(TIMEZONE_REQUIRED)
    if zone_text is not None:
        if start_text is not None:
            _require_real_local(start_text, zone_text, START_UNREAL)
        if end_text is not None:
            _require_real_local(end_text, zone_text, END_UNREAL)
    return ScheduleSpec(
        enabled=enabled,
        cron=cron_text,
        daily_time=daily_text,
        timezone=zone_text,
        catch_up=catch_up,
        start=start_text,
        end=end_text,
    )


def preview_schedule(
    *,
    enabled: bool,
    cron: str | None,
    daily_time: str | None,
    timezone_name: str | None,
    catch_up: bool,
    start: str | None,
    end: str | None,
    now: datetime | None = None,
) -> dict:
    """Validate without writing. ``next_run_at`` is set only when enabled."""
    spec = normalize_schedule(
        enabled=enabled,
        cron=cron,
        daily_time=daily_time,
        timezone_name=timezone_name,
        catch_up=catch_up,
        start=start,
        end=end,
    )
    moment = _naive_utc(now) if now is not None else utcnow()
    return {
        "valid": True,
        "enabled": spec.enabled,
        "cron": spec.cron,
        "daily_time": spec.daily_time,
        "timezone": spec.timezone,
        "catch_up": spec.catch_up,
        "start": spec.start,
        "end": spec.end,
        "next_run_at": _next_iso(spec, moment) if spec.enabled else None,
    }


def read_schedule(session: Session, dag: Dag, *, published: bool, now: datetime | None = None) -> dict:
    moment = _naive_utc(now) if now is not None else utcnow()
    document = _payload(dag, published=published, now=moment)
    if not (bool(dag.schedule_enabled) and published and bool(dag.is_enabled)):
        return document
    preview = _macau_preview(_spec(dag), _cursor(dag, moment))
    return {
        **document,
        "macau_preview": {
            "runs": [str(label) for label in preview.runs],
            "more": preview.more,
        },
    }


def _macau_label(moment: datetime, zone_name: str) -> MacauLabel:
    local = moment.replace(tzinfo=timezone.utc).astimezone(ZoneInfo(zone_name))
    return MacauLabel(f"{local:%Y-%m-%d %H:%M} {zone_name}")


def _first_fire_of_kind(
    spec: ScheduleSpec,
    after: datetime,
    horizon: datetime,
    kind: FireKind,
) -> Fire | None:
    if kind == "cron":
        narrowed = ScheduleSpec(
            enabled=spec.enabled,
            cron=spec.cron,
            daily_time=None,
            timezone=spec.timezone,
            catch_up=spec.catch_up,
            start=spec.start,
            end=spec.end,
        )
    elif kind == "daily":
        narrowed = ScheduleSpec(
            enabled=spec.enabled,
            cron=None,
            daily_time=spec.daily_time,
            timezone=spec.timezone,
            catch_up=spec.catch_up,
            start=spec.start,
            end=spec.end,
        )
    else:
        raise AssertionError(kind)
    found = due_fires(narrowed, 0, after, horizon, 1)
    if not found:
        return None
    return found[0]


def _macau_preview(spec: ScheduleSpec, after: datetime) -> MacauPreview:
    try:
        horizon = after + timedelta(days=366)
        both = spec.cron is not None and spec.daily_time is not None
        if not both:
            found = due_fires(spec, 0, after, horizon, 1)
            return MacauPreview(
                tuple(_macau_label(fire.scheduled_for, spec.timezone or "") for fire in found),
                False,
            )
        scanned = due_fires(spec, 0, after, horizon, MAX_FIRES_PER_LOCAL_DAY)
        if not scanned:
            return MacauPreview((), False)
        zone = ZoneInfo(spec.timezone or "")
        day = _schedule_date(scanned[0].scheduled_for, zone)
        on_day = [fire for fire in scanned if _schedule_date(fire.scheduled_for, zone) == day]
        ordered = list(on_day)
        present = {fire.kind for fire in on_day}
        kinds: tuple[FireKind, ...] = ("cron", "daily")
        for kind in kinds:
            if kind in present:
                continue
            missing = _first_fire_of_kind(spec, after, horizon, kind)
            if missing is not None:
                ordered.append(missing)
        chosen, more = _cap_preview(ordered)
        return MacauPreview(
            tuple(_macau_label(fire.scheduled_for, spec.timezone or "") for fire in chosen),
            more,
        )
    except (CronError, ZoneInfoNotFoundError):
        return MacauPreview((), False)


def _cap_preview(ordered: list[Fire]) -> tuple[list[Fire], bool]:
    anchors: list[Fire] = []
    seen: set[FireKind] = set()
    for fire in ordered:
        if fire.kind in seen:
            continue
        seen.add(fire.kind)
        anchors.append(fire)
    anchor_keys = {fire.key for fire in anchors}
    room = max(PREVIEW_CAP - len(anchors), 0)
    chosen: list[Fire] = []
    extras = 0
    for fire in ordered:
        if fire.key in anchor_keys:
            chosen.append(fire)
            continue
        if extras < room:
            chosen.append(fire)
            extras += 1
    return chosen, len(chosen) < len(ordered)


def _schedule_date(moment: datetime, zone: ZoneInfo) -> date:
    return moment.replace(tzinfo=timezone.utc).astimezone(zone).date()


def summarize_schedule(dag: Dag, *, published: bool, now: datetime | None = None) -> dict:
    """List fields. Enabled is false until the task is published."""
    moment = _naive_utc(now) if now is not None else utcnow()
    stored = _spec(dag)
    active = bool(dag.schedule_enabled) and published and bool(dag.is_enabled)
    return {
        "schedule_enabled": active,
        "schedule_timezone": dag.schedule_timezone if active else None,
        "schedule_next_run_at": _next_iso(stored, _cursor(dag, moment)) if active else None,
    }


def _keeps_cursor(stored: ScheduleSpec, incoming: ScheduleSpec) -> bool:
    timetable_same = (
        stored.enabled == incoming.enabled
        and stored.cron == incoming.cron
        and stored.daily_time == incoming.daily_time
        and stored.timezone == incoming.timezone
        and stored.start == incoming.start
        and stored.end == incoming.end
    )
    return timetable_same and stored.catch_up != incoming.catch_up


def save_schedule(
    *,
    dag_id: int,
    actor: str,
    enabled: bool,
    cron: str | None,
    daily_time: str | None,
    timezone_name: str | None,
    catch_up: bool,
    start: str | None,
    end: str | None,
) -> dict:
    spec = normalize_schedule(
        enabled=enabled,
        cron=cron,
        daily_time=daily_time,
        timezone_name=timezone_name,
        catch_up=catch_up,
        start=start,
        end=end,
    )
    with immediate_transaction() as tx:
        session = tx.session
        dag = session.get(Dag, dag_id)
        if dag is None:
            raise DagNotFound(dag_id)
        published = is_published_dag(session, dag_id)
        if not published:
            raise ScheduleRejected(UNPUBLISHED)
        stored = _spec(dag)
        moment = utcnow()
        dag.schedule_enabled = bool(spec.enabled)
        dag.schedule_cron = spec.cron
        dag.schedule_daily_time = spec.daily_time
        dag.schedule_timezone = spec.timezone
        dag.schedule_catch_up = bool(spec.catch_up)
        dag.schedule_start = spec.start
        dag.schedule_end = spec.end
        dag.schedule_updated_at = moment
        if not _keeps_cursor(stored, spec):
            dag.schedule_cursor = moment
            session.execute(
                delete(ScheduleFire).where(
                    ScheduleFire.dag_id == dag.id,
                    ScheduleFire.run_id.is_(None),
                )
            )
        session.flush()
        append_audit(
            session,
            actor=actor,
            action=SCHEDULE_UPDATED,
            resource_type="dag",
            resource_id=str(dag.id),
            detail={
                "enabled": spec.enabled,
                "cron": spec.cron,
                "daily_time": spec.daily_time,
                "timezone": spec.timezone,
                "catch_up": spec.catch_up,
                "start": spec.start,
                "end": spec.end,
            },
        )
        payload = _payload(dag, published=True, now=moment)
        tx.commit()
        return payload


def tick_schedules(now: datetime | None = None) -> dict:
    """Queue formal runs that are due. Safe to call again for the same minute."""
    moment = _naive_utc(now) if now is not None else utcnow()
    created: list[int] = []
    with immediate_transaction() as tx:
        session = tx.session
        # Maintenance pause stops only scheduled fires. Manual triggers and
        # runs that are already in progress stay on their own paths.
        if scheduler_maintenance(session)["paused"]:
            return {"created_run_ids": []}
        dags = session.scalars(
            select(Dag).where(
                Dag.schedule_enabled.is_(True),
                Dag.is_enabled.is_(True),
            )
        ).all()
        for dag in dags:
            try:
                with session.begin_nested():
                    created.extend(_tick_dag(session, dag, moment))
            except Exception:
                logger.exception("schedule tick failed for dag %s", dag.id)
        tx.commit()
    if created:
        logger.info("scheduled runs created: %s", created)
    return {"created_run_ids": created}


def clear_pending_schedule_fires(session: Session, dag_id: int) -> None:
    """Drop unclaimed fires so a paused schedule never replays them."""
    session.execute(
        delete(ScheduleFire).where(
            ScheduleFire.dag_id == dag_id,
            ScheduleFire.run_id.is_(None),
        )
    )


def advance_cursor_for_reenable(session: Session, dag: Dag) -> bool:
    """Skip missed windows when a disabled task is switched back on.

    Pending unclaimed fires are always cleared. When the saved schedule is
    enabled, the cursor moves to now so re-enabling never catches up windows
    that passed while the task was disabled. Returns whether the cursor moved.
    """
    clear_pending_schedule_fires(session, dag.id)
    if not dag.schedule_enabled:
        return False
    dag.schedule_cursor = utcnow()
    return True


def advance_schedule_cursors(session: Session, moment: datetime | None = None) -> int:
    """Move every enabled schedule's cursor to ``moment`` and return the count.

    Maintenance resume calls this with skip-missed enabled so windows that
    passed during the pause cannot be backfilled as catch-up runs. Disabled
    schedules keep their cursor untouched. Pending unclaimed fire rows
    (``run_id IS NULL``) already due before ``moment`` on enabled schedules are
    deleted in the same transaction, so a pre-pause concurrency-blocked window
    cannot fire once on resume.
    """
    at = _naive_utc(moment) if moment is not None else utcnow()
    result = session.execute(
        update(Dag)
        .where(Dag.schedule_enabled.is_(True))
        .values(schedule_cursor=at)
    )
    enabled_dags = select(Dag.id).where(Dag.schedule_enabled.is_(True))
    session.execute(
        delete(ScheduleFire).where(
            ScheduleFire.dag_id.in_(enabled_dags),
            ScheduleFire.run_id.is_(None),
            ScheduleFire.scheduled_for < at,
        )
    )
    session.flush()
    return int(result.rowcount or 0)


def is_published_dag(session: Session, dag_id: int) -> bool:
    return is_formally_published(session, dag_id)


def _tick_dag(session: Session, dag: Dag, moment: datetime) -> list[int]:
    if not dag.is_enabled:
        return []
    if not is_published_dag(session, dag.id):
        dag.schedule_cursor = moment
        return []
    start = dag.schedule_cursor or dag.schedule_updated_at
    if start is None:
        dag.schedule_cursor = moment
        return []
    spec = _spec(dag)
    if not spec.timezone or not (spec.cron or spec.daily_time):
        dag.schedule_cursor = moment
        return []
    created: list[int] = []
    blocked_rows = session.scalars(
        select(ScheduleFire)
        .where(
            ScheduleFire.dag_id == dag.id,
            ScheduleFire.run_id.is_(None),
            ScheduleFire.scheduled_for <= moment,
        )
        .order_by(ScheduleFire.scheduled_for.asc(), ScheduleFire.id.asc())
    ).all()
    for row in blocked_rows:
        outcome, run_id = _attempt(session, dag, row.fire_key, row, fire=None, audit_conflict=False)
        if outcome == "blocked":
            return created
        if outcome == "created" and run_id is not None:
            created.append(run_id)
    if spec.catch_up:
        fires = due_fires(spec, dag.id, start, moment, MAX_FIRES_PER_TICK)
    else:
        fires = _latest_due_fires(spec, dag.id, start, moment)
    last_handled: datetime | None = None
    for fire in fires:
        existing = session.scalar(select(ScheduleFire).where(ScheduleFire.fire_key == fire.key))
        if existing is not None and existing.run_id is not None:
            last_handled = fire.scheduled_for
            continue
        outcome, run_id = _attempt(
            session,
            dag,
            fire.key,
            existing,
            fire=fire,
            audit_conflict=existing is None,
        )
        if outcome == "blocked":
            if spec.catch_up:
                # Leave the cursor behind this fire so a twin at the same minute
                # is still due after the blocked row succeeds.
                return created
            continue
        if outcome == "created" and run_id is not None:
            created.append(run_id)
        last_handled = fire.scheduled_for
    if not spec.catch_up:
        # The null run_id row still retries, and skipped times must not revive.
        dag.schedule_cursor = moment
    elif len(fires) >= MAX_FIRES_PER_TICK and last_handled is not None:
        dag.schedule_cursor = last_handled
    else:
        dag.schedule_cursor = moment
    return created


def _attempt(
    session: Session,
    dag: Dag,
    fire_key: str,
    existing: ScheduleFire | None,
    *,
    fire: Fire | None,
    audit_conflict: bool,
) -> tuple[Literal["created", "blocked", "exists", "rejected"], int | None]:
    try:
        with session.begin_nested():
            try:
                payload = trigger_locked_run(
                    session,
                    dag.id,
                    SCHEDULER_ACTOR,
                    scheduled=True,
                    schedule_fire_key=fire_key,
                    scheduled_for=(
                        existing.scheduled_for
                        if existing is not None
                        else (fire.scheduled_for if fire is not None else None)
                    ),
                    audit_conflict=audit_conflict,
                    inputs=None,
                )
            except ConcurrencyConflict:
                if existing is None and fire is not None:
                    session.add(_fire_row(dag.id, fire, run_id=None))
                    session.flush()
                return "blocked", None
            except InputsRejected as exc:
                _consume_rejected_fire(
                    session,
                    dag,
                    fire_key,
                    existing,
                    reason="inputs_invalid",
                    errors=exc.errors,
                )
                return "rejected", None
            except InputSchemaInvalid as exc:
                _consume_rejected_fire(
                    session,
                    dag,
                    fire_key,
                    existing,
                    reason="input_schema_invalid",
                    errors=None,
                    message=str(exc),
                )
                return "rejected", None
            run_id = int(payload["id"])
            if existing is None:
                if fire is None:
                    return "exists", None
                session.add(_fire_row(dag.id, fire, run_id=run_id))
            else:
                existing.run_id = run_id
            session.flush()
            return "created", run_id
    except IntegrityError:
        return "exists", None


def _consume_rejected_fire(
    session: Session,
    dag: Dag,
    fire_key: str,
    existing: ScheduleFire | None,
    *,
    reason: str,
    errors: list[FieldError] | None,
    message: str | None = None,
) -> None:
    detail: dict[str, object] = {
        "reason": reason,
        "scheduled": True,
        "fire_key": fire_key,
    }
    if errors is not None:
        detail["errors"] = [{"field": error.field, "code": error.code} for error in errors]
    if message is not None:
        detail["message"] = message
    append_audit(
        session,
        actor=SCHEDULER_ACTOR,
        action=TRIGGER_REJECTED,
        resource_type="dag",
        resource_id=str(dag.id),
        detail=detail,
    )
    if existing is not None:
        session.delete(existing)
        session.flush()


def _fire_row(dag_id: int, fire: Fire, *, run_id: int | None) -> ScheduleFire:
    return ScheduleFire(
        dag_id=dag_id,
        fire_key=fire.key,
        kind=fire.kind,
        scheduled_for=fire.scheduled_for,
        run_id=run_id,
        created_at=utcnow(),
    )


def _local_day_span(
    start_exclusive: datetime,
    end_inclusive: datetime,
    tz: ZoneInfo,
) -> tuple[date, date]:
    start_day = start_exclusive.replace(tzinfo=timezone.utc).astimezone(tz).date() - timedelta(days=1)
    end_day = end_inclusive.replace(tzinfo=timezone.utc).astimezone(tz).date() + timedelta(days=1)
    return start_day, end_day


def due_fires(
    spec: ScheduleSpec,
    dag_id: int,
    start_exclusive: datetime,
    end_inclusive: datetime,
    limit: int,
) -> list[Fire]:
    if limit <= 0 or not spec.timezone or not (spec.cron or spec.daily_time):
        return []
    tz = ZoneInfo(spec.timezone)
    bounds = _resolved_bounds(spec, tz)
    if bounds is None:
        return []
    bound_start, bound_end = bounds
    compiled = compile_cron(spec.cron) if spec.cron else None
    start_day, end_day = _local_day_span(start_exclusive, end_inclusive, tz)
    fires: list[Fire] = []
    day = start_day
    while day <= end_day and len(fires) < limit:
        fires.extend(
            _fires_on_day(
                day,
                compiled,
                spec.daily_time,
                tz,
                dag_id,
                start_exclusive,
                end_inclusive,
                limit - len(fires),
                bound_start,
                bound_end,
            )
        )
        day += timedelta(days=1)
    return fires[:limit]


def _latest_due_fires(
    spec: ScheduleSpec,
    dag_id: int,
    start_exclusive: datetime,
    end_inclusive: datetime,
) -> list[Fire]:
    if not spec.timezone or not (spec.cron or spec.daily_time):
        return []
    if end_inclusive <= start_exclusive:
        return []
    tz = ZoneInfo(spec.timezone)
    bounds = _resolved_bounds(spec, tz)
    if bounds is None:
        return []
    bound_start, bound_end = bounds
    compiled = compile_cron(spec.cron) if spec.cron else None
    start_day, end_day = _local_day_span(start_exclusive, end_inclusive, tz)
    winners: list[Fire] = []
    day = end_day
    while day >= start_day:
        found = _fires_on_day(
            day,
            compiled,
            spec.daily_time,
            tz,
            dag_id,
            start_exclusive,
            end_inclusive,
            MAX_FIRES_PER_LOCAL_DAY,
            bound_start,
            bound_end,
        )
        if found:
            latest = max(fire.scheduled_for for fire in found)
            matched = [fire for fire in found if fire.scheduled_for == latest]
            if not winners or latest > winners[0].scheduled_for:
                winners = matched
            elif latest == winners[0].scheduled_for:
                winners.extend(matched)
        if winners:
            winner_day = winners[0].scheduled_for.replace(tzinfo=timezone.utc).astimezone(tz).date()
            if day <= winner_day - timedelta(days=LATEST_FIRE_DAY_PAD):
                break
        day -= timedelta(days=1)
    return winners


def next_fire_after(spec: ScheduleSpec, after: datetime) -> datetime | None:
    if not spec.timezone or not (spec.cron or spec.daily_time):
        return None
    horizon = after + timedelta(days=366)
    found = due_fires(spec, 0, after, horizon, 1)
    if not found:
        return None
    return found[0].scheduled_for


def _fires_on_day(
    day: date,
    compiled: CompiledCron | None,
    daily_time: str | None,
    tz: ZoneInfo,
    dag_id: int,
    start_exclusive: datetime,
    end_inclusive: datetime,
    limit: int,
    bound_start: datetime | None,
    bound_end: datetime | None,
) -> list[Fire]:
    slots: list[tuple[FireKind, int, int]] = []
    if (
        compiled is not None
        and day.month in compiled.months
        and date_matches(compiled, day)
    ):
        for hour in sorted(compiled.hours):
            for minute in sorted(compiled.minutes):
                slots.append(("cron", hour, minute))
    if daily_time is not None:
        hour, minute = _split_hhmm(daily_time)
        slots.append(("daily", hour, minute))
    slots.sort(key=lambda item: (item[1], item[2], 0 if item[0] == "cron" else 1))
    found: list[Fire] = []
    for kind, hour, minute in slots:
        utc = _wall_to_utc(day, hour, minute, tz)
        if utc is None or not (start_exclusive < utc <= end_inclusive):
            continue
        if bound_start is not None and utc < bound_start:
            continue
        if bound_end is not None and utc > bound_end:
            continue
        found.append(
            Fire(key=_fire_key(dag_id, kind, utc), kind=kind, scheduled_for=utc)
        )
        if len(found) >= limit:
            break
    return found


def _wall_to_utc(day: date, hour: int, minute: int, tz: ZoneInfo) -> datetime | None:
    local = datetime(day.year, day.month, day.day, hour, minute, tzinfo=tz)
    utc = local.astimezone(timezone.utc)
    back = utc.astimezone(tz)
    if (back.year, back.month, back.day, back.hour, back.minute) != (
        day.year,
        day.month,
        day.day,
        hour,
        minute,
    ):
        return None
    return utc.replace(tzinfo=None, second=0, microsecond=0)


def _fire_key(dag_id: int, kind: FireKind, utc: datetime) -> str:
    stamp = utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    return f"{dag_id}:{kind}:{stamp}"


def _payload(dag: Dag, *, published: bool, now: datetime) -> dict:
    spec = _spec(dag)
    active = bool(dag.schedule_enabled) and published and bool(dag.is_enabled)
    return {
        "dag_id": dag.id,
        "enabled": bool(dag.schedule_enabled),
        "cron": dag.schedule_cron,
        "daily_time": dag.schedule_daily_time,
        "timezone": dag.schedule_timezone,
        "catch_up": spec.catch_up,
        "start": spec.start,
        "end": spec.end,
        "next_run_at": _next_iso(spec, _cursor(dag, now)) if active else None,
        "updated_at": _iso(dag.schedule_updated_at),
    }


def _next_iso(spec: ScheduleSpec, after: datetime) -> str | None:
    if not spec.timezone:
        return None
    try:
        nxt = next_fire_after(spec, after)
    except (CronError, ZoneInfoNotFoundError):
        return None
    if nxt is None:
        return None
    local = nxt.replace(tzinfo=timezone.utc).astimezone(ZoneInfo(spec.timezone))
    return local.isoformat(timespec="seconds")


def _cursor(dag: Dag, now: datetime) -> datetime:
    return dag.schedule_cursor or dag.schedule_updated_at or now


def _spec(dag: Dag) -> ScheduleSpec:
    return ScheduleSpec(
        enabled=bool(dag.schedule_enabled),
        cron=dag.schedule_cron,
        daily_time=dag.schedule_daily_time,
        timezone=dag.schedule_timezone,
        catch_up=bool(dag.schedule_catch_up),
        start=dag.schedule_start,
        end=dag.schedule_end,
    )


def _parse_bound(value: str | None, invalid: str) -> str | None:
    text = _blank(value)
    if text is None:
        return None
    match = _BOUND_RE.fullmatch(text)
    if match is None:
        raise ScheduleRejected(invalid)
    year_text, month_text, day_text, hour_text, minute_text, _second = match.groups()
    try:
        parsed = datetime(
            int(year_text),
            int(month_text),
            int(day_text),
            int(hour_text),
            int(minute_text),
        )
    except ValueError:
        raise ScheduleRejected(invalid) from None
    return f"{parsed:%Y-%m-%dT%H:%M}"


def _require_real_local(value: str, zone_name: str, invalid: str) -> None:
    if _bound_utc(value, ZoneInfo(zone_name)) is None:
        raise ScheduleRejected(invalid)


def _resolved_bounds(
    spec: ScheduleSpec, tz: ZoneInfo
) -> tuple[datetime | None, datetime | None] | None:
    start_utc = _bound_utc(spec.start, tz)
    end_utc = _bound_utc(spec.end, tz)
    if spec.start is not None and start_utc is None:
        return None
    if spec.end is not None and end_utc is None:
        return None
    return start_utc, end_utc


def _bound_utc(value: str | None, tz: ZoneInfo) -> datetime | None:
    if value is None or len(value) != 16 or value[10] != "T" or value[13] != ":":
        return None
    try:
        day = date(int(value[0:4]), int(value[5:7]), int(value[8:10]))
        hour = int(value[11:13])
        minute = int(value[14:16])
        return _wall_to_utc(day, hour, minute, tz)
    except ValueError:
        return None


def _require_daily(value: str) -> str:
    hour_text, separator, minute_text = value.partition(":")
    if separator != ":" or len(hour_text) != 2 or len(minute_text) != 2:
        raise ScheduleRejected(DAILY_INVALID)
    if not hour_text.isdigit() or not minute_text.isdigit():
        raise ScheduleRejected(DAILY_INVALID)
    hour = int(hour_text)
    minute = int(minute_text)
    if hour > 23 or minute > 59:
        raise ScheduleRejected(DAILY_INVALID)
    return f"{hour:02d}:{minute:02d}"


def _require_timezone(value: str) -> str:
    if value.casefold() == "localtime":
        raise ScheduleRejected(TIMEZONE_INVALID)
    try:
        ZoneInfo(value)
    except ZoneInfoNotFoundError:
        raise ScheduleRejected(TIMEZONE_INVALID) from None
    return value


def _split_hhmm(value: str) -> tuple[int, int]:
    hour_text, _, minute_text = value.partition(":")
    return int(hour_text), int(minute_text)


def _blank(value: str | None) -> str | None:
    if value is None:
        return None
    stripped = value.strip()
    return stripped or None


def _naive_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.isoformat()
