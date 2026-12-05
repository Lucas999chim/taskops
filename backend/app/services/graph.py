"""Shape checks for publish, debug, try-run, dry-run, and execution.

``start`` is not an operator. A start node succeeds immediately so a run can
begin there. A start node with no downstream is still a graph: the run
finishes success and that node stays on the snapshot. A definition with no
nodes is an empty graph. Try-run keeps one operator node and drops every
edge. The start node is refused.

A ``branch`` node publishes with exactly two outgoing edges, labeled ``true``
and ``false``. Execution walks only the label selected by that node.
"""

from __future__ import annotations

from collections.abc import Mapping

from app.errors import StartNodeTryRun, TryNodeMissing, TryNodeNotOperator
from app.models.dag_version import OPERATORS

START_OPERATOR = "start"
BRANCH_OPERATOR = "branch"


def display_name_error(definition: object) -> str | None:
    """Refuse a node whose display name is missing or blank.

    ``description`` is optional and is not checked. The node id stays the
    identity used by edges and execution.
    """
    if not isinstance(definition, dict):
        return None
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return None
    for node in nodes:
        if not isinstance(node, dict):
            continue
        name = node.get("display_name")
        if isinstance(name, str) and name.strip():
            continue
        node_id = node.get("id")
        label = node_id if isinstance(node_id, str) and node_id else "node"
        return f"{label}: display name is required"
    return None


def is_empty_graph(definition: object) -> bool:
    """True when the definition has no identifiable node.

    A start node counts. A run of only that node succeeds, even with no edges.
    """
    if not isinstance(definition, dict):
        return True
    raw = definition.get("nodes")
    if not isinstance(raw, list) or not raw:
        return True
    for node in raw:
        if not isinstance(node, dict):
            con…