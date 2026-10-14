"""Shape checks for publish, debug, and execution.

``start`` is not one of the five operators. A start node succeeds immediately
so a run can begin there. A definition with no other nodes is an empty graph.
"""

from __future__ import annotations

START_OPERATOR = "start"


def is_empty_graph(definition: object) -> bool:
    """True when nothing but start nodes would run."""
    if not isinstance(definition, dict):
        return True
    raw = definition.get("nodes")
    if not isinstance(raw, list) or not raw:
        return True
    for node in raw:
        if not isinstance(node, dict):
            continue
        node_id = node.get("id")
        if not isinstance(node_id, str) or node_id == "":
            continue
        if node.get("operator") == START_OPERATOR:
            continue
        return False
    return True


def start_node_id(definition: object) -> str | None:
    """First start node, if the canvas included one."""
    if not isinstance(definition, dict):
        return None
    raw = definition.get("nodes")
    if not isinstance(raw, list):
        return None
    for node in raw:
        if (
            isinstance(node, dict)
            and node.get("operator") == START_OPERATOR
            and isinstance(node.get("id"), str)
            and node.get("id") != ""
        ):
            return node["id"]
    return None
