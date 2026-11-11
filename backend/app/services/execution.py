"""Execute attempts for a run the worker already claimed.

Claim (queued → running) stays in ``app.services.job_claim``. This module runs
the writable node attempts in topological order and finishes the run with
``transition_run``. A background heartbeat refreshes ``heartbeat_at`` for the
claiming worker. If that worker loses the run, it stops without cancelling
attempts unless the run itself is ``cancelled``.

``pass_output_to_downstream`` defaults to false. When the dag flag or the
node flag is true, a successful node publishes ``XCOM {json}`` lines from its
attempt log as a key/value dict for this run only. A direct child reads one
key with ``{{ xcom.<node_id>.<key> }}`` in ``command``, ``code``, or ``sql``.
Stdout is not copied into env or stdin. Clear does not read the flag.

bash, sql_execute, ssh, python, timedelta, and branch run. Python is
inline source only. ssh uses a host launch from ``app.services.credentials``
and does not read the plaintext secret. timedelta waits for
``config.seconds`` in its own process group. branch compares one upstream
pass_output field with a literal and then runs only the matching ``true`` or
``false`` edge. A ``start`` node succeeds immediately and, when it has no
upstream, runs before the other roots. A graph with no nodes fails instead
of staying running.

A dry-run uses the same order and only checks config and connection
resolution. It does not start bash, python, ssh, sql, or timedelta.
"""

from __future__ import annotations

import logging
import os
import shutil
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Never

from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_session_factory, immediate_transaction
from app.errors import InvalidTransition, RunNotFound
from app.models.attempt import LOG_PATH_TEMPLATE, Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.audit_log import EXECUTE, append_audit
from app.services.cancel_watch import CancelWatch
from app.services.heartbeat import Heartbeat, record_heartbeat
from app.services.cascade import TraversalError, plan_clear_nodes
from app.services.connection_gate import GATE_POLL_SECONDS, Busy, RunGate, Seat, target_for
from app.services.credentials import (
    DataSourceNotFound,
    HostCredentialMissing,
    HostNotFound,
    open_sql_connection,
    open_ssh_launch,
)
from app.services.sql_driver import SqlDriverError
from app.services.dry_run import check_node, graph_reason
from app.services.graph import START_OPERATOR, reachable_node_ids, start_node_id
from app.services.lifecycle import (
    as_status,
    load_attempts,
    set_attempt_status,
    status_value,
    transition_run,
)
from app.services.logs import append_log, attempt_log_file
from app.services.run_inputs import open_scope
from app.services.operators.bash import run_bash
from app.services.operators.branch import run_branch
from app.services.operators.log_text import (
    connection_seat_line,
    connection_waiting_line,
    failed_message,
    started_message,
)
from app.services.operators.python import run_python
from app.services.operators.ssh import run_ssh
from app.services.operators.sql_execute import run_sql_execute
from app.services.operators.timedelta import run_timedelta
from app.services.operators.types import OperatorOutcome
from app.services.secrets import CredentialError
from app.services.xcom import (
    TemplateError,
    TemplateScope,
    XcomError,
    parse_xcom_log,
    parse_xcom_typed,
    render_templates,
)

logger = logging.getLogger("task_orchestrator.worker")

EXECUTABLE = frozenset({"bash", "sql_execute", "ssh", "python", "timedelta", "branch"})
_PYTHON_FILE_KEYS = ("path", "file", "script", "script_path", "filename")


@dataclass(frozen=True)
class _NodeAttempt:
    id: int
    node_id: str


def execute_claimed_run(run_id: int) -> str:
    """Run operators for a claimed run. Returns the status after this call."""
    try:
        return _execute(run_id)
    except Exception:
        logger.exception("execution failed for run %s", run_id)
        _fail_quietly(run_id)
        raise


