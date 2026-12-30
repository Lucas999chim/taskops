"""Airflow-style per-node ``trigger_rule``.

A node runs only after every direct upstream reaches a terminal state
(``success``, ``failed``, ``cancelled`` or ``skipped``). Three deterministic
rules decide what happens next. They never race: execution reads the persisted
states of the direct parents only, so two workers cannot disagree about the
outcome.

``all_success`` (the default and the behaviour of every stored snapshot
without the field) runs only when every direct parent succeeded. A skipped
parent without a failure or real cancellation skips the node and propagates
that skip downstream; a failed or cancelled parent keeps the existing
cancellation semantics.

``none_failed_min_one_success`` is the branch-join rule. It runs when no direct
parent failed or was cancelled and at least one succeeded; skipped parents are
the branch paths that were not selected. If every parent was skipped, the node
is skipped. Any failed or cancelled parent cancels it.

``all_done`` runs once every direct parent is terminal, whatever the outcome.
It is meant for cleanup and notification tails, including after a failure or a
skip.

The run-level outcome keeps the existing engine semantics: any failed node
leaves the run ``failed`` even when an ``all_done`` tail later succeeds, while
a run whose only non-success nodes are skipped paths still succeeds.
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
Decision = Literal["run", "skip", "cancel", "wait"]

TERMINAL_STATUSES = frozenset({"success", "failed", "cancelled", "skipped"})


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
        if "failed" in values or "cancelled" in values:
            return "cancel"
        if "success" in values:
            return "run"
        return "skip"
    if "failed" in values or "cancelled" in values:
        return "cancel"
    if "skipped" in values:
        return "skip"
    return "run" if all(status == "success" for status in values) else "cancel"


def can_still_run(rule: str, statuses: Iterable[str]) -> bool:
    """Whether a rule can still be satisfied while some parents are live.

    Used to settle an already-doomed node without waiting for its remaining
    parents. ``all_done`` always waits. A terminal failed or cancelled parent
    dooms both failure-sensitive rules, while a skipped parent only dooms
    ``all_success``.
    """
    values = [status for status in statuses if status in TERMINAL_STATUSES]
    if rule == "all_done" or not values:
        return True
    if "failed" in values or "cancelled" in values:
        return False
    if rule == "none_failed_min_one_success":
        return True
    return "skipped" not in values


def cancelled_by_rule(rule: str, statuses: Iterable[str]) -> bool:
    """True when the rule must settle as cancelled.

    A failed or cancelled direct parent cancels the node as soon as it is
    terminal, even while other parents still run. With every parent terminal,
    a pure skip propagation is reported by :func:`skipped_by_rule` instead.
    """
    if rule == "all_done":
        return False
    values = list(statuses)
    terminal = [status for status in values if status in TERMINAL_STATUSES]
    if any(status in {"failed", "cancelled"} for status in terminal):
        return True
    if not terminal or len(terminal) != len(values):
        return False
    return evaluate(rule, values) == "cancel"


def skipped_by_rule(rule: str, statuses: Iterable[str]) -> bool:
    """True when every parent is terminal and the rule resolves to skipped."""
    if rule == "all_done":
        return False
    values = list(statuses)
    if not values or any(status not in TERMINAL_STATUSES for status in values):
        return False
    return evaluate(rule, values) == "skip"
