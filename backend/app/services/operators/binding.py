from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from app.database import get_session_factory
from app.services.connection_refs import GateTarget
from app.services.credentials import find_data_source, find_host, find_http_connection, find_smtp_connection
from app.services.operators.types import OperatorOutcome
from app.services.xcom import ExpandSite, TemplateScope

if TYPE_CHECKING:
    from app.services.cancel_watch import CancelWatch


@dataclass(frozen=True)
class AttemptCtx:
    operator: str
    run_id: int
    dag_id: int
    attempt_id: int
    node_id: str
    config: dict
    visible: dict
    log_path: Path
    cancel: CancelWatch
    # None means no deadline. Node mode lets the slot own the only clock.
    timeout_seconds: float | None
    run_dir: Path
    parents: set[str]
    typed: dict[str, dict[str, object]]
    outgoing: tuple[object, ...]
    # Direct downstream node ids, in definition order. ``outgoing`` keeps the
    # edge labels used by the comparison ``branch``; python_branch selects
    # these ids instead.
    downstream: tuple[str, ...] = ()


@dataclass(frozen=True)
class CheckEnv:
    parents: set[str]
    scope: TemplateScope
    outgoing: tuple[object, ...] = ()


class Seat:
    def resolve(self, config: Mapping[str, object]) -> GateTarget | None:
        raise NotImplementedError


@dataclass(frozen=True)
class DataSourceSeat(Seat):
    def resolve(self, config: Mapping[str, object]) -> GateTarget | None:
        ref = _connection_ref(config, "data_source")
        if ref is None:
            return None
        with get_session_factory()() as session:
            row = find_data_source(session, ref)
            if row is None:
                return None
            return GateTarget(kind="data_source", connection_id=row.id, name=row.name)


@dataclass(frozen=True)
class HostSeat(Seat):
    skip_without_command: bool = False

    def resolve(self, config: Mapping[str, object]) -> GateTarget | None:
        if self.skip_without_command:
            command = config.get("command")
            if not isinstance(command, str) or command.strip() == "":
                return None
        ref = _connection_ref(config, "host")
        if ref is None:
            return None
        with get_session_factory()() as session:
            row = find_host(session, ref)
            if row is None:
                return None
            return GateTarget(kind="host", connection_id=row.id, name=row.name)


@dataclass(frozen=True)
class HttpSeat(Seat):
    def resolve(self, config: Mapping[str, object]) -> GateTarget | None:
        ref = _connection_ref(config, "http_connection")
        if ref is None:
            return None
        with get_session_factory()() as session:
            row = find_http_connection(session, ref)
            if row is None:
                return None
            return GateTarget(kind="http_connection", connection_id=row.id, name=row.name)


@dataclass(frozen=True)
class SmtpSeat(Seat):
    def resolve(self, config: Mapping[str, object]) -> GateTarget | None:
        ref = _connection_ref(config, "smtp_connection")
        if ref is None:
            return None
        with get_session_factory()() as session:
            row = find_smtp_connection(session, ref)
            if row is None:
                return None
            return GateTarget(kind="smtp_connection", connection_id=row.id, name=row.name)


@dataclass(frozen=True)
class Operator:
    id: str
    expand: tuple[ExpandSite, ...]
    seat: Seat | None
    check: Callable[[dict, CheckEnv], str | None]
    run: Callable[[AttemptCtx], OperatorOutcome]


def text_field(config: Mapping[str, object], key: str) -> str:
    value = config.get(key)
    return value if isinstance(value, str) else ""


def _connection_ref(config: Mapping[str, object], key: str) -> str | int | None:
    ref = config.get(key)
    if isinstance(ref, bool) or not isinstance(ref, (str, int)):
        return None
    return ref