def _execute(run_id: int) -> str:
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        if run is None:
            raise RunNotFound(run_id)
        if as_status(run.status) is not RunStatus.RUNNING:
            return status_value(run.status)
        version = session.get(DagVersion, run.dag_version_id)
        dag = session.get(Dag, run.dag_id)
        if version is None or dag is None:
            return _finish(run_id, RunStatus.FAILED, {"cause": "missing_version"})
        definition = version.definition
        dag_pass = bool(dag.pass_output_to_downstream)
        dag_id = run.dag_id
        dry_run = bool(run.dry_run)
        owner = run.worker_id
        writable = [
            attempt
            for attempt in load_attempts(session, run.id)
            if not attempt.read_only and attempt.node_id
        ]
        existing = [
            _NodeAttempt(id=attempt.id, node_id=attempt.node_id or "")
            for attempt in writable
        ]

    if not existing:
        nodes = _node_map(definition)
        if not nodes:
            logger.info("run %s has no nodes; failing instead of leaving it running", run_id)
            _note_empty(run_id, dag_id)
            return _finish(run_id, RunStatus.FAILED, {"cause": "empty_graph"})
        try:
            order = _prefer_start(
                definition,
                plan_clear_nodes(definition, cascade=True, node_id=None),
            )
        except TraversalError as exc:
            return _finish(
                run_id,
                RunStatus.FAILED,
                _graph_failure(run_id, dag_id, exc.cause, dry_run=dry_run),
            )
        existing = _materialize(run_id, dag_id, order)
    else:
        try:
            order = _prefer_start(
                definition,
                _order_subset(definition, [item.node_id for item in existing]),
            )
        except TraversalError as exc:
            return _finish(
                run_id,
                RunStatus.FAILED,
                _graph_failure(run_id, dag_id, exc.cause, dry_run=dry_run),
            )
        nodes = _node_map(definition)
        known = {item.node_id for item in existing}
        missing = [node_id for node_id in known if node_id not in nodes]
        if missing:
            return _finish(
                run_id,
                RunStatus.FAILED,
                _graph_failure(run_id, dag_id, "node_not_in_graph", dry_run=dry_run),
            )
        by_id = {item.node_id: item for item in existing}
        existing = [by_id[node_id] for node_id in order]

    beat = Heartbeat(run_id, owner)
    watch = CancelWatch(run_id)
    gate = RunGate(run_id, owner)
    xcom: dict[str, dict[str, str]] = {}
    typed: dict[str, dict[str, object]] = {}
    decisions: dict[str, str] = {}
    in_run = {item.node_id for item in existing}
    scan = _Scan(
        pending=list(existing),
        finished=set(),
        parents={
            item.node_id: _direct_parents(definition, item.node_id) & in_run
            for item in existing
        },
        noted=set(),
    )
    try:
        try:
            with open_scope(run_id, definition, dry_run=dry_run) as scope:
                while scan.pending:
                    pending = [later.id for later in scan.pending]
                    released = _unowned_status(
                        run_id, owner, pending, node_id=scan.pending[0].node_id, when="before"
                    )
                    if released is not None:
                        return released
                    item = _pick(
                        scan,
                        definition=definition,
                        decisions=decisions,
                        nodes=nodes,
                        gate=gate,
                        dry_run=dry_run,
                        dag_id=dag_id,
                        run_id=run_id,
                    )
                    if item is None:
                        if scan.pending:
                            watch.wait(GATE_POLL_SECONDS)
                        continue
                    pending = [later.id for later in scan.pending]
                    if not _touch_heartbeat(run_id, owner):
                        released = _unowned_status(
                            run_id, owner, pending, node_id=item.node_id, when="before"
                        )
                        if released is not None:
                            return released
                    if not _move(item.id, RunStatus.RUNNING):
                        released = _unowned_status(
                            run_id, owner, pending, node_id=item.node_id, when="before"
                        )
                        if released is not None:
                            return released
                        _cancel_ids(pending)
                        return RunStatus.CANCELLED.value
                    node = nodes[item.node_id]
                    try:
                        outcome = _run_node(
                            run_id=run_id,
                            dag_id=dag_id,
                            item=item,
                            node=node,
                            definition=definition,
                            dag_pass=dag_pass,
                            watch=watch,
                            xcom=xcom,
                            typed=typed,
                            parents=_direct_parents(definition, item.node_id),
                            dry_run=dry_run,
                            scope=scope,
                        )
                    finally:
                        gate.give_back(item.id)
                    scan.pending.remove(item)
                    scan.finished.add(item.node_id)
                    later = [later_item.id for later_item in scan.pending]
                    rest = [item.id, *later]
                    released = _unowned_status(
                        run_id, owner, rest, node_id=item.node_id, when="during"
                    )
                    if released is not None:
                        return released
                    if outcome.status == "cancelled" or watch.cancelled:
                        _move(item.id, RunStatus.CANCELLED)
                        _cancel_ids(later)
                        logger.info("run %s cancelled during node %s", run_id, item.node_id)
                        return RunStatus.CANCELLED.value
                    if outcome.status == "failed":
                        _move(item.id, RunStatus.FAILED)
                        _cancel_ids(later)
                        logger.info("run %s failed on node %s", run_id, item.node_id)
                        failed: dict[str, object] = {
                            "cause": "operator_failed",
                            "node_id": item.node_id,
                        }
                        if dry_run and outcome.message:
                            failed["reason"] = outcome.message
                        return _finish(run_id, RunStatus.FAILED, failed)
                    if not _move(item.id, RunStatus.SUCCESS):
                        released = _unowned_status(
                            run_id, owner, later, node_id=item.node_id, when="during"
                        )
                        if released is not None:
                            return released
                        _cancel_ids(later)
                        return RunStatus.CANCELLED.value
                    if outcome.selected_edge in {"true", "false"}:
                        decisions[item.node_id] = outcome.selected_edge
                logger.info("run %s operators succeeded", run_id)
                return _finish(run_id, RunStatus.SUCCESS, {})
        except CredentialError:
            _cancel_ids([item.id for item in existing])
            return _finish(run_id, RunStatus.FAILED, {"cause": "inputs_decrypt_failed"})
        except TemplateError as exc:
            _cancel_ids([item.id for item in existing])
            return _finish(
                run_id,
                RunStatus.FAILED,
                {"cause": "operator_failed", "reason": exc.reason},
            )
    finally:
        gate.close()
        beat.close()
        watch.close()


