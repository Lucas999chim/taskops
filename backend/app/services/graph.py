"""Shape checks for publish, debug, try-run, dry-run, and execution.

``start`` is not an operator. A start node succeeds immediately so a run can
begin there. A start node with no downstream is still a graph: the run
finishes success and that node stays on the snapshot. A definition with no
nodes is an empty graph. Try-run keeps one operator node and drops every
edge. The start node is refused.

A ``branch`` node publishes with exactly two outgoing edges, labeled ``true``
and ``false``. Execution walks only the label selected by that node.
``sql_branch`` in its default ``boolean`` mode uses the same labeled-edge
contract; in ``node_id`` mode it selects direct downstream ids instead.
``empty`` is a control node that succeeds inline, like ``start``.
"""

from __future__ import annotations

from collections.abc import Mapping

from app.errors import StartNodeTryRun, TryNodeMissing, TryNodeNotOperator
from app.models.dag_version import OPERATORS
from app.services.operators.limits import timeout_error as config_timeout_error
from app.services.operators.process_group import env_keys_config_error
from app.services.trigger_rules import trigger_rule_of

START_OPERATOR = "start"
BRANCH_OPERATOR = "branch"
PYTHON_BRANCH_OPERATOR = "python_branch"
SQL_BRANCH_OPERATOR = "sql_branch"
SHORT_CIRCUIT_OPERATOR = "short_circuit"
EMPTY_OPERATOR = "empty"
# Control nodes are evaluated inline without a lease, slot, child process, or
# timeout. Every other operator is an executable node. python_branch and
# sql_branch run work, so they are executable even though they steer the graph.
CONTROL_OPERATORS = frozenset({START_OPERATOR, BRANCH_OPERATOR, EMPTY_OPERATOR})
# Wait is evaluated by the node-mode control lane too, but it keeps its
# timeout and pass_output support, so it is not a pure control node.
WAIT_OPERATOR = "timedelta"
INLINE_WAIT_OPERATORS = frozenset({WAIT_OPERATOR})
# The external task sensor is evaluated by the same control lane: it reads the
# TaskOps tables directly, so it needs no child process, lease, or slot. It
# keeps its timeout and pass_output support, like Wait.
EXTERNAL_TASK_SENSOR_OPERATOR = "external_task_sensor"
INLINE_SENSOR_OPERATORS = frozenset({EXTERNAL_TASK_SENSOR_OPERATOR})
# trigger_task queues another task's run from the same control lane and can
# park as rescheduled while waiting for the child; no child process or slot.
TRIGGER_TASK_OPERATOR = "trigger_task"
INLINE_TRIGGER_OPERATORS = frozenset({TRIGGER_TASK_OPERATOR})
INLINE_OPERATORS = (
    CONTROL_OPERATORS
    | INLINE_WAIT_OPERATORS
    | INLINE_SENSOR_OPERATORS
    | INLINE_TRIGGER_OPERATORS
)


def short_circuit_mode(config: object) -> str:
    """The configured short_circuit mode, defaulting to ``xcom``."""
    if isinstance(config, dict):
        mode = config.get("mode")
        if isinstance(mode, str) and mode.strip():
            return mode.strip()
    return "xcom"


def is_inline_operator(operator: object, config: object = None) -> bool:
    """True when a node runs on the inline lane with no child process or lease.

    ``short_circuit`` evaluates xcom and template conditions inline like
    ``branch``; its SQL mode runs as an executable node.
    """
    if operator in INLINE_OPERATORS:
        return True
    if operator == SHORT_CIRCUIT_OPERATOR:
        return short_circuit_mode(config) != "sql"
    return False


def is_control_operator(operator: object, config: object = None) -> bool:
    """True for control nodes: inline, with no timeout, retries, or env.

    Inline short_circuit modes (xcom/template) are control nodes; SQL mode is
    executable and keeps the executable node limit/retry rules.
    """
    if operator in CONTROL_OPERATORS:
        return True
    if operator == SHORT_CIRCUIT_OPERATOR:
        return short_circuit_mode(config) != "sql"
    return False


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
            continue
        node_id = node.get("id")
        if isinstance(node_id, str) and node_id != "":
            return False
    return True


