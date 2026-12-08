"""Attempt identity available to a task-node script."""

from __future__ import annotations

import json
import os


def get_context() -> dict[str, object]:
    """Return ``run_id``, ``dag_id``, ``attempt_id``, ``node_id``, ``mode``,
    ``workdir``, ``attempt``, and ``retry_index``.

    Outside a TaskOps node the identity fields are ``None`` and ``workdir`` is
    the current directory, which keeps local unit tests simple.
    """
    raw = os.environ.get("TASKOPS_CONTEXT_JSON", "").strip()
    parsed: dict[str, object] = {}
    if raw:
        try:
            body = json.loads(raw)
        except json.JSONDecodeError:
            body = {}
        if isinstance(body, dict):
            parsed = body
    return {
        "run_id": parsed.get("run_id"),
        "dag_id": parsed.get("dag_id"),
        "attempt_id": parsed.get("attempt_id"),
        "node_id": parsed.get("node_id"),
        "mode": parsed.get("mode"),
        "workdir": parsed.get("workdir") or os.getcwd(),
        # 1 on the first try, 2 after one automatic retry. Outside a node the
        # fields are None, like every other identity field.
        "attempt": parsed.get("attempt"),
        "retry_index": parsed.get("retry_index"),
    }