@dataclass
class _Scan:
    pending: list[_NodeAttempt]
    finished: set[str]
    parents: dict[str, set[str]]
    noted: set[int]


def _pick(
    scan: _Scan,
    *,
    definition: object,
    decisions: dict[str, str],
    nodes: dict[str, dict],
    gate: RunGate,
    dry_run: bool,
    dag_id: int,
    run_id: int,
) -> _NodeAttempt | None:
    live = reachable_node_ids(definition, decisions)
    for item in list(scan.pending):
        if not scan.parents[item.node_id] <= scan.finished:
            continue
        if live is not None and item.node_id not in live:
            _move(item.id, RunStatus.CANCELLED)
            scan.pending.remove(item)
            scan.finished.add(item.node_id)
            continue
        target = target_for(nodes[item.node_id], dry_run=dry_run)
        if target is None:
            return item
        log_path = attempt_log_file(dag_id, run_id, item.id)
        match gate.try_take(item.id, target):
            case Seat(in_use=in_use, limit=limit):
                append_log(log_path, connection_seat_line(target.name, in_use, limit), level="INFO")
                return item
            case Busy(in_use=in_use, limit=limit):
                if item.id not in scan.noted:
                    scan.noted.add(item.id)
                    append_log(
                        log_path,
                        connection_waiting_line(target.name, in_use, limit),
                        level="INFO",
                    )
            case _ as unreachable:
                _never: Never = unreachable
                raise AssertionError(_never)
    return None


