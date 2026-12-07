from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Never

from sqlalchemy import and_, delete, func, or_, select
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app.config import get_settings
from app.database import get_session_factory, immediate_transaction
from app.models.attempt import Attempt
from app.models.connection_slot import SLOT_HELD, SLOT_WAITING, ConnectionSlot
from app.models.data_source import DataSource
from app.models.host import Host
from app.models.http_connection import HttpConnection
from app.models.smtp_connection import SmtpConnection
from app.models.run import Run, RunStatus
from app.services.connection_refs import ConnectionKind, GateTarget
from app.services.lifecycle import utcnow
from app.services.operators.catalog import BINDINGS
from app.services.operators.log_text import connection_wait_message

GATE_POLL_SECONDS = 1.0
_ACTIVE_WINDOW = timedelta(seconds=3 * GATE_POLL_SECONDS)


@dataclass(frozen=True)
class Seat:
    in_use: int
    limit: int


@dataclass(frozen=True)
class Busy:
    in_use: int
    limit: int


@dataclass(frozen=True)
class ConnectionWait:
    kind: ConnectionKind
    connection: str
    in_use: int
    limit: int

    @property
    def message(self) -> str:
        return connection_wait_message(self.connection, self.in_use, self.limit)

    def as_dict(self) -> dict[str, object]:
        return {
            "kind": self.kind,
            "connection": self.connection,
            "in_use": self.in_use,
            "limit": self.limit,
            "message": self.message,
        }


def target_for(node: dict, *, dry_run: bool) -> GateTarget | None:
    if dry_run:
        return None
    operator = node.get("operator")
    if not isinstance(operator, str):
        return None
    binding = BINDINGS.get(operator)
    if binding is None or binding.seat is None:
        return None
    config = node.get("config") if isinstance(node.get("config"), dict) else {}
    return binding.seat.resolve(config)


class RunGate:
    """Claim and release connection seats.

    The sequential executor creates one gate per run and releases its seats at
    the end. In node mode, several executable nodes of one run may hold a seat
    at the same time, so each slot creates a gate for its own attempt:
    ``RunGate(run_id, worker_id, attempt_id=...)``. A per-attempt gate only
    ever sweeps or closes its own row; it can never delete a sibling's seat.
    """

    def __init__(
        self,
        run_id: int,
        worker_id: str | None,
        attempt_id: int | None = None,
    ) -> None:
        self._run_id = run_id
        self._worker = worker_id or ""
        self._attempt_id = attempt_id

    def try_take(self, attempt_id: int, target: GateTarget) -> Seat | Busy:
        with immediate_transaction() as tx:
            session = tx.session
            now = utcnow()
            self._sweep(session, target)
            limit = _limit(session, target)
            in_use = _in_use(session, target)
            row = session.scalar(select(ConnectionSlot).where(ConnectionSlot.attempt_id == attempt_id))
            if row is not None and row.state == SLOT_HELD:
                tx.commit()
                return Seat(in_use=in_use, limit=limit)
            ahead = _ahead(session, target, before=row.id if row is not None else None, since=now - _ACTIVE_WINDOW)
            fits = in_use + ahead < limit
            if row is None:
                row = ConnectionSlot(
                    attempt_id=attempt_id,
                    run_id=self._run_id,
                    worker_id=self._worker,
                    connection_kind=target.kind,
                    connection_id=target.connection_id,
                    state=SLOT_WAITING,
                    polled_at=now,
                )
                session.add(row)
            row.polled_at = now
            if fits:
                row.state = SLOT_HELD
            session.flush()
            tx.commit()
        if fits:
            return Seat(in_use=in_use + 1, limit=limit)
        return Busy(in_use=in_use, limit=limit)

    def give_back(self, attempt_id: int) -> None:
        self._delete(ConnectionSlot.attempt_id == attempt_id)

    def close(self) -> None:
        if self._attempt_id is not None:
            self._delete(
                and_(
                    ConnectionSlot.attempt_id == self._attempt_id,
                    ConnectionSlot.run_id == self._run_id,
                )
            )
            return
        self._delete(ConnectionSlot.run_id == self._run_id)

    def _delete(self, condition: ColumnElement[bool]) -> None:
        with get_session_factory()() as session:
            session.execute(
                delete(ConnectionSlot)
                .where(condition, ConnectionSlot.worker_id == self._worker)
                .execution_options(synchronize_session=False)
            )
            session.commit()

    def _sweep(self, session: Session, target: GateTarget) -> None:
        if self._attempt_id is not None:
            # Per-attempt scope: remove only this attempt's dead row. Another
            # node of the same run owns its own row and must not be touched.
            condition = and_(
                ConnectionSlot.attempt_id == self._attempt_id,
                ConnectionSlot.run_id == self._run_id,
            )
        else:
            condition = or_(ConnectionSlot.run_id == self._run_id, _on(target))
        session.execute(
            delete(ConnectionSlot)
            .where(
                condition,
                ConnectionSlot.worker_id == self._worker,
                ConnectionSlot.id.not_in(_live_ids()),
            )
            .execution_options(synchronize_session=False)
        )


