"""Execute attempts for a run the worker already claimed.

Claim (queued → running) stays in ``app.services.job_claim``. This module runs
the writable node attempts in topological order and finishes the run with
``transition_run``. A background heartbeat refreshes ``heartbeat_at`` for the
claiming worker. If that worker loses the run, it stops without cancelling
attempts unless the run itself is ``cancelled``.

``pass_output_to_downstream`` defaults to false. When the dag flag or the
node flag is true, a successful node publishes ``XCOM {json}`` lines from its
attempt log as a key/value dict for this run. The values are stored in
``attempt_xcom`` for the run, so a later Clear that re-runs only downstream
nodes can still read them. A direct child reads one key with
``{{ xcom.<node_id>.<key> }}`` in ``command``, ``code``, or ``sql``.
Stdout is not copied into env or stdin. Clear does not read the flag.

bash, sql_execute, ssh, python, timedelta, and branch run. The catalog
dispatches each id. An id with no binding fails and does not open a SQL
connection. Python is inline source only. ssh uses a host launch from
``app.services.credentials`` and does not read the plaintext secret.
timedelta waits for ``config.seconds`` in its own process group. branch
compares one upstream pass_output field with a literal and then runs only
the matching ``true`` or ``false`` edge. A ``start`` node succeeds immediately
and, when it has no upstream, runs before the other roots. A graph with no
nodes fails instead of staying running.

A dry-run uses the same order and only checks config and connection
resolution. It does not start bash, python, ssh, sql, or timedelta.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Never

from app.database import get_session_factory, immediate_transaction
from app.errors import InvalidTransition, RunNotFound
from app.models.attempt import Attempt
from app.models.dag import Dag
from app.models.da…d"})
        except TemplateError as exc:
            _cancel_ids([item.id for item in existing])
            return _finish(
                run_id,
                RunStatus.FAILED,
                {"cause": "operator_failed", "reason": exc.reason},
            )
    finally:
        remove_run_directory(dag_id, run_id)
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
    retur…ue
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


def _node_map(definition: object) -> dict[str, dict]:
    return node_map(definition)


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