def _run_node(
    *,
    run_id: int,
    dag_id: int,
    item: _NodeAttempt,
    node: dict,
    definition: object,
    dag_pass: bool,
    watch: CancelWatch,
    xcom: dict[str, dict[str, str]],
    typed: dict[str, dict[str, object]],
    parents: set[str],
    scope: TemplateScope,
    dry_run: bool = False,
) -> OperatorOutcome:
    log_path = attempt_log_file(dag_id, run_id, item.id)
    outgoing = _outgoing_labels(definition, item.node_id)
    if dry_run:
        return check_node(
            node,
            parents=parents,
            log_path=log_path,
            outgoing=outgoing,
            scope=scope,
        )
    operator = node.get("operator")
    if operator == START_OPERATOR:
        append_log(log_path, started_message("start"), level="INFO")
        append_log(log_path, "running start", level="INFO")
        append_log(log_path, "start completed", level="INFO")
        return OperatorOutcome("success", "")
    config = node.get("config") if isinstance(node.get("config"), dict) else {}
    node_pass = bool(node.get("pass_output_to_downstream", False))
    requested = dag_pass or node_pass
    if requested:
        append_log(log_path, "pass_output_to_downstream is true", level="INFO")
    else:
        append_log(log_path, "pass_output_to_downstream is false", level="INFO")
    raw = dict(config)
    try:
        config = render_templates(raw, parents=parents, xcom=xcom, scope=scope)
        visible = render_templates(raw, parents=parents, xcom=xcom, scope=scope.for_log())
    except TemplateError as exc:
        return _operator_failed(log_path, operator, exc.reason)
    append_log(log_path, f"operator {operator} node {item.node_id}", level="INFO")
    if operator not in EXECUTABLE:
        return _operator_failed(log_path, operator, "operator is not executed in this slice")
    timeout = _timeout(config)
    keep = config.get("keep_working_directory") is True
    if operator == "bash":
        try:
            with _in_workdir(dag_id, item, keep=keep) as cwd:
                outcome = run_bash(
                    command=config.get("command", ""),
                    log_path=log_path,
                    cancel=watch,
                    timeout_seconds=timeout,
                    cwd=cwd,
                    extra_env=_string_env(config.get("env")),
                    shown=_text_field(visible, "command"),
                )
        except _OutsideWorkdir:
            return _outside_workdir(log_path)
        return _publish(log_path, item.node_id, requested, xcom, typed, outcome)
    if operator == "python":
        if any(key in config for key in _PYTHON_FILE_KEYS):
            return _operator_failed(log_path, "python", "inline source only")
        try:
            with _in_workdir(dag_id, item, keep=keep) as cwd:
                outcome = run_python(
                    source=config.get("code", ""),
                    log_path=log_path,
                    cancel=watch,
                    timeout_seconds=timeout,
                    cwd=cwd,
                    extra_env=_string_env(config.get("env")),
                )
        except _OutsideWorkdir:
            return _outside_workdir(log_path)
        return _publish(log_path, item.node_id, requested, xcom, typed, outcome)
    if operator == "ssh":
        return _publish(
            log_path,
            item.node_id,
            requested,
            xcom,
            typed,
            _run_ssh(config, log_path, watch, timeout, shown=_text_field(visible, "command")),
        )
    if operator == "timedelta":
        return _publish(
            log_path,
            item.node_id,
            requested,
            xcom,
            typed,
            run_timedelta(
                seconds=config.get("seconds"),
                log_path=log_path,
                cancel=watch,
                timeout_seconds=timeout,
            ),
        )
    if operator == "branch":
        return _publish(
            log_path,
            item.node_id,
            requested,
            xcom,
            typed,
            run_branch(
                config=config,
                parents=parents,
                values=typed,
                outgoing=outgoing,
                log_path=log_path,
            ),
        )
    ref = config.get("data_source")
    if not isinstance(ref, (str, int)) or isinstance(ref, bool):
        return _operator_failed(log_path, "sql_execute", "data_source is required")
    try:
        with get_session_factory()() as session:
            connection = open_sql_connection(session, ref)
    except DataSourceNotFound:
        return _operator_failed(log_path, "sql_execute", "data source not found")
    except SqlDriverError as exc:
        return _operator_failed(log_path, "sql_execute", str(exc))
    except CredentialError:
        return _operator_failed(log_path, "sql_execute", "credential decrypt failed")
    try:
        return _publish(
            log_path,
            item.node_id,
            requested,
            xcom,
            typed,
            run_sql_execute(
                connection=connection,
                sql=config.get("sql", ""),
                log_path=log_path,
                cancel=watch,
                timeout_seconds=timeout,
                shown=_text_field(visible, "sql"),
            ),
        )
    finally:
        connection.close()


