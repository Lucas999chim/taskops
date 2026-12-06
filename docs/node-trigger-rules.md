# Node trigger rules

Every node accepts an optional `trigger_rule`. The default is `all_success`, so
existing snapshots and API clients keep their behaviour without the field.

```json
{
  "id": "join",
  "display_name": "join",
  "operator": "bash",
  "trigger_rule": "none_failed_min_one_success",
  "config": { "command": "echo joined" }
}
```

Publish, debug, dry-run, and try-run accept only the three values below and
return HTTP 422 for anything else.

| Rule | Runs when | Typical use |
| --- | --- | --- |
| `all_success` | Every direct parent succeeded. | Ordinary dependencies. |
| `none_failed_min_one_success` | Every direct parent is terminal, none failed, and at least one succeeded. | `branch` / `python_branch` diamond joins. |
| `all_done` | Every direct parent is terminal, whatever the outcome. | Cleanup, notification, and audit tails. |

## Semantics

- A rule is evaluated only after every direct upstream reaches a terminal state
  (`success`, `failed`, or `cancelled`). A root node has no upstream condition
  and always runs.
- A cancelled node is terminal for its children. The engine walks downstream
  immediately, so a doomed `all_success` join is marked `cancelled` in the same
  pass instead of waiting for the 300 s `no_ready_nodes` stall guard.
- A branch path that was not selected is cancelled. A `none_failed_min_one_success`
  join treats that cancellation as an ignored branch path, not as a failure.
- When a node fails, any `all_success` or `none_failed_min_one_success` node
  that depends on it is cancelled promptly. An `all_done` tail still runs, and
  the run's final status stays `failed`.
- A run with no failed node, whose only cancellations come from unselected
  branch paths or skipped joins, finishes `success`.

## Storage

`run_node_deps.trigger_rule` snapshots the child rule when a run is
materialized. Older rows default to `all_success`; the in-place PostgreSQL
migration adds the column without touching existing rows.

## Frontend

The Design Studio operator inspector shows a **Trigger rule** selector for every
node except `start`. Canvas nodes and Run Detail snapshot nodes show a small
`join` or `all_done` badge when the rule is not the default.
