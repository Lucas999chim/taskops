"""Per-connection seat limit for operators that open a real Data Source or Host.

``target_for`` is the one place that decides who counts: ``sql_execute`` with a
resolvable Data Source, and ``ssh`` with a resolvable Host and a non-blank raw
command. Dry-runs, connectivity probes, and queued runs never reach this
module. Debug and try-run count like formal runs.

``RunGate.try_take`` never blocks. It grants a seat when the live held count
plus the live waiters ahead of this attempt is below the limit. A waiter is
ahead only while it keeps polling, so a run busy on a sibling node does not
idle a free seat. It keeps its row id and returns to its place when it polls
again. Parking and polling belong to ``app.services.execution``.

Every decision is one ``BEGIN IMMEDIATE``. This module never writes ``runs``
or ``heartbeat_at``.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta

from sqlalchemy import and_, delete, func, or_, select
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app.config import get_settings
from app.database import get_session_factory, immediate_transaction
from app.models.attempt import Attempt
from app.models.connection_slot import SLOT_HELD, SLOT_WAITING, ConnectionSlot
from app.models.data_source import DataSource
from app.models.host import Host
from app.models.run import Run, RunStatus
from app.services.connection_refs import ConnectionKind
from app.services.credentials import find_data_source, find_host
from app.services.lifecycle import utcnow
from app.services.operators.log_text import connection_wait_message

GATE_POLL_SECONDS = 1.0
_ACTIVE_WINDOW = timedelta(seconds=3 * GATE_POLL_SECONDS)


@dataclass(frozen=True)
class GateTarget:
    kind: ConnectionKind
    connection_id: int
    name: str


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
    """The seat this node needs, or None when it does not count."""
    if dry_run:
        return None
    config = node.get("config") if isinstance(node.get("config"), dict) else {}
    match node.get("operator"):
        case "sql_execute":
            kind: ConnectionKind = "data_source"
            ref = config.get("data_source")
        case "ssh":
            command = config.get("command")
            if not isinstance(command, str) or command.strip() == "":
                return None
            kind = "host"
            ref = config.get("host")
        case _:
            return None
    if isinstance(ref, bool) or not isinstance(ref, (str, int)):
        return None
    with get_session_factory()() as session:
        row = find_data_source(session, ref) if kind == "data_source" else find_host(session, ref)
        if row is None:
            return None
        return GateTarget(kind=kind, connection_id=row.id, name=row.name)


class RunGate:
    """Every seat row one executing run creates. Bound to (run_id, worker_id)."""

    def __init__(self, run_id: int, worker_id: str | None) -> None:
        self._run_id = run_id
        self._worker = worker_id or ""

    def try_take(self, attempt_id: int, target: GateTarget) -> Seat | Busy:
        """Take a seat for this attempt, or record it as waiting. Idempotent per attempt."""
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
        """Free this attempt's row. Idempotent. Never touches another worker's row."""
        self._delete(ConnectionSlot.attempt_id == attempt_id)

    def close(self) -> None:
        """Free every row this run created under this worker. Idempotent."""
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
        """Drop non-live rows of this run and of this connection, such as a dead owner's rows."""
        session.execute(
            delete(ConnectionSlot)
            .where(
                or_(ConnectionSlot.run_id == self._run_id, _on(target)),
                ConnectionSlot.id.not_in(_live_ids()),
            )
            .execution_options(synchronize_session=False)
        )


def connection_waits(session: Session, run_id: int) -> Mapping[int, ConnectionWait]:
    """Live waiting rows of one run, keyed by attempt id, with occupancy read now."""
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
    return (
        select(ConnectionSlot.id)
        .join(Run, Run.id == ConnectionSlot.run_id)
        .join(Attempt, Attempt.id == ConnectionSlot.attempt_id)
        .where(
            Run.status == RunStatus.RUNNING,
            func.coalesce(Run.worker_id, "") == ConnectionSlot.worker_id,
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
    row = session.get(DataSource if target.kind == "data_source" else Host, target.connection_id)
    if row is not None and row.max_concurrency is not None:
        return row.max_concurrency
    return get_settings().connection_max_concurrency_default


def _target_of(session: Session, row: ConnectionSlot) -> GateTarget | None:
    match row.connection_kind:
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
        case _:
            return None
