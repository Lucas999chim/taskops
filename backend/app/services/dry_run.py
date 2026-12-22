"""Validate one node without operator side effects.

Dry-run walks the same graph as execution. It checks config shape, xcom
parent references, and connection resolution. It does not start a process,
open a database, or wait.
"""

from __future__ import annotations

from pathlib import Path

from app.database import get_session_factory
from app.services.connection_scope import node_connection_scope_error
from app.services.graph import START_OPERATOR
from app.services.logs import append_log
from app.services.operators.binding import CheckEnv
from app.services.operators.catalog import check_operator, expand_sites
from app.services.operators.types import OperatorOutcome
from app.services.xcom import TemplateError, TemplateScope, check_templates

_GRAPH_REASONS = {
    "malformed_definition": "graph cannot be read",
    "duplicate_node": "duplicate node id",
    "no_start_node": "graph has a cycle and no start node",
    "edge_endpoint_missing": "an edge points at a missing node",
    "downstream_cycle": "graph has a cycle",
    "node_not_in_graph": "node is not in the graph",
}


def graph_reason(cause: str) -> str:
    """A short sentence for a graph walk failure."""
    return _GRAPH_REASONS.get(cause, cause.replace("_", " "))


def check_node(
    node: dict,
    *,
    parents: set[str],
    log_path: Path,
    scope: TemplateScope,
    outgoing: list[object] | None = None,
    allowed_connection_team_ids: frozenset[int] | None = None,
    run_id: int | None = None,
) -> OperatorOutcome:
    """Check one node. Success means it could run; nothing was executed."""
    operator = node.get("operator")
    if operator == START_OPERATOR:
        append_log(log_path, "dry-run: start", level="INFO")
        return OperatorOutcome("success", "")
    config = node.get("config") if isinstance(node.get("config"), dict) else {}
    node_id = node.get("id") if isinstance(node.get("id"), str) else ""
    with get_session_factory()() as session:
        scope_problem = node_connection_scope_error(
            session,
            allowed_connection_team_ids,
            node_id=node_id,
            operator=operator,
            config=config,
        )
    if scope_problem is not None:
        return _fail(log_path, scope_problem)
    try:
        check_templates(config, sites=expand_sites(operator), parents=parents, scope=scope)
    except TemplateError as exc:
        return _fail(log_path, exc.reason)
    reason = check_operator(
        operator,
        config,
        CheckEnv(
            parents=parents,
            scope=scope,
            outgoing=tuple(outgoing or []),
            run_id=run_id,
        ),
    )
    if reason:
        return _fail(log_path, reason)
    if operator == "trigger_task":
        from app.services.operators.trigger_task import dry_run_preview

        problem = dry_run_preview(config, run_id=run_id, log_path=log_path)
        if problem:
            return _fail(log_path, problem)
        return OperatorOutcome("success", "")
    append_log(log_path, f"dry-run: {operator} checked; not executed", level="INFO")
    return OperatorOutcome("success", "")


def _fail(log_path: Path, reason: str) -> OperatorOutcome:
    append_log(log_path, f"dry-run: {reason}", level="ERROR")
    return OperatorOutcome("failed", reason)


