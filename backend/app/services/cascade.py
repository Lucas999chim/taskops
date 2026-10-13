"""Topological downstream plan for Clear.

Reads ``nodes[].id`` and edge ``source`` / ``target`` only. Operators are not
validated or executed, and ``pass_output_to_downstream`` is not read.
"""

from __future__ import annotations


class TraversalError(Exception):
    """The dag graph cannot be walked. Clear must not apply a partial plan."""

    def __init__(self, cause: str) -> None:
        self.cause = cause
        super().__init__(cause)


def plan_clear_nodes(
    definition: object,
    *,
    cascade: bool,
    node_id: str | None,
) -> list[str]:
    """Return the node ids Clear should re-attempt, in topological order.

    An empty definition yields an empty plan: the caller re-attempts the run
    itself. When ``node_id`` is omitted, the start set is every root. Cascade
    adds every node reachable downstream of that start set. A cycle, a missing
    endpoint, or a start set that cannot be formed rejects the whole plan.
    """
    nodes, outgoing, indegree = _parse_graph(definition)
    if not nodes:
        if node_id is not None:
            raise TraversalError("node_not_in_graph")
        return []

    if node_id is not None:
        if node_id not in indegree:
            raise TraversalError("node_not_in_graph")
        seeds = [node_id]
    else:
        seeds = [name for name in nodes if indegree[name] == 0]
        if not seeds:
            raise TraversalError("no_start_node")

    if not cascade:
        return seeds
    return _topological(nodes, outgoing, _reachable(seeds, outgoing))


def _parse_graph(
    definition: object,
) -> tuple[list[str], dict[str, list[str]], dict[str, int]]:
    if not isinstance(definition, dict):
        raise TraversalError("malformed_definition")
    raw_nodes = definition.get("nodes", [])
    raw_edges = definition.get("edges", [])
    if not isinstance(raw_nodes, list) or not isinstance(raw_edges, list):
        raise TraversalError("malformed_definition")

    nodes: list[str] = []
    seen: set[str] = set()
    for node in raw_nodes:
        if not isinstance(node, dict):
            raise TraversalError("malformed_definition")
        name = node.get("id")
        if not isinstance(name, str) or name == "":
            raise TraversalError("malformed_definition")
        if name in seen:
            raise TraversalError("duplicate_node")
        seen.add(name)
        nodes.append(name)

    outgoing: dict[str, list[str]] = {name: [] for name in nodes}
    indegree: dict[str, int] = {name: 0 for name in nodes}
    for edge in raw_edges:
        if not isinstance(edge, dict):
            raise TraversalError("malformed_definition")
        source = edge.get("source")
        target = edge.get("target")
        if not isinstance(source, str) or not isinstance(target, str):
            raise TraversalError("malformed_definition")
        if source not in seen or target not in seen:
            raise TraversalError("edge_endpoint_missing")
        outgoing[source].append(target)
        indegree[target] += 1
    return nodes, outgoing, indegree


def _reachable(seeds: list[str], outgoing: dict[str, list[str]]) -> set[str]:
    seen: set[str] = set()
    stack = list(seeds)
    while stack:
        name = stack.pop()
        if name in seen:
            continue
        seen.add(name)
        stack.extend(outgoing[name])
    return seen


def _topological(
    nodes: list[str],
    outgoing: dict[str, list[str]],
    reachable: set[str],
) -> list[str]:
    indegree = {name: 0 for name in reachable}
    for name in reachable:
        for target in outgoing[name]:
            if target in reachable:
                indegree[target] += 1
    queue = [name for name in nodes if name in reachable and indegree[name] == 0]
    if not queue:
        raise TraversalError("downstream_cycle")
    order: list[str] = []
    while queue:
        name = queue.pop(0)
        order.append(name)
        for target in outgoing[name]:
            if target not in reachable:
                continue
            indegree[target] -= 1
            if indegree[target] == 0:
                queue.append(target)
    if len(order) != len(reachable):
        raise TraversalError("downstream_cycle")
    return order