def isolate_operator_node(definition: object, node_id: str) -> dict:
    """One operator node and no edges, so try-run does not walk the graph."""
    nodes = definition.get("nodes") if isinstance(definition, dict) else None
    if not isinstance(nodes, list):
        raise TryNodeMissing(node_id)
    for node in nodes:
        if not isinstance(node, dict) or node.get("id") != node_id:
            continue
        operator = node.get("operator")
        if operator == START_OPERATOR:
            raise StartNodeTryRun(node_id)
        if operator not in OPERATORS and not _is_plugin_operator(operator):
            raise TryNodeNotOperator(node_id)
        snapshot = {"nodes": [dict(node)], "edges": []}
        if isinstance(definition, dict) and isinstance(definition.get("variables"), list):
            snapshot["variables"] = definition["variables"]
        return snapshot
    raise TryNodeMissing(node_id)


def is_branch_operator(operator: object) -> bool:
    """True when a successful node publishes a direct-downstream selection.

    ``python_branch`` and ``sql_branch`` are built in. A custom plugin with
    ``kind: branch`` uses the same selection contract, so the graph walk must
    honour it too.
    """
    if operator in (PYTHON_BRANCH_OPERATOR, SQL_BRANCH_OPERATOR, SHORT_CIRCUIT_OPERATOR):
        return True
    if not isinstance(operator, str):
        return False
    if operator in OPERATORS:
        return False
    from app.services.operators.registry import registry

    return registry.is_branch(operator)


def is_known_operator(operator: object) -> bool:
    """True for ``start``, built-in operators, and currently loaded plugins."""
    if not isinstance(operator, str):
        return False
    if operator == START_OPERATOR or operator in OPERATORS:
        return True
    return _is_plugin_operator(operator)


def unknown_operator_error(definition: object) -> str | None:
    """Refuse a definition that references an unknown or uninstalled operator."""
    if not isinstance(definition, dict):
        return None
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return None
    for node in nodes:
        if not isinstance(node, dict):
            continue
        operator = node.get("operator")
        if not is_known_operator(operator):
            return f"unknown operator: {operator}"
    return None


def _is_plugin_operator(operator: object) -> bool:
    """A registered custom operator may be try-run like a built-in."""
    if not isinstance(operator, str):
        return False
    # Imported lazily so the locked graph module does not import the registry
    # (which imports the operator catalog) at import time.
    from app.services.operators.registry import registry

    return registry.get(operator) is not None


def control_timeout_error(definition: object) -> str | None:
    """Refuse ``timeout_seconds`` on a control node.

    ``start``, ``branch``, and ``empty`` are evaluated inline and have no
    execution time to bound. A deadline there would be silently ignored, so
    validation rejects it instead. An executable node keeps its per-node
    opt-in deadline.
    """
    if not isinstance(definition, dict):
        return None
    raw_nodes = definition.get("nodes")
    if not isinstance(raw_nodes, list):
        return None
    for node in raw_nodes:
        if not isinstance(node, dict):
            continue
        if not is_control_operator(node.get("operator"), node.get("config")):
            continue
        config = node.get("config")
        if not isinstance(config, dict) or "timeout_seconds" not in config:
            continue
        timeout = config.get("timeout_seconds")
        if timeout is None or (isinstance(timeout, str) and timeout.strip() == ""):
            continue
        node_id = node.get("id")
        label = node_id if isinstance(node_id, str) and node_id else "node"
        return f"{label}: control nodes do not support timeout_seconds"
    return None


def limits_error(definition: object) -> str | None:
    """Refuse a definition whose node timeout cannot be used at admission.

    The rules are shared by every executable operator. Control nodes have no
    deadline and keep their own refusal for ``timeout_seconds``. Published
    definitions are checked here; execution still keeps its defensive fallback
    and clamp for old snapshots that already carry a bad value.
    """
    if not isinstance(definition, dict):
        return None
    raw_nodes = definition.get("nodes")
    if not isinstance(raw_nodes, list):
        return None
    for node in raw_nodes:
        if not isinstance(node, dict):
            continue
        if is_control_operator(node.get("operator"), node.get("config")):
            continue
        config = node.get("config")
        if not isinstance(config, dict):
            continue
        problem = config_timeout_error(config)
        if problem is None:
            continue
        operator = node.get("operator")
        label = operator if isinstance(operator, str) and operator else "node"
        return f"{label}: {problem}"
    return None


