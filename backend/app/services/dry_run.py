"""Validate one node without operator side effects.

Dry-run walks the same graph as execution. It checks config shape, xcom
parent references, and connection resolution. It does not start a process,
open a database, or wait.
"""

from __future__ import annotations

import os
from pathlib import Path

from app.database import get_session_factory
from app.services.credentials import (
    DataSourceNotFound,
    HostCredentialMissing,
    HostNotFound,
    resolve_data_source,
    resolve_host,
)
from app.services.sql_driver import SqlDriverError
from app.services.graph import START_OPERATOR
from app.services.logs import append_log
from app.services.operators.branch import branch_static_problem
from app.services.operators.types import OperatorOutcome
from app.services.secrets import CredentialError
from app.services.xcom import TemplateError, TemplateScope, check_templates

_PYTHON_FILE_KEYS = ("path", "file", "script", "script_path", "filename")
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
) -> OperatorOutcome:
    """Check one node. Success means it could run; nothing was executed."""
    operator = node.get("operator")
    if operator == START_OPERATOR:
        append_log(log_path, "dry-run: start", level="INFO")
        return OperatorOutcome("success", "")
    config = node.get("config") if isinstance(node.get("config"), dict) else {}
    try:
        check_templates(config, parents=parents, scope=scope)
    except TemplateError as exc:
        return _fail(log_path, exc.reason)
    reason = _problem(operator, config, parents=parents, outgoing=outgoing or [])
    if reason:
        return _fail(log_path, reason)
    append_log(log_path, f"dry-run: {operator} checked; not executed", level="INFO")
    return OperatorOutcome("success", "")


def _fail(log_path: Path, reason: str) -> OperatorOutcome:
    append_log(log_path, f"dry-run: {reason}", level="ERROR")
    return OperatorOutcome("failed", reason)


def _problem(
    operator: object,
    config: dict,
    *,
    parents: set[str],
    outgoing: list[object],
) -> str | None:
    if operator == "bash":
        command = config.get("command")
        if not isinstance(command, str) or command.strip() == "":
            return "bash: command is required"
        return _cwd_problem("bash", config)
    if operator == "python":
        if any(key in config for key in _PYTHON_FILE_KEYS):
            return "python: inline source only"
        source = config.get("code")
        if not isinstance(source, str) or source.strip() == "":
            return "python: inline source is required"
        return _cwd_problem("python", config)
    if operator == "ssh":
        problem = _ssh_connection(config)
        if problem:
            return problem
        command = config.get("command")
        if not isinstance(command, str) or command.strip() == "":
            return "ssh: command is required"
        return None
    if operator == "timedelta":
        if _seconds(config.get("seconds")) is None:
            return "timedelta: seconds must be a number >= 0"
        return None
    if operator == "branch":
        reason = branch_static_problem(config, parents=parents, outgoing=outgoing)
        if reason:
            return f"branch: {reason}"
        return None
    if operator == "sql_execute":
        problem = _sql_connection(config)
        if problem:
            return problem
        sql = config.get("sql")
        if not isinstance(sql, str) or not any(part.strip() for part in sql.split(";")):
            return "sql_execute: sql is required"
        return None
    return f"operator {operator!r} is not executed in this slice"


def _cwd_problem(operator: str, config: dict) -> str | None:
    cwd = config.get("cwd")
    if not isinstance(cwd, str):
        return None
    if os.path.isdir(cwd):
        return None
    return f"{operator}: cwd does not exist: {cwd}"


def _seconds(raw: object) -> float | None:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    value = float(raw)
    if value < 0 or value != value or value == float("inf"):
        return None
    return value


def _sql_connection(config: dict) -> str | None:
    ref = config.get("data_source")
    if not isinstance(ref, (str, int)) or isinstance(ref, bool):
        return "sql_execute: data_source is required"
    try:
        with get_session_factory()() as session:
            resolve_data_source(session, ref)
    except DataSourceNotFound:
        return "sql_execute: data source not found"
    except SqlDriverError as exc:
        return f"sql_execute: {exc}"
    except CredentialError:
        return "sql_execute: credential decrypt failed"
    return None


def _ssh_connection(config: dict) -> str | None:
    ref = config.get("host")
    if not isinstance(ref, (str, int)) or isinstance(ref, bool):
        return "ssh: host is required"
    try:
        with get_session_factory()() as session:
            resolve_host(session, ref)
    except HostNotFound:
        return "ssh: host not found"
    except HostCredentialMissing:
        return "ssh: host credential is required"
    except CredentialError:
        return "ssh: credential decrypt failed"
    return None
