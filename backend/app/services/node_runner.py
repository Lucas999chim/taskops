"""Execute exactly one executable DAG node in its own process.

The worker slot spawns this module with ``start_new_session=True`` and passes
only the attempt id in argv. Everything else (run, graph, inputs, credentials,
XCom) is resolved from PostgreSQL inside the child, so no secret is ever on the
command line or in a world-readable argument.

The child does not own the attempt's terminal status. It writes one JSON result
to the file descriptor in ``NODE_RESULT_FD`` and exits; the slot applies the
lease-guarded compare-and-set. A timeout or cancel kills the child's whole
process group, so the operator's descendants stay in that group: the helper
``operator_new_session`` returns false in this process.

Control nodes (``start``, ``branch``, and ``empty``) never reach this module.
The worker evaluates them inline in a short transaction.
"""

from __future__ import annotations

import json
import logging
import os
import sys
from dataclasses import replace
from pathlib import Path

from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.connection_scope import (
    node_connection_scope_error,
    run_connection_team_ids,
)
from app.services.graph import (
    direct_downstream,
    direct_parents,
    node_map,
    outgoing_labels,
)
from app.services.lifecycle import as_attempt_status, as_status
from app.services.logs import append_log, attempt_log_file
from app.services.operators.binding import AttemptCtx
from app.services.operators.catalog import expand_sites, run_operator
from app.services.operators.log_text import failed_message
from app.services.operators.process_group import set_parent_death_signal
from app.services.operators.types import OperatorOutcome
from app.services.run_files import run_dir_path
from app.services.run_inputs import open_scope, task_local_variables
from app.services.secrets import CredentialError
from app.services.xcom import TemplateError, render_templates
from app.services.xcom_store import load_run_xcom

logger = logging.getLogger("task_orchestrator.node_runner")

# Phase 5 (ADR §5.4): only a transient executable failure is retryable.
# Validation, template, refused-operator, timeout, resource-limit, and
# pre-execution state failures are deterministic and must fail immediately.
_NON_RETRYABLE_MESSAGES = frozenset(
    {
        "command is required",
        "inline source is required",
        "seconds is required",
        "timeout",
        "resource limit exceeded",
        "file is missing",
        "operator is not executed in this slice",
        "control node",
        "branch output is missing",
        "missing version",
        "node_not_in_graph",
        "inputs_decrypt_failed",
        "internal",
        "Working directory is outside the allowed workdir tree.",
    }
)
_NON_RETRYABLE_PREFIXES = (
    "branch output ",
    "script path ",
    "script file ",
    "script root ",
    "mode must ",
    "args ",
    "variable missing:",
    "input missing:",
    "input cannot be used in sql:",
    "macro missing:",
    "macro cannot be used in sql:",
    "unknown run macro:",
    "xcom missing:",
    "xcom upstream is not a direct parent:",
    "attempt is not ",
    "run is not ",
    "node is not ",
)


def _is_retryable_failure(message: str) -> bool:
    text = message.strip()
    if text in _NON_RETRYABLE_MESSAGES:
        return False
    return not text.startswith(_NON_RETRYABLE_PREFIXES)


class _NoCancel:
    """The slot owns cancel/timeout; the child must not self-cancel."""

    cancelled = False

    def wait(self, _timeout: float) -> bool:
        return False

    def bind_process_group(self, _pid: int) -> None:
        return None

    def bind_sql(self, _connection: object) -> None:
        return None


def main(argv: list[str] | None = None) -> int:
    set_parent_death_signal()
    # The slot already died between fork and prctl: do not run the operator.
    if os.getppid() == 1:
        return 0
    args = sys.argv[1:] if argv is None else argv
    if not args:
        return 2
    try:
        attempt_id = int(args[0])
    except ValueError:
        return 2
    result_fd = _result_fd()
    outcome = _run(attempt_id)
    _write_result(result_fd, outcome)
    return 0


def _result_fd() -> int:
    raw = os.environ.get("NODE_RESULT_FD", "")
    try:
        return int(raw)
    except ValueError:
        return -1