def env_keys_error(definition: object) -> str | None:
    """Refuse a node whose ``config.env`` contains an invalid env var key."""
    if not isinstance(definition, dict):
        return None
    raw_nodes = definition.get("nodes")
    if not isinstance(raw_nodes, list):
        return None
    for node in raw_nodes:
        if not isinstance(node, dict):
            continue
        config = node.get("config")
        if not isinstance(config, dict):
            continue
        problem = env_keys_config_error(config)
        if problem is None:
            continue
        node_id = node.get("id")
        label = node_id if isinstance(node_id, str) and node_id else "node"
        return f"{label}: {problem}"
    return None


def sql_execute_options_error(definition: object) -> str | None:
    """Refuse ``sql_execute`` nodes that enable both multi-statement and autocommit."""
    if not isinstance(definition, dict):
        return None
    raw_nodes = definition.get("nodes")
    if not isinstance(raw_nodes, list):
        return None
    for node in raw_nodes:
        if not isinstance(node, dict):
            continue
        if node.get("operator") != "sql_execute":
            continue
        config = node.get("config")
        if not isinstance(config, dict):
            continue
        if config.get("allow_multi_statement") is True and config.get("autocommit") is True:
            node_id = node.get("id")
            label = node_id if isinstance(node_id, str) and node_id else "sql_execute"
            return f"{label}: allow_multi_statement and autocommit cannot both be enabled"
    return None


def retry_settings_error(definition: object) -> str | None:
    """Refuse invalid retry settings at admission.

    Executable nodes accept ``max_retries``, ``retry_delay_seconds`` (integer
    0..86400) and ``retry_exponential_backoff`` (boolean). Control nodes are
    evaluated inline and have no retry budget, so an enabled retry setting is
    refused there just like ``timeout_seconds``. The disabled defaults (0 or
    false) stay accepted for serialized definitions that carry them.
    """
    if not isinstance(definition, dict):
        return None
    raw_nodes = definition.get("nodes")
    if not isinstance(raw_nodes, list):
        return None
    for node in raw_nodes:
        if not isinstance(node, dict):
            continue
        config = node.get("config")
        if not isinstance(config, dict):
            continue
        has_retries = "max_retries" in config
        has_delay = "retry_delay_seconds" in config
        has_backoff = "retry_exponential_backoff" in config
        if not has_retries and not has_delay and not has_backoff:
            continue
        node_id = node.get("id")
        label = node_id if isinstance(node_id, str) and node_id else "node"
        operator = node.get("operator")
        if is_control_operator(operator, config):
            if has_retries and not _disabled_retry_value(config.get("max_retries")):
                return f"{label}: control nodes do not support max_retries"
            if has_delay and not _disabled_retry_value(config.get("retry_delay_seconds")):
                return f"{label}: control nodes do not support retry_delay_seconds"
            if has_backoff and config.get("retry_exponential_backoff") not in (None, False):
                return f"{label}: control nodes do not support retry_exponential_backoff"
            continue
        if has_delay:
            delay = config.get("retry_delay_seconds")
            if (
                isinstance(delay, bool)
                or not isinstance(delay, int)
                or delay < 0
                or delay > 86_400
            ):
                return (
                    f"{label}: retry_delay_seconds must be an integer between 0 and 86400"
                )
        if has_backoff:
            backoff = config.get("retry_exponential_backoff")
            if not isinstance(backoff, bool):
                return f"{label}: retry_exponential_backoff must be true or false"
    return None


def _disabled_retry_value(value: object) -> bool:
    """True for the neutral retry defaults (0 or false), never for a string."""
    if value is None or value is False:
        return True
    if isinstance(value, bool):
        return False
    if isinstance(value, (int, float)):
        return value == 0
    return False


def _labels_true_false(labels: list[object]) -> bool:
    return (
        len(labels) == 2
        and labels[0] in ("true", "false")
        and labels[1] in ("true", "false")
        and labels[0] != labels[1]
    )


