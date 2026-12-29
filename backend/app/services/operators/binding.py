from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING

from app.database import get_session_factory
from app.services.connection_refs import CONNECTION_KINDS, GateTarget
from app.services.credentials import find_data_source, find_host, find_http_connection, find_smtp_connection
from app.services.operators.types import OperatorOutcome
from app.services.xcom import ExpandSite, TemplateScope

if TYPE_CHECKING:
    from app.services.cancel_watch import CancelWatch


PARAM_TYPES = ("string", "text", "number", "boolean", "select", "connection")


@dataclass(frozen=True)
class ParamSpec:
    """One manifest parameter of a custom operator.

    ``templateable`` controls whether the value is rendered through the normal
    ``{{ ... }}`` pass. ``string`` and ``text`` default to true, every other
    type defaults to false. A ``connection`` parameter is never templateable:
    its value must stay a fixed name or id so team scope can resolve it.
    """

    name: str
    label: str
    type: str = "string"
    required: bool = False
    default: object | None = None
    options: tuple[object, ...] = ()
    connection_kind: str | None = None
    templateable: bool = False
    description: str = ""

    def as_dict(self) -> dict[str, object]:
        return {
            "name": self.name,
            "label": self.label,
            "type": self.type,
            "required": self.required,
            "default": self.default,
            "options": list(self.options),
            "connection_kind": self.connection_kind,
            "templateable": self.templateable,
            "description": self.description,
        }


_FINDERS = {
    "data_source": find_data_source,
    "host": find_host,
    "http_connection": find_http_connection,
    "smtp_connection": find_smtp_connection,
}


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
    # Node retry history. ``attempt`` is 1 for the first try, 2 after one
    # retry. ``attempt_number`` stays the Clear generation (unchanged here).
    attempt: int = 1
    retry_index: int = 0
    # Reschedule support. ``sensor_state`` is the state a previous wake stored;
    # ``node_mode`` operators poke once and return reschedule. ``preview`` is a
    # debug/try run: one poke is allowed and a reschedule ends with a hint.
    sensor_state: dict = field(default_factory=dict)
    node_mode: bool = False
    preview: bool = False
    first_started_at: datetime | None = None
    run_scheduled_for: datetime | None = None
    run_created_at: datetime | None = None
    # The run's triggering identity and schedule flag let a cross-task sensor
    # re-check the target ACL at execution time.
    run_triggered_by: str | None = None
    run_scheduled: bool = False
    # Liveness-checked team scope for connections resolved by this node:
    # None is unrestricted (admin/scheduled), otherwise only Global rows or
    # rows scoped to one of these team ids may be used.
    allowed_connection_team_ids: frozenset[int] | None = None
    # Task-local variables from definition.variables. The Python SDK broker
    # checks these first, before Team and Global centralized Variables.
    local_variables: Mapping[str, str] = field(default_factory=dict)
    # Built-in date and run context macros, injected into TASKOPS_CONTEXT_JSON
    # for Python-flavored operators and plugins.
    macros: Mapping[str, str] = field(default_factory=dict)
    # Display label of the running node, recorded as the artifact producer.
    node_name: str = ""


@dataclass(frozen=True)
class CheckEnv:
    parents: set[str]
    scope: TemplateScope
    outgoing: tuple[object, ...] = ()
    # Present in a real dry-run; lets file_import check a static run file
    # without creating or executing anything. Direct check() calls may omit it.
    run_id: int | None = None


class Seat:
    def resolve(self, config: Mapping[str, object]) -> GateTarget | None:
        raise NotImplementedError

    def resolve_all(self, config: Mapping[str, object]) -> tuple[GateTarget, ...]:
        """Every connection this node holds a seat on.

        Built-in operators hold at most one; a custom operator may declare
        several ``connection`` parameters. The caller acquires them in the
        fixed ``(kind, connection_id)`` order returned here.
        """
        target = self.resolve(config)
        return () if target is None else (target,)


@dataclass(frozen=True)
class DataSourceSeat(Seat):
    # Optional config-mode guard: the short_circuit operator only holds a data
    # source seat (and only resolves Team Scope) when its mode is SQL.
    only_mode: str | None = None

    def resolve(self, config: Mapping[str, object]) -> GateTarget | None:
        if self.only_mode is not None and config.get("mode") != self.only_mode:
            return None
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
class PluginSeat(Seat):
    """Seat for every ``connection`` parameter of a custom operator.

    Targets are resolved inside one session and returned sorted by
    ``(kind, connection_id)``. The gate acquires them in that order, so two
    plugins that name the same connections in opposite config order still
    acquire them in the same global order and cannot deadlock.
    """

    params: tuple[ParamSpec, ...]

    def resolve(self, config: Mapping[str, object]) -> GateTarget | None:
        targets = self.resolve_all(config)
        return targets[0] if targets else None

    def resolve_all(self, config: Mapping[str, object]) -> tuple[GateTarget, ...]:
        found: list[GateTarget] = []
        with get_session_factory()() as session:
            for param in self.params:
                if param.type != "connection":
                    continue
                ref = _connection_ref(config, param.name)
                if ref is None:
                    continue
                kinds = (param.connection_kind,) if param.connection_kind else CONNECTION_KINDS
                for kind in kinds:
                    finder = _FINDERS.get(kind)
                    if finder is None:
                        continue
                    row = finder(session, ref)
                    if row is None:
                        continue
                    target = GateTarget(kind=kind, connection_id=row.id, name=row.name)
                    if target not in found:
                        found.append(target)
                    break
        found.sort(key=lambda target: (target.kind, target.connection_id))
        return tuple(found)


@dataclass(frozen=True)
class Operator:
    id: str
    expand: tuple[ExpandSite, ...]
    seat: Seat | None
    check: Callable[[dict, CheckEnv], str | None]
    run: Callable[[AttemptCtx], OperatorOutcome]
    # Arbitrary-code operators receive a per-attempt staged view of ``run_dir``
    # through ``ctx.run_dir`` / ``TASKOPS_RUN_DIR``; changed files are promoted
    # atomically back to the shared run folder and attributed to this node.
    staged_run_dir: bool = False


def text_field(config: Mapping[str, object], key: str) -> str:
    value = config.get(key)
    return value if isinstance(value, str) else ""


def _connection_ref(config: Mapping[str, object], key: str) -> str | int | None:
    ref = config.get(key)
    if isinstance(ref, bool) or not isinstance(ref, (str, int)):
        return None
    return ref