def _run(attempt_id: int) -> OperatorOutcome:
    loaded = _load(attempt_id)
    if isinstance(loaded, OperatorOutcome):
        return loaded
    (
        run_id,
        dag_id,
        node,
        definition,
        dag_pass,
        parents,
        outgoing,
        downstream,
        xcom,
        typed,
        log_path,
        attempt,
        sensor_state,
        first_started_at,
        run_scheduled_for,
        run_created_at,
        run_triggered_by,
        run_scheduled,
        connection_team_ids,
    ) = loaded
    try:
        with open_scope(run_id, definition, dry_run=False) as scope:
            # Task-local variables win before Team/Global rows, both for
            # {{ var.<key> }} and for taskops.variable() in the Python broker.
            local_variables = task_local_variables(definition)
            outcome = _run_operator(
                attempt_id=attempt_id,
                run_id=run_id,
                dag_id=dag_id,
                node=node,
                dag_pass=dag_pass,
                parents=parents,
                outgoing=outgoing,
                downstream=downstream,
                xcom=xcom,
                typed=typed,
                log_path=log_path,
                scope=scope,
                attempt=attempt,
                sensor_state=sensor_state,
                first_started_at=first_started_at,
                run_scheduled_for=run_scheduled_for,
                run_created_at=run_created_at,
                run_triggered_by=run_triggered_by,
                run_scheduled=run_scheduled,
                connection_team_ids=connection_team_ids,
                local_variables=local_variables,
            )
            # Reschedule summaries and sensor state cross the result pipe and
            # are persisted, so mask template secrets while the scope is live.
            return _mask_outcome(outcome, scope)
    except CredentialError:
        append_log(log_path, "inputs decrypt failed", level="ERROR")
        return OperatorOutcome("failed", "inputs_decrypt_failed", retryable=False)
    except TemplateError as exc:
        append_log(log_path, failed_message("node", exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=False)
    except Exception:
        logger.exception("node runner failed for attempt %s", attempt_id)
        append_log(log_path, "node runner internal error", level="ERROR")
        return OperatorOutcome("failed", "internal", retryable=False)


def _load(attempt_id: int):
    with get_session_factory()() as session:
        attempt = session.get(Attempt, attempt_id)
        if attempt is None or attempt.read_only or not attempt.node_id:
            return OperatorOutcome("failed", "attempt is not an executable node", retryable=False)
        if as_attempt_status(attempt.status) is not AttemptStatus.RUNNING:
            return OperatorOutcome("failed", "attempt is not running", retryable=False)
        run = session.get(Run, attempt.run_id)
        if run is None or as_status(run.status) is not RunStatus.RUNNING or not run.node_mode:
            return OperatorOutcome("failed", "run is not running in node mode", retryable=False)
        version = session.get(DagVersion, run.dag_version_id)
        dag = session.get(Dag, run.dag_id)
        if version is None or dag is None:
            return OperatorOutcome("failed", "missing version", retryable=False)
        definition = version.definition
        node = node_map(definition).get(attempt.node_id)
        if node is None:
            return OperatorOutcome("failed", "node_not_in_graph", retryable=False)
        xcom, typed = load_run_xcom(session, run.id)
        from app.services.external_task_refs import run_actor_identity

        actor_triggered_by, actor_scheduled = run_actor_identity(session, run)
        connection_team_ids = run_connection_team_ids(
            session,
            triggered_by=actor_triggered_by,
            scheduled=actor_scheduled,
            run=run,
        )
        return (
            run.id,
            run.dag_id,
            node,
            definition,
            bool(dag.pass_output_to_downstream),
            direct_parents(definition, attempt.node_id),
            outgoing_labels(definition, attempt.node_id),
            direct_downstream(definition, attempt.node_id),
            xcom,
            typed,
            attempt_log_file(run.dag_id, run.id, attempt.id),
            int(attempt.retry_index or 0) + 1,
            dict(attempt.sensor_state or {}),
            attempt.first_started_at,
            run.scheduled_for,
            run.created_at,
            actor_triggered_by,
            actor_scheduled,
            connection_team_ids,
        )


def _run_operator(
    *,
    attempt_id: int,
    run_id: int,
    dag_id: int,
    node: dict,
    dag_pass: bool,
    parents: set[str],
    outgoing: list[object],
    downstream: tuple[str, ...],
    xcom: dict[str, dict[str, str]],
    typed: dict[str, dict[str, object]],
    log_path: Path,
    scope,
    attempt: int,
    sensor_state: dict,
    first_started_at,
    run_scheduled_for,
    run_created_at,
    run_triggered_by,
    run_scheduled,
    connection_team_ids: frozenset[int] | None = None,
    local_variables: dict[str, str] | None = None,
) -> OperatorOutcome:
    operator = node.get("operator")
    if operator in ("start", "branch", "empty"):
        append_log(log_path, "control node reached the node runner", level="ERROR")
        return OperatorOutcome("failed", "control node", retryable=False)
    config = node.get("config") if isinstance(node.get("config"), dict) else {}
    requested = dag_pass or bool(node.get("pass_output_to_downstream", False))
    append_log(
        log_path,
        "pass_output_to_downstream is true" if requested else "pass_output_to_downstream is false",
        level="INFO",
    )
    raw = dict(config)
    try:
        sites = expand_sites(operator)
        rendered = render_templates(raw, sites=sites, parents=parents, xcom=xcom, scope=scope)
        visible = render_templates(
            raw, sites=sites, parents=parents, xcom=xcom, scope=scope.for_log()
        )
    except TemplateError as exc:
        append_log(log_path, failed_message(str(operator), exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=False)
    node_id = node.get("id") if isinstance(node.get("id"), str) else ""
    node_label = node.get("display_name") or node.get("label")
    node_name = node_label if isinstance(node_label, str) and node_label else node_id
    with get_session_factory()() as session:
        scope_problem = node_connection_scope_error(
            session,
            connection_team_ids,
            node_id=node_id,
            operator=operator,
            config=rendered,
        )
    if scope_problem is not None:
        append_log(log_path, failed_message(str(operator), scope_problem), level="ERROR")
        return OperatorOutcome("failed", scope_problem, retryable=False)
    append_log(log_path, f"operator {operator} node {node_id}", level="INFO")
    outcome = run_operator(
        AttemptCtx(
            operator=operator if isinstance(operator, str) else "",
            run_id=run_id,
            dag_id=dag_id,
            attempt_id=attempt_id,
            node_id=node_id,
            node_name=node_name,
            config=rendered,
            visible=visible,
            log_path=log_path,
            cancel=_NoCancel(),  # type: ignore[arg-type]
            timeout_seconds=None,  # the slot owns the only clock
            run_dir=run_dir_path(dag_id, run_id),
            parents=parents,
            typed=typed,
            outgoing=tuple(outgoing),
            downstream=downstream,
            attempt=attempt,
            retry_index=attempt - 1,
            sensor_state=sensor_state,
            node_mode=True,
            preview=False,
            first_started_at=first_started_at,
            run_scheduled_for=run_scheduled_for,
            run_created_at=run_created_at,
            run_triggered_by=run_triggered_by,
            run_scheduled=run_scheduled,
            allowed_connection_team_ids=connection_team_ids,
            local_variables=local_variables or {},
            macros=scope.macros,
        )
    )
    if outcome.status == "failed" and not _is_retryable_failure(outcome.message):
        return OperatorOutcome("failed", outcome.message, retryable=False)
    return outcome


def _mask_outcome(outcome: OperatorOutcome, scope) -> OperatorOutcome:
    """Mask resolved template secrets in everything this outcome persists.

    ``message`` can become a failure summary, ``summary`` is stored in
    ``sensor_state`` and returned by the Run API, and operator-owned sensor
    state (for example a path or SQL preview) may repeat the rendered value.
    """
    message = scope.mask_text(outcome.message)
    summary = None if outcome.summary is None else scope.mask_text(outcome.summary)
    sensor_state = _mask_state(outcome.sensor_state, scope)
    if (
        message == outcome.message
        and summary == outcome.summary
        and sensor_state == outcome.sensor_state
    ):
        return outcome
    return replace(
        outcome,
        message=message,
        summary=summary,
        sensor_state=sensor_state,
    )


def _mask_state(value: object, scope) -> object:
    if isinstance(value, str):
        return scope.mask_text(value)
    if isinstance(value, list):
        return [_mask_state(item, scope) for item in value]
    if isinstance(value, tuple):
        return tuple(_mask_state(item, scope) for item in value)
    if isinstance(value, dict):
        return {key: _mask_state(item, scope) for key, item in value.items()}
    return value


def _write_result(fd: int, outcome: OperatorOutcome) -> None:
    if fd < 0:
        return
    payload = {
        "status": outcome.status,
        "message": outcome.message,
        "selected_edge": outcome.selected_edge,
        "selected_downstream": (
            list(outcome.selected_downstream)
            if outcome.selected_downstream is not None
            else None
        ),
        "failure_cause": (
            None
            if outcome.status in {"success", "skipped"}
            else "operator_failed"
        ),
        "retryable": bool(outcome.retryable),
        "wake_at": outcome.wake_at.isoformat() if outcome.wake_at is not None else None,
        "sensor_state": outcome.sensor_state,
        "summary": outcome.summary,
        "soft_fail": bool(outcome.soft_fail),
    }
    try:
        os.write(fd, json.dumps(payload).encode("utf-8"))
    except OSError:
        pass
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    raise SystemExit(main())