def branch_edge_error(definition: object) -> str | None:
    """Refuse a labeled branch whose outgoing edges are not true and false.

    The comparison ``branch`` always needs both labels. ``sql_branch`` needs
    them only in its default ``boolean`` mode; ``node_id`` mode selects direct
    downstream ids instead, like ``python_branch``.
    """
    if not isinstance(definition, dict):
        return None
    raw_nodes = definition.get("nodes")
    raw_edges = definition.get("edges")
    if not isinstance(raw_nodes, list) or not isinstance(raw_edges, list):
        return None
    for node in raw_nodes:
        if not isinstance(node, dict):
            continue
        operator = node.get("operator")
        if operator not in (BRANCH_OPERATOR, SQL_BRANCH_OPERATOR):
            continue
        if operator == SQL_BRANCH_OPERATOR:
            config = node.get("config")
            if isinstance(config, dict) and config.get("mode") == "node_id":
                continue
        node_id = node.get("id")
        if not isinstance(node_id, str) or node_id == "":
            continue
        # Count distinct targets, matching the canvas parser: it drops a
        # duplicate source→target edge and keeps the first. A pasted definition
        # with a duplicate edge must not be stricter here than on the canvas.
        labels: list[object] = []
        seen_targets: set[str] = set()
        for edge in raw_edges:
            if not isinstance(edge, dict) or edge.get("source") != node_id:
                continue
            target = edge.get("target")
            if isinstance(target, str) and target != "":
                if target in seen_targets:
                    continue
                seen_targets.add(target)
            labels.append(edge.get("label"))
        if _labels_true_false(labels):
            continue
        return f"{node_id}: {operator} requires outgoing edges labeled true and false"
    return None


def reachable_node_ids(
    definition: object,
    decisions: Mapping[str, str | list[str] | tuple[str, ...]],
) -> set[str] | None:
    """Nodes reachable from roots after branch decisions.

    A comparison ``branch`` or a ``boolean``-mode ``sql_branch`` decision is
    ``"true"`` or ``"false"`` and keeps the edge with that label. A
    ``python_branch`` or ``node_id``-mode ``sql_branch`` decision is a list of
    direct downstream node ids and keeps only edges to those ids. A node that
    has not been decided yet exposes every outgoing edge. Other operators
    always expose every outgoing edge.

    Every branch decision keeps only its selected edges. Excluded children are
    soft-skipped: they settle as ``skipped`` and the skip propagates
    downstream, while a node whose ``trigger_rule`` is ``all_done`` stays
    reachable so it still runs after the skip, matching Airflow trigger rule
    semantics. Returns None when the graph cannot be read.
    """
    if not isinstance(definition, dict):
        return None
    raw_nodes = definition.get("nodes")
    raw_edges = definition.get("edges")
    if not isinstance(raw_nodes, list) or not isinstance(raw_edges, list):
        return None
    operators: dict[str, str] = {}
    node_by_id: dict[str, dict] = {}
    order: list[str] = []
    for node in raw_nodes:
        if not isinstance(node, dict):
            return None
        node_id = node.get("id")
        if not isinstance(node_id, str) or node_id == "":
            return None
        operator = node.get("operator")
        operators[node_id] = operator if isinstance(operator, str) else ""
        node_by_id[node_id] = node
        order.append(node_id)
    outgoing: dict[str, list[tuple[str, str | None]]] = {node_id: [] for node_id in order}
    indegree = {node_id: 0 for node_id in order}
    for edge in raw_edges:
        if not isinstance(edge, dict):
            return None
        source = edge.get("source")
        target = edge.get("target")
        if not isinstance(source, str) or not isinstance(target, str):
            return None
        if source not in outgoing or target not in indegree:
            return None
        label = edge.get("label")
        outgoing[source].append((target, label if isinstance(label, str) else None))
        indegree[target] += 1
    # "live" wins over "skipped"; a node reached live from any selected path
    # runs normally, while skipped nodes only propagate the soft skip.
    states: dict[str, str] = {}
    stack: list[tuple[str, str]] = [
        (node_id, "live") for node_id in order if indegree[node_id] == 0
    ]
    while stack:
        name, state = stack.pop()
        prior = states.get(name)
        if state == "live":
            if prior == "live":
                continue
            states[name] = "live"
        else:
            if prior is not None:
                continue
            states[name] = "skipped"
        if state == "skipped":
            for target, _label in outgoing[name]:
                next_state = (
                    "live"
                    if trigger_rule_of(node_by_id[target]) == "all_done"
                    else "skipped"
                )
                stack.append((target, next_state))
            continue
        operator = operators.get(name)
        decision = decisions.get(name)
        chosen_nodes: set[str] | None = None
        chosen_label: str | None = None
        if operator in (BRANCH_OPERATOR, SQL_BRANCH_OPERATOR) and isinstance(
            decision, str
        ):
            chosen_label = decision
        elif is_branch_operator(operator) and isinstance(
            decision, (list, tuple)
        ):
            chosen_nodes = {item for item in decision if isinstance(item, str)}
        soft_skip = chosen_label is not None or chosen_nodes is not None
        for target, label in outgoing[name]:
            chosen = True
            if chosen_label is not None and label != chosen_label:
                chosen = False
            if chosen_nodes is not None and target not in chosen_nodes:
                chosen = False
            if chosen:
                if states.get(target) != "live":
                    stack.append((target, "live"))
            elif soft_skip:
                next_state = (
                    "live"
                    if trigger_rule_of(node_by_id[target]) == "all_done"
                    else "skipped"
                )
                if states.get(target) != "live":
                    stack.append((target, next_state))
    return {name for name, state in states.items() if state == "live"}


