"""Airflow-style per-node ``trigger_rule``.

A node runs only after every direct upstream reaches a terminal state
(``success``, ``failed`` or ``cancelled``). Three deterministic rules decide
what happens next. They never race: execution reads the persisted states of
the direct parents only, so two workers cannot disagree about the outcome.

``all_success`` (the default and the behaviour of every stored snapshot
without the field) runs only when every direct parent succeeded. Anything else
cancels the node and propagates that cancellation downstream.

``none_failed_min_one_success`` is the branch-join rule. It runs when no direct
parent failed and at least one succeeded; cancelled parents are the branch
paths that were not selected. If every parent was cancelled, or one failed,
the node is cancelled.

``all_done`` runs once every direct parent is terminal, whatever the outcome.
It is meant for cleanup and notification tails, including after a failure.

The run-level outcome keeps the existing engine semantics: any failed node
leaves the run ``failed`` even when an ``all_done`` tail later succeeds, while
a run whose only cancellations are unselected branch paths still succeeds.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Literal

TRIGGER_RULES = (
    "all_success",
    "none_failed_min_one_success",
    "all_done",
)
DEFAULT_TRIGGER_RULE = "all_success"

TriggerRule = Literal[
    "all_success",
    "none_failed_min_one_success",
    "all_done",
]
Decision = Literal["run", "cancel", "wait"]

TERMINAL_STATUSES = frozenset({"success", "failed", "cancelled"})


def trigger_rule_of(node: object) -> str:
    """The node's rule, defaulting when the field is absent or malformed.

    Stored snapshots are immutable and may predate the field, so execution
    always falls back to ``all_success`` rather than refusing an old version.
    Validation refuses a malformed new definition before it is stored.
    """
    if not isinstance(node, dict):
        return DEFAULT_TRIGGER_RULE
    rule = node.get("trigger_rule")
    if isinstance(rule, str) and rule in TRIGGER_RULES:
        return rule
    return DEFAULT_TRIGGER_RULE


def trigger_rule_error(definition: object) -> str | None:
    """Refuse an invalid explicit ``trigger_rule``.

    An absent field is the default. Present values must be one of the three
    supported rules; ``null`` and an unknown string are both refused so a typo
    cannot silently become ``all_success``.
    """
    if not isinstance(definition, dict):
        return None
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return None
    for node in nodes:
        if not isinstance(node, dict) or "trigger_rule" not in node:
            continue
        rule = node.get("trigger_rule")
        if isinstance(rule, str) and rule in TRIGGER_RULES:
            continue
        node_id = node.get("id")
        label = node_id if isinstance(node_id, str) and node_id else "node"
        supported = ", ".join(TRIGGER_RULES)
        return f"{label}: trigger_rule must be one of {supported}"
    return None


def evaluate(rule: str, statuses: Iterable[str]) -> Decision:
    """Decide a node from the terminal states of its direct parents.

    ``wait`` means at least one parent is still queued or running. A node with
    no parents always runs: a root has no upstream condition to satisfy.
    """
    values = list(statuses)
    if not values:
        return "run"
    if any(status not in TERMINAL_STATUSES for status in values):
        return "wait"
    if rule == "all_done":
        return "run"
    if rule == "none_failed_min_one_success":
        if "failed" in values:
            return "cancel"
        return "run" if "success" in values else "cancel"
    return "run" if all(status == "success" for status in values) else "cancel"


def can_still_run(rule: str, statuses: Iterable[str]) -> bool:
    """Whether a rule can still be satisfied while some parents are live.

    Used to cancel an already-doomed node without waiting for its remaining
    parents. ``all_success`` is doomed by any terminal non-success parent and
    ``none_failed_min_one_success`` by any failure. ``all_done`` always waits.
    """
    values = [status for status in statuses if status in TERMINAL_STATUSES]
    if rule == "all_done" or not values:
        return True
    if rule == "none_failed_min_one_success":
        return "failed" not in values
    return all(status == "success" for status in values)


def cancelled_by_rule(rule: str, statuses: Iterable[str]) -> bool:
    """True when the rule is already impossible, even if parents still run."""
    if not can_still_run(rule, statuses):
        return True
    values = list(statuses)
    if not values or any(status not in TERMINAL_STATUSES for status in values):
        return False
    return evaluate(rule, values) == "cancel"