class _OutsideWorkdir(Exception):
    pass


_OUTSIDE_WORKDIR = "Working directory is outside the allowed workdir tree."
_NOT_IN_NODE_ID = ("/", "\\", "\x00")


@contextmanager
def _in_workdir(dag_id: int, item: _NodeAttempt, *, keep: bool) -> Iterator[str]:
    root = get_settings().operator_workdir_path()
    root.mkdir(parents=True, exist_ok=True)
    if keep:
        yield _kept_workdir(root, dag_id, item.node_id)
        return
    path = tempfile.mkdtemp(prefix=f"to-work-{item.id}-", dir=root)
    try:
        yield path
    finally:
        shutil.rmtree(path, ignore_errors=True)


def _kept_workdir(root: Path, dag_id: int, node_id: str) -> str:
    if node_id in {"", ".", ".."} or any(part in node_id for part in _NOT_IN_NODE_ID):
        raise _OutsideWorkdir
    candidate = root / str(dag_id) / node_id
    if not _within(root, candidate):
        raise _OutsideWorkdir
    candidate.mkdir(parents=True, exist_ok=True)
    if not _within(root, candidate):
        raise _OutsideWorkdir
    return os.path.realpath(candidate)


def _within(root: Path, path: Path) -> bool:
    return Path(os.path.realpath(path)).is_relative_to(root)


def _outside_workdir(log_path: Path) -> OperatorOutcome:
    append_log(log_path, _OUTSIDE_WORKDIR, level="ERROR")
    return OperatorOutcome("failed", _OUTSIDE_WORKDIR)


def _publish(
    log_path,
    node_id: str,
    requested: bool,
    xcom: dict[str, dict[str, str]],
    typed: dict[str, dict[str, object]],
    outcome: OperatorOutcome,
) -> OperatorOutcome:
    """After success, store this node's XCOM lines when the flag is on."""
    if outcome.status != "success" or not requested:
        return outcome
    text = ""
    if log_path.is_file():
        text = log_path.read_text(encoding="utf-8", errors="replace")
    try:
        pushed = parse_xcom_log(text)
        typed_pushed = parse_xcom_typed(text)
    except XcomError as exc:
        append_log(log_path, exc.reason, level="ERROR")
        return OperatorOutcome("failed", exc.reason)
    xcom[node_id] = pushed
    typed[node_id] = typed_pushed
    if pushed:
        append_log(log_path, "xcom pushed " + ",".join(sorted(pushed)), level="INFO")
    else:
        append_log(log_path, "xcom pushed none", level="INFO")
    return outcome


def _prefer_start(definition: object, order: list[str]) -> list[str]:
    """Begin at the start node when it is a root."""
    start_id = start_node_id(definition)
    if start_id and start_id in order and not _direct_parents(definition, start_id):
        return [start_id, *[node_id for node_id in order if node_id != start_id]]
    return order


def _graph_failure(
    run_id: int,
    dag_id: int,
    cause: str,
    *,
    dry_run: bool,
) -> dict[str, object]:
    detail: dict[str, object] = {"cause": cause}
    if not dry_run:
        return detail
    reason = graph_reason(cause)
    detail["reason"] = reason
    _note_dry_reason(run_id, dag_id, reason)
    return detail


def _note_dry_reason(run_id: int, dag_id: int, reason: str) -> None:
    with get_session_factory()() as session:
        for attempt in load_attempts(session, run_id):
            if attempt.read_only or attempt.node_id:
                continue
            append_log(
                attempt_log_file(dag_id, run_id, attempt.id),
                f"dry-run: {reason}",
                level="ERROR",
            )


def _note_empty(run_id: int, dag_id: int) -> None:
    with get_session_factory()() as session:
        for attempt in load_attempts(session, run_id):
            if attempt.read_only or attempt.node_id:
                continue
            append_log(
                attempt_log_file(dag_id, run_id, attempt.id),
                "empty graph: no nodes to run",
                level="ERROR",
            )