def branch_only_reachable(
    definition: object,
    decisions: Mapping[str, str | list[str] | tuple[str, ...]],
) -> set[str] | None:
    """Reachable nodes when short_circuit selections are ignored.

    A node missing from the full reachability set but present here was skipped
    only by a short_circuit decision rather than by a branch edge.
    """
    operators = operator_map(definition)
    without_short_circuits = {
        source: decision
        for source, decision in decisions.items()
        if operators.get(source) != SHORT_CIRCUIT_OPERATOR
    }
    return reachable_node_ids(definition, without_short_circuits)


def skip_reason(
    definition: object,
    decisions: Mapping[str, str | list[str] | tuple[str, ...]],
    node_id: str,
) -> str:
    """Cause label for a node skipped because a decision excluded it."""
    reachable = branch_only_reachable(definition, decisions)
    if reachable is not None and node_id in reachable:
        return "short_circuit"
    return "branch"


def duplicate_node_id_error(definition: object) -> str | None:
    """Refuse a definition that reuses a node id.

    Node ids are the identity used by edges, attempts, and Clear, so a
    duplicate would silently replace one node in ``node_map``.
    """
    if not isinstance(definition, dict):
        return None
    raw_nodes = definition.get("nodes")
    if not isinstance(raw_nodes, list):
        return None
    seen: set[str] = set()
    for node in raw_nodes:
        if not isinstance(node, dict):
            continue
        node_id = node.get("id")
        if not isinstance(node_id, str) or node_id == "":
            continue
        if node_id in seen:
            return f"duplicate node id: {node_id}"
        seen.add(node_id)
    return None


def cycle_error(definition: object) -> str | None:
    """Refuse a graph with a directed cycle before it can be published.

    Kahn's traversal is used for execution order and appends unvisited nodes on
    a cycle, so publishing must catch the cycle explicitly.
    """
    if not isinstance(definition, dict):
        return None
    raw_nodes = definition.get("nodes")
    raw_edges = definition.get("edges")
    if not isinstance(raw_nodes, list):
        return None
    ids: list[str] = []
    for node in raw_nodes:
        if isinstance(node, dict) and isinstance(node.get("id"), str) and node["id"]:
            ids.append(node["id"])
    if not ids:
        return None
    outgoing: dict[str, list[str]] = {node_id: [] for node_id in ids}
    indegree: dict[str, int] = {node_id: 0 for node_id in ids}
    if isinstance(raw_edges, list):
        for edge in raw_edges:
            if not isinstance(edge, dict):
                continue
            source = edge.get("source")
            target = edge.get("target")
            if source not in outgoing or target not in indegree:
                continue
            outgoing[source].append(target)
            indegree[target] += 1
    ready = [node_id for node_id in ids if indegree[node_id] == 0]
    visited = 0
    while ready:
        node_id = ready.pop(0)
        visited += 1
        for target in outgoing[node_id]:
            indegree[target] -= 1
            if indegree[target] == 0:
                ready.append(target)
    if visited != len(ids):
        return "graph contains a cycle"
    return None


