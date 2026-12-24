"""Attempt identity available to a task-node script."""

from __future__ import annotations

import json
import os


_MACRO_KEYS = (
    "ds",
    "ds_nodash",
    "yesterday_ds",
    "yesterday_ds_nodash",
    "tomorrow_ds",
    "tomorrow_ds_nodash",
    "ts",
    "ts_nodash",
    "logical_date",
    "timezone",
    "trigger_type",
    "dag_name",
)


def get_context() -> dict[str, object]:
    """Return attempt identity plus built-in date and run context macros.

    Identity fields are ``run_id``, ``dag_id``, ``attempt_id``, ``node_id``,
    ``mode``, ``workdir``, ``run_dir``, ``attempt``, and ``retry_index``. Macro
    fields are ``ds``, ``ds_nodash``, ``yesterday_ds``, ``yesterday_ds_nodash``,
    ``tomorrow_ds``, ``tomorrow_ds_nodash``, ``ts``, ``ts_nodash``,
    ``logical_date``, ``timezone``, ``trigger_type``, and ``dag_name``.

    Outside a TaskOps node the fields are ``None`` and ``workdir`` is the
    current directory, which keeps local unit tests simple. ``run_dir`` falls
    back to ``TASKOPS_RUN_DIR`` when absent from ``TASKOPS_CONTEXT_JSON``.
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
    context: dict[str, object] = {
        "run_id": parsed.get("run_id"),
        "dag_id": parsed.get("dag_id"),
        "attempt_id": parsed.get("attempt_id"),
        "node_id": parsed.get("node_id"),
        "mode": parsed.get("mode"),
        "workdir": parsed.get("workdir") or os.getcwd(),
        "run_dir": parsed.get("run_dir") or os.environ.get("TASKOPS_RUN_DIR") or None,
        # 1 on the first try, 2 after one automatic retry. Outside a node the
        # fields are None, like every other identity field.
        "attempt": parsed.get("attempt"),
        "retry_index": parsed.get("retry_index"),
    }
    for key in _MACRO_KEYS:
        context[key] = parsed.get(key)
    return context