def _outgoing_labels(definition: object, node_id: str) -> list[object]:
    if not isinstance(definition, dict):
        return []
    raw = definition.get("edges", [])
    if not isinstance(raw, list):
        return []
    labels: list[object] = []
    for edge in raw:
        if isinstance(edge, dict) and edge.get("source") == node_id:
            labels.append(edge.get("label"))
    return labels


def _direct_parents(definition: object, node_id: str) -> set[str]:
    if not isinstance(definition, dict):
        return set()
    raw = definition.get("edges", [])
    if not isinstance(raw, list):
        return set()
    parents: set[str] = set()
    for edge in raw:
        if (
            isinstance(edge, dict)
            and edge.get("target") == node_id
            and isinstance(edge.get("source"), str)
        ):
            parents.add(edge["source"])
    return parents


def _operator_name(operator: object) -> str:
    if isinstance(operator, str) and operator.strip():
        return operator
    return "operator"


def _operator_failed(log_path, operator: object, reason: str) -> OperatorOutcome:
    """Start line plus one ERROR sentence for an attempt that never ran."""
    name = _operator_name(operator)
    append_log(log_path, started_message(name), level="INFO")
    append_log(log_path, failed_message(name, reason), level="ERROR")
    return OperatorOutcome("failed", reason)


def _text_field(config: dict, key: str) -> str:
    value = config.get(key)
    return value if isinstance(value, str) else ""


def _run_ssh(
    config: dict,
    log_path,
    watch: CancelWatch,
    timeout: float,
    *,
    shown: str,
) -> OperatorOutcome:
    ref = config.get("host")
    if not isinstance(ref, (str, int)) or isinstance(ref, bool):
        return _operator_failed(log_path, "ssh", "host is required")
    try:
        with get_session_factory()() as session:
            launch = open_ssh_launch(session, ref)
    except HostNotFound:
        return _operator_failed(log_path, "ssh", "host not found")
    except HostCredentialMissing:
        return _operator_failed(log_path, "ssh", "host credential is required")
    except CredentialError:
        return _operator_failed(log_path, "ssh", "credential decrypt failed")
    try:
        return run_ssh(
            launch=launch,
            command=config.get("command", ""),
            log_path=log_path,
            cancel=watch,
            timeout_seconds=timeout,
            shown=shown,
        )
    finally:
        launch.close()


def _materialize(run_id: int, dag_id: int, order: list[str]) -> list[_NodeAttempt]:
    created: list[_NodeAttempt] = []
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        if run is None:
            raise RunNotFound(run_id)
        for node_id in order:
            attempt = Attempt(
                run_id=run.id,
                node_id=node_id,
                attempt_number=1,
                status=RunStatus.QUEUED,
                read_only=False,
            )
            session.add(attempt)
            session.flush()
            attempt.log_path = LOG_PATH_TEMPLATE.format(
                dag_id=dag_id,
                run_id=run.id,
                attempt_id=attempt.id,
            )
            created.append(_NodeAttempt(id=attempt.id, node_id=node_id))
        session.commit()
    return created


def _move(attempt_id: int, target: RunStatus) -> bool:
    with get_session_factory()() as session:
        attempt = session.get(Attempt, attempt_id)
        if attempt is None or attempt.read_only:
            return False
        if as_status(attempt.status) is target:
            return True
        try:
            set_attempt_status(session, attempt, target)
        except InvalidTransition:
            session.rollback()
            return False
        session.commit()
        return True


def _cancel_ids(attempt_ids: list[int]) -> None:
    for attempt_id in attempt_ids:
        _move(attempt_id, RunStatus.CANCELLED)