def topological_order(definition: object) -> list[str]:
    """Node ids in dependency order, stable within the definition order.

    Kahn's algorithm with a queue seeded from the definition order. A graph
    with a cycle, or one that cannot be read, keeps every unvisited node at the
    end in definition order rather than dropping it.
    """
    if not isinstance(definition, dict):
        return []
    raw_nodes = definition.get("nodes")
    raw_edges = definition.get("edges")
    if not isinstance(raw_nodes, list):
        return []
    order: list[str] = []
    for node in raw_nodes:
        if isinstance(node, dict) and isinstance(node.get("id"), str) and node["id"]:
            order.append(node["id"])
    if not order:
        return []
    known = set(order)
    outgoing: dict[str, list[str]] = {node_id: [] for node_id in order}
    indegree: dict[str, int] = {node_id: 0 for node_id in order}
    if isinstance(raw_edges, list):
        for edge in raw_edges:
            if not isinstance(edge, dict):
                continue
            source = edge.get("source")
            target = edge.get("target")
            if not isinstance(source, str) or not isinstance(target, str):
                continue
            if source not in known or target not in known:
                continue
            outgoing[source].append(target)
            indegree[target] += 1
    ready = [node_id for node_id in order if indegree[node_id] == 0]
    visited: list[str] = []
    seen: set[str] = set()
    while ready:
        node_id = ready.pop(0)
        if node_id in seen:
            continue
        seen.add(node_id)
        visited.append(node_id)
        for target in outgoing[node_id]:
            indegree[target] -= 1
            if indegree[target] == 0:
                ready.append(target)
    visited.extend(node_id for node_id in order if node_id not in seen)
    return visited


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


def node_map(definition: object) -> dict[str, dict]:
    """Node id -> node object for a well-formed definition; empty otherwise."""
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


def operator_map(definition: object) -> dict[str, str]:
    """Node id -> operator id. Missing or non-string operators map to ``""``."""
    return {
        node_id: operator if isinstance(operator := node.get("operator"), str) else ""
        for node_id, node in node_map(definition).items()
    }


def direct_parents(definition: object, node_id: str) -> set[str]:
    """Direct source nodes of every edge that targets ``node_id``."""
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


def outgoing_labels(definition: object, node_id: str) -> list[object]:
    """Labels of every outgoing edge of ``node_id``, in definition order."""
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


def direct_downstream(definition: object, node_id: str) -> tuple[str, ...]:
    """Target node ids of every outgoing edge, in definition order, deduplicated."""
    if not isinstance(definition, dict):
        return ()
    raw = definition.get("edges", [])
    if not isinstance(raw, list):
        return ()
    targets: list[str] = []
    for edge in raw:
        if not isinstance(edge, dict) or edge.get("source") != node_id:
            continue
        target = edge.get("target")
        if isinstance(target, str) and target not in targets:
            targets.append(target)
    return tuple(targets)


def validate_definition(definition: object) -> str | None:
    """Return the first schema problem of an imported/published graph.

    This is the single graph-schema gate for Task JSON import: it requires a
    well-formed nodes/edges document and then applies the same publish checks
    (display names, input schema, branch edges, control timeouts, limits,
    trigger rules, duplicate ids, and cycles). ``None`` means valid.
    """
    if not isinstance(definition, dict):
        return "definition must be a JSON object"
    nodes = definition.get("nodes")
    edges = definition.get("edges")
    if not isinstance(nodes, list):
        return "definition nodes must be a list"
    if not isinstance(edges, list):
        return "definition edges must be a list"
    for node in nodes:
        if not isinstance(node, dict):
            return "every node must be an object"
        node_id = node.get("id")
        if not isinstance(node_id, str) or node_id.strip() == "":
            return "every node requires a non-empty string id"
        operator = node.get("operator")
        if not isinstance(operator, str) or operator.strip() == "":
            return f"{node_id}: operator is required"
        config = node.get("config")
        if config is not None and not isinstance(config, dict):
            return f"{node_id}: config must be an object"
    for edge in edges:
        if not isinstance(edge, dict):
            return "every edge must be an object"
        source = edge.get("source")
        target = edge.get("target")
        if not isinstance(source, str) or source == "" or not isinstance(target, str) or target == "":
            return "every edge requires string source and target"
    if is_empty_graph(definition):
        return "definition has no nodes"
    name_problem = display_name_error(definition)
    if name_problem:
        return name_problem
    # Imported lazily so this module stays free of import cycles.
    from app.services.run_inputs import input_schema_error
    from app.services.trigger_rules import trigger_rule_error

    for check in (
        branch_edge_error,
        control_timeout_error,
        limits_error,
        env_keys_error,
        sql_execute_options_error,
        retry_settings_error,
        trigger_rule_error,
        duplicate_node_id_error,
        cycle_error,
    ):
        problem = check(definition)
        if problem:
            return problem
    return input_schema_error(definition)