def sweep_dead_slots() -> int:
    """Delete seat rows that no live queued or running attempt can use.

    A worker killed mid-attempt can leave a slot behind. The old per-worker
    sweep only saw rows the same worker touched again, so a dead worker's row
    held a seat forever. Liveness is the attempt, not the worker, so every slot
    outside the live set is safe to remove.
    """
    with get_session_factory()() as session:
        result = session.execute(
            delete(ConnectionSlot)
            .where(ConnectionSlot.id.not_in(_live_ids()))
            .execution_options(synchronize_session=False)
        )
        session.commit()
        return result.rowcount or 0


def connection_waits(session: Session, run_id: int) -> Mapping[int, ConnectionWait]:
    rows = session.scalars(
        select(ConnectionSlot).where(
            ConnectionSlot.run_id == run_id,
            ConnectionSlot.state == SLOT_WAITING,
            ConnectionSlot.id.in_(_live_ids()),
        )
    ).all()
    waits: dict[int, ConnectionWait] = {}
    for row in rows:
        target = _target_of(session, row)
        if target is None:
            continue
        waits[row.attempt_id] = ConnectionWait(
            kind=target.kind,
            connection=target.name,
            in_use=_in_use(session, target),
            limit=_limit(session, target),
        )
    return waits


def _live_ids():
    """Seat rows that still belong to a live attempt.

    Node mode can run several attempts of one run on different workers, so the
    old ``Run.worker_id == ConnectionSlot.worker_id`` condition is wrong: the
    activation worker owns the run row, while the slot that holds the seat may
    be a different worker. Liveness is the attempt's own state.
    """
    return (
        select(ConnectionSlot.id)
        .join(Run, Run.id == ConnectionSlot.run_id)
        .join(Attempt, Attempt.id == ConnectionSlot.attempt_id)
        .where(
            Run.status == RunStatus.RUNNING,
            Attempt.read_only.is_(False),
            Attempt.status.in_((RunStatus.QUEUED, RunStatus.RUNNING)),
        )
    )


def _on(target: GateTarget) -> ColumnElement[bool]:
    return and_(
        ConnectionSlot.connection_kind == target.kind,
        ConnectionSlot.connection_id == target.connection_id,
    )


def _in_use(session: Session, target: GateTarget) -> int:
    return int(
        session.scalar(
            select(func.count())
            .select_from(ConnectionSlot)
            .where(_on(target), ConnectionSlot.state == SLOT_HELD, ConnectionSlot.id.in_(_live_ids()))
        )
        or 0
    )


def _ahead(session: Session, target: GateTarget, *, before: int | None, since: datetime) -> int:
    query = (
        select(func.count())
        .select_from(ConnectionSlot)
        .where(
            _on(target),
            ConnectionSlot.state == SLOT_WAITING,
            ConnectionSlot.polled_at >= since,
            ConnectionSlot.id.in_(_live_ids()),
        )
    )
    if before is not None:
        query = query.where(ConnectionSlot.id < before)
    return int(session.scalar(query) or 0)


def _limit(session: Session, target: GateTarget) -> int:
    match target.kind:
        case "data_source":
            row = session.get(DataSource, target.connection_id)
        case "host":
            row = session.get(Host, target.connection_id)
        case "http_connection":
            row = session.get(HttpConnection, target.connection_id)
        case "smtp_connection":
            row = session.get(SmtpConnection, target.connection_id)
        case _ as unexpected:
            _never: Never = unexpected
            raise AssertionError(_never)
    if row is not None and row.max_concurrency is not None:
        return row.max_concurrency
    return get_settings().connection_max_concurrency_default


def _target_of(session: Session, row: ConnectionSlot) -> GateTarget | None:
    match _kind(row.connection_kind):
        case "data_source":
            source = session.get(DataSource, row.connection_id)
            if source is None:
                return None
            return GateTarget(kind="data_source", connection_id=source.id, name=source.name)
        case "host":
            host = session.get(Host, row.connection_id)
            if host is None:
                return None
            return GateTarget(kind="host", connection_id=host.id, name=host.name)
        case "http_connection":
            connection = session.get(HttpConnection, row.connection_id)
            if connection is None:
                return None
            return GateTarget(
                kind="http_connection",
                connection_id=connection.id,
                name=connection.name,
            )
        case "smtp_connection":
            smtp = session.get(SmtpConnection, row.connection_id)
            if smtp is None:
                return None
            return GateTarget(kind="smtp_connection", connection_id=smtp.id, name=smtp.name)
        case _ as unexpected:
            _never: Never = unexpected
            raise AssertionError(_never)


def _kind(value: str) -> ConnectionKind:
    if value == "data_source":
        return "data_source"
    if value == "host":
        return "host"
    if value == "http_connection":
        return "http_connection"
    if value == "smtp_connection":
        return "smtp_connection"
    raise AssertionError(value)