def _finish(run_id: int, target: RunStatus, detail: dict[str, object]) -> str:
    with immediate_transaction() as tx:
        run = tx.session.get(Run, run_id)
        if run is None:
            raise RunNotFound(run_id)
        if as_status(run.status) is not RunStatus.RUNNING:
            return status_value(run.status)
        if bool(run.dry_run):
            detail = {**detail, "dry_run": True}
        try:
            updated = transition_run(tx.session, run, target)
        except InvalidTransition:
            tx.session.rollback()
            fresh = tx.session.get(Run, run_id)
            return status_value(fresh.status) if fresh is not None else target.value
        attempts = load_attempts(tx.session, run_id)
        append_audit(
            tx.session,
            actor="worker",
            action=EXECUTE,
            resource_type="run",
            resource_id=str(run_id),
            detail={
                **detail,
                "status": status_value(updated.status),
                "attempt_ids": [
                    attempt.id for attempt in attempts if not attempt.read_only
                ],
            },
        )
        tx.commit()
        return status_value(updated.status)


def _fail_quietly(run_id: int) -> None:
    try:
        _finish(run_id, RunStatus.FAILED, {"cause": "internal"})
    except Exception:
        logger.exception("could not mark run %s failed", run_id)


def _run_owner(run_id: int) -> tuple[RunStatus | None, str | None]:
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        if run is None:
            return None, None
        return as_status(run.status), run.worker_id


def _unowned_status(
    run_id: int,
    owner: str | None,
    pending_ids: list[int],
    *,
    node_id: str,
    when: str,
) -> str | None:
    released = _release_if_unowned(run_id, owner, pending_ids)
    if released == RunStatus.CANCELLED.value:
        logger.info("run %s cancelled %s node %s", run_id, when, node_id)
    return released


def _release_if_unowned(run_id: int, owner: str | None, pending_ids: list[int]) -> str | None:
    """Stop when this worker no longer owns a running run.

    Attempts are cancelled only when the run itself was cancelled. A stale
    requeue or stale failure must not mark the attempts cancelled, or the next
    claim cannot execute them.
    """
    status, worker_id = _run_owner(run_id)
    if status is RunStatus.RUNNING and worker_id == owner:
        return None
    if status is RunStatus.CANCELLED:
        _cancel_ids(pending_ids)
        return RunStatus.CANCELLED.value
    if status is None:
        return RunStatus.FAILED.value
    logger.info("run %s no longer owned by %s (status=%s)", run_id, owner, status.value)
    return status.value


def _touch_heartbeat(run_id: int, owner: str | None) -> bool:
    """Refresh the claim. False means this worker no longer owns the run.

    A database error is not lost ownership; the caller keeps executing.
    """
    try:
        return record_heartbeat(run_id, owner)
    except Exception:
        logger.exception("heartbeat update failed for run %s", run_id)
        return True


def _timeout(config: dict) -> float:
    settings = get_settings()
    raw = config.get("timeout_seconds", settings.operator_timeout_seconds)
    try:
        value = float(raw)
    except (TypeError, ValueError):
        value = settings.operator_timeout_seconds
    if not value > 0:
        value = settings.operator_timeout_seconds
    return min(value, settings.operator_timeout_max_seconds)


def _string_env(raw: object) -> dict[str, str] | None:
    if not isinstance(raw, dict):
        return None
    env: dict[str, str] = {}
    for key, value in raw.items():
        if isinstance(key, str) and isinstance(value, str):
            env[key] = value
    return env


def _node_map(definition: object) -> dict[str, dict]:
    if not isinstance(definition, dict):
        return {}
    raw = definition.get("nodes", [])
    if not isinstance(raw, list):
        return {}
    nodes: dict[str, dict] = {}
    for node in raw:
        if isinstance(node, dict) and isinstance(node.get("id"), str):
            nodes[node["id"]] = node
    return nodes


def _order_subset(definition: object, node_ids: list[str]) -> list[str]:
    wanted = set(node_ids)
    if not isinstance(definition, dict):
        raise TraversalError("malformed_definition")
    raw_nodes = definition.get("nodes", [])
    raw_edges = definition.get("edges", [])
    subset = {
        "nodes": [
            node
            for node in raw_nodes
            if isinstance(node, dict) and node.get("id") in wanted
        ],
        "edges": [
            edge
            for edge in raw_edges
            if isinstance(edge, dict)
            and edge.get("source") in wanted
            and edge.get("target") in wanted
        ],
    }
    return plan_clear_nodes(subset, cascade=True, node_id=None)
