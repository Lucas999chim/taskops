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
| `all_success` | Every direct parent succeeded; a skipped parent skips the node, while a failed or cancelled parent cancels it. | Ordinary dependencies. |
| `none_failed_min_one_success` | Every direct parent is terminal, none failed or was cancelled, and at least one succeeded; an all-skipped set skips the node. | `branch` / `python_branch` diamond joins. |
| `all_done` | Every direct parent is terminal (including skipped or cancelled), whatever the outcome. | Cleanup, notification, and audit tails. |

## Semantics

- A rule is evaluated only after every direct upstream reaches a terminal state
  (`success`, `failed`, `cancelled`, or `skipped`). A root node has no upstream
  condition and always runs.
- A skipped or cancelled node is terminal for its children. The engine walks
  downstream immediately, so a doomed `all_success` join is settled in the same
  pass instead of waiting for the 300 s `no_ready_nodes` stall guard.
- A branch path that was not selected is `skipped`, not `cancelled`. A
  `none_failed_min_one_success` join treats skipped parents as ignored branch
  paths (it runs when another parent succeeds); if every parent is skipped, the
  join is skipped too.
- Trigger rule propagation: `all_success` skips when its terminal parents have
  a skipped one and no failed or cancelled one, and cancels when any parent
  failed or was cancelled. `none_failed_min_one_success` runs when no parent
  failed or was cancelled and at least one succeeded; it skips when all parents
  were skipped and cancels when any parent failed or was cancelled. `all_done`
  runs after every parent is terminal, including skipped parents.
- When a node fails, any `all_success` or `none_failed_min_one_success` node
  that depends on it is cancelled promptly. An `all_done` tail still runs, and
  the run's final status stays `failed`.
- A real user Cancel still marks the run and its nodes `cancelled`. A run with
  no failed node, whose nodes are all `success` or `skipped`, finishes
  `success`.

## Storage

`run_node_deps.trigger_rule` snapshots the child rule when a run is
materialized. Older rows default to `all_success`; the in-place PostgreSQL
migration adds the column without touching existing rows.

## Frontend

The Design Studio operator inspector shows a **Trigger rule** selector for every
node except `start`. Canvas nodes and Run Detail snapshot nodes show a small
`join` or `all_done` badge when the rule is not the default.
