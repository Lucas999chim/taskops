# ADR-0001: Node-level concurrency for DAG runs

- **Status:** Proposed — needs Lucas's decision before implementation
- **Date:** 2026-12-04
- **Deciders:** Lucas (owner)
- **Scope:** `task-orchestrator` worker, PostgreSQL metadata database, API, run-detail UI
- **Base:** `main` @ `4389012`
- **This PR:** documentation only. No code, schema, configuration, CI, or compose changes.

> **Update 2026-12-13 (RFC-1 PR #3):** `NODE_LEVEL_CONCURRENCY` now defaults to
> `1`; `0` remains the emergency rollback to the sequential executor. The
> phased rollout notes below describe the original gated design.

## Summary

Today a worker claims one whole run and executes its nodes sequentially. This ADR proposes
making the **node** the unit of scheduling. Nodes fall into two classes: **control nodes**
(`start`, `branch`, `empty`) are evaluated inline in microseconds with no child process, no
slot, and no timeout; **executable nodes** (every operator task) run in their own process group, hold a slot,
and can be timed out and killed. Any worker may claim any *ready* node of any running run. A run
can execute several independent executable nodes at once, bounded by a per-run cap (default 4),
a per-worker slot count (default 4), and a global cap (default 16). Run admission
(`Dag.concurrency`) is unchanged.

The change was introduced gated by `NODE_LEVEL_CONCURRENCY=1`, default **off**; it now defaults
**on** (RFC-1 PR #3). With the flag at `0`, the existing run-level claim and sequential executor
remain the only path. With it at `1`, new runs snapshot `node_mode=1` and use the node executor;
in-flight old runs finish on the sequential path.

Two requirements drive the design:

1. **Hard timeout and hard cancel.** A node that exceeds its configured execution timeout, or
   whose run is cancelled, is actually terminated: `SIGTERM` to the whole process group, a grace period
   (5 seconds for timeout, 2 seconds for cancel), then `SIGKILL` to the whole group. Waiting for
   the operator to finish on its own is not acceptable. Timeout is **opt-in**: the default is no
   deadline, not 60 seconds.
2. **Only the worker can kill the process.** The API process does not own the worker's child
   processes. The API writes a cancel flag/state to PostgreSQL; the worker watches it with low
   latency and performs the kill itself.

The design is **PostgreSQL-only**. SQLite removal is a separate prerequisite implementation;
this ADR assumes it is done and does not add SQLite branches or dual-dialect tests.

## Context

### Current execution path

1. `backend/app/worker.py::poll_once()` ticks schedules, recovers stale runs, sweeps run
   directories, then calls `claim_next_job()`.
2. `backend/app/services/job_claim.py::claim_next_job()` selects the oldest `queued` run and,
   inside `immediate_transaction()`, moves it to `running`, storing `runs.worker_id` and
   `runs.heartbeat_at`.
3. `backend/app/services/execution.py::execute_claimed_run()` materializes one `Attempt` per
   node (when the run has none), then loops `_pick()` → `_run_node()` in topological order.
   `_pick()` only returns a node when every direct parent is already finished and the node is
   still reachable after branch decisions; the loop runs to completion before returning.
4. `Heartbeat` refreshes `runs.heartbeat_at` every 5 seconds. `recover_stale_runs()` marks a
   running run failed when its heartbeat is older than `WORKER_STALE_TIMEOUT_SECONDS` (default
   60), with `cause=stale_heartbeat`. There is no automatic requeue; Clear is the retry path.
5. `Dag.concurrency` limits how many formal runs of one task may be `queued` or `running`. It
   does not limit nodes inside a run.
6. `connection_slots` limits concurrent use of one Data Source / Host / HTTP / SMTP connection.
   Today it also has a unique index that allows only **one held slot per run**, because a run
   executes one node at a time.
7. Debug, try-run, and dry-run execute on demand inside the API request through
   `_execute_on_demand()`; they use the same sequential executor.
8. Operators already use process groups for bash, python, ssh, and timedelta
   (`start_new_session=True`, `os.killpg`), but the kill is an immediate `SIGKILL` with no
   graceful `SIGTERM` phase. SQL, HTTP, SFTP, and branch/start run in the worker process, and SQL
   cancellation is a best-effort driver call. The current timeout does not guarantee that a
   process tree is dead.

### Does a long run block a worker?

**Yes, today.** `poll_once()` calls `execute_claimed_run()` synchronously, so the worker process
does not poll or claim another run until the whole DAG finishes. A run containing one slow SSH
or SQL node holds a worker for that node's entire duration; other queued runs wait for a free
worker process. Adding worker replicas helps, but each long run still consumes a whole replica.

With node-level slots, a long node occupies **one slot and one child process group**, not the
whole worker. Other slots keep claiming and executing other ready nodes, including nodes of
other runs. This reduces the blast radius but does not remove it:

- A linear DAG (width 1) is still serial by definition.
- Four long independent nodes saturate a 4-slot worker; add replicas for more throughput.
- PostgreSQL is the only supported metadata database after the prerequisite; there is no SQLite
  write bottleneck to design around.
- Process-per-node adds spawn/IPC overhead. It is small compared with typical operator duration,
  but it matters for very short `start`/`branch`/`empty` nodes; a later optimization may run pure nodes
  in-process if Lucas accepts a different kill guarantee for them.

### Why this ADR is PostgreSQL-only

Lucas has decided that SQLite is no longer supported: PostgreSQL is the default and the only
supported metadata database. It is a stable open-source database that matches the product's
needs — row locks, `SKIP LOCKED`, `LISTEN/NOTIFY`, `JSONB` — and maintaining a second dialect
adds no product value. Node-level scheduling wants features that are natural in PostgreSQL and
awkward to emulate:

- `SELECT ... FOR UPDATE SKIP LOCKED` for concurrent claims without a global lock;
- `LISTEN/NOTIFY` as an optional low-latency cancel channel;
- row locks for per-run serialization and a single-row counter for the global cap.

The prerequisite removal of SQLite (code paths, tests, CI matrix, compose, docs) is a separate
implementation and is **not** part of this docs-only PR. This ADR designs only the PostgreSQL
path. See §9.4.

## Decision

Adopt **node-level scheduling** behind a feature flag:

1. An `Attempt` row is the unit of claim and the holder of a per-node lease.
2. A worker process runs `WORKER_NODE_SLOTS` executable slot threads (default 4) plus a control
   lane. Each slot claims one ready **executable** node, spawns a **node runner child process**
   in its own session/process group, monitors it, and writes the terminal status with a
   lease-guarded compare-and-set. **Control nodes** are claimed and evaluated inline by the
   control lane in a short transaction; they never spawn a child, never take a slot, and have no
   timeout or kill path.
3. The node runner executes the operator and any operator subprocesses inside its process group.
   Timeout and cancel kill the whole group with `SIGTERM` → grace (2s cancel / 5s timeout) →
   `SIGKILL`. Control nodes only write a status/edge; there is no process to kill.
4. The API never kills a worker process. Cancel writes `runs.status='cancelled'` and
   `attempts.cancel_requested_at`; the worker slot polls every 200 ms by default (optionally
   woken by `LISTEN/NOTIFY`) and performs the kill.
5. Readiness is derived from a materialized `run_node_deps` table, not by parsing the DAG JSON
   on every poll.
6. Per-run, per-worker, and global caps are enforced in the short claim transaction. PostgreSQL
   uses row locks, `SKIP LOCKED`, and a single-row global counter; the old single global advisory
   lock is not used for node claims.
7. A node failure isolates only its own downstream: an independent parallel branch keeps running,
   an `all_done` tail still runs, and the run ends `failed` once nothing executable is left. Only
   queued nodes whose `trigger_rule` can no longer be satisfied are skipped or cancelled according to their parent statuses. Node retries are
   opt-in (`max_retries`, default 0) and do not apply to timeouts in Phase 1.
8. A stale node lease marks that node failed (not automatically requeued), matching today's
   stale-run semantics. The run keeps its independent branches alive and then fails.
9. `NODE_LEVEL_CONCURRENCY=0` preserves the current behaviour exactly. `runs.node_mode` is
   snapshotted per run, so changing the flag does not change an in-flight run.

## 1. Current state vs target

| Area | Current (run-level claim) | Target (node-level claim) |
| --- | --- | --- |
| Unit of work | One run | One ready node |
| Execution unit | Worker thread, some operators in subprocess groups | Control nodes inline; executable nodes in a child process group |
| Worker occupancy | Whole run | One slot + one child group per executable node; control nodes inline |
| Parallelism inside a run | None | Up to `NODE_MAX_PARALLEL_PER_RUN` |
| Run ownership | `runs.worker_id` + `runs.heartbeat_at` | Per-node `lease_owner` + lease expiry |
| Readiness | In-memory `_pick()` over attempts | SQL anti-join over `run_node_deps` |
| Branch decisions | In-memory `decisions` dict | Persisted `attempts.selected_edge` |
| Stale handling | Whole run failed | Node failed, then run fails once nothing else can run |
| Timeout | Best-effort, no guaranteed tree kill | Executable nodes only: opt-in deadline; `SIGTERM` → 5s grace → `SIGKILL` to `-pgid` |
| Cancel | Best-effort `CancelWatch` | DB flag + worker watcher + group kill |
| Connection slots | One held slot per run | One held slot per attempt |
| Retry | Clear only | Optional per-node `max_retries`, then failure isolation |
| Metadata DB | SQLite and PostgreSQL | PostgreSQL only (after prerequisite) |
| Feature flag | None | `NODE_LEVEL_CONCURRENCY`, default 1 (`0` rolls back) |

### Benefits

- A long run no longer monopolizes a worker process; only one slot is busy.
- Independent branches of a DAG make progress concurrently, reducing wall-clock time for wide
  graphs.
- Per-run and global caps prevent one wide DAG from starving the queue.
- Per-node leases localize failure: a crashed worker loses one node lease, not the run's whole
  heartbeat.
- Timeout and cancel are real: the whole process tree is terminated, not just a direct child.
- The change is additive and reversible: schema changes are nullable/defaulted, and the old
  executor remains for `node_mode=0` runs.

### Costs and risks

- More moving parts: claims, leases, node runner processes, finalization, and stale recovery
  become per node.
- Duplicate external side effects are possible if a worker dies after an operator acted but
  before it committed success. The design chooses at-most-once by default (stale = failed, no
  auto-requeue), not exactly-once.
- Process-per-node adds spawn and IPC overhead; the worker must manage child lifecycles,
  reaping, and orphan prevention.
- The connection gate's current per-run uniqueness must be relaxed, and its sweep/close scope
  must become per-attempt.
- XCom, input scopes, and log redaction currently assume one run executes on one thread; all
  three need per-node isolation.
- UI polling and run-detail rendering must tolerate several running nodes at once.
- The PostgreSQL-only prerequisite is a real migration project; node-level work must not start
  until it lands.

## 2. Execution model: inline control nodes, process-group executable nodes

### 2.1 Two node classes

Node-level scheduling does not mean every node gets a process. The DAG has two classes:

| Class | Operators | Execution | Slot | Timeout / kill |
| --- | --- | --- | --- | --- |
| **Control** | `start`, `branch`, `empty` | Inline in the worker, microseconds | No slot | No timeout, no process to kill |
| **Executable** | `bash`, `sql_execute`, `sql_check`, `sql_branch`, `ssh`, `python`, `python_branch`, `timedelta`, `http`, `sftp`, `send_email`, ... | One child process group | One executable slot | Opt-in timeout; `SIGTERM` → grace → `SIGKILL` |

A **control node** is pure scheduling logic. `start` and `empty` succeed immediately. `branch`
reads its parent's current pass/output, chooses the `true` or `false` edge, writes
`selected_edge`, and prunes the unchosen subtree. Both are evaluated in the same short transaction that claims the
attempt, so they are idempotent and never expose a visible `running` state. A control node that
is queued when its run is cancelled is simply marked `cancelled`; there is no process to signal.

An **executable node** is the unit that can take real time or have external side effects. Its
execution unit is a child process group: the worker slot spawns a node runner with
`start_new_session=True`, so it is the leader of a new session and process group (`pgid == pid`).
Every operator subprocess stays in that group. Killing `-pgid` therefore kills the runner,
bash/python/ssh children, and their descendants.

Why not a thread-only model for executable nodes: the API cannot signal a thread in another
process, SQL/HTTP/SFTP operators run inside the worker, and `SIGKILL` of one thread is not
possible. A process group is the smallest unit the worker can reliably terminate. A process per
executable node also isolates operator crashes and memory from the worker.

Cost: one `fork`/`exec` per **executable** node. Control nodes no longer pay that cost; the
remaining per-executable-node spawn/IPC overhead is small relative to a real operator task.

### 2.2 Node runner lifecycle (executable nodes)

```
control lane (inline, no child):
  claim one ready control attempt in a short transaction
  start/empty -> success; branch -> read parent output, write selected_edge, prune
  write terminal status; commit
  never increments the slot/global counter

slot thread (executable only):
  claim node (attempt_id, run_id, node_id)
  create job spec (attempt_id, run_id, node_id; no secrets on argv)
  spawn node runner: python -m app.services.node_runner
      start_new_session=True
      stdin=PIPE, stdout=PIPE, stderr=STDOUT
  record pgid = child.pid
  loop:
    reap child / wait timeout
    every NODE_CANCEL_POLL_MS: check run status, attempt cancel flag, lease ownership
  on exit: read result JSON from the pipe
  on timeout/cancel/lost lease: terminate_process_group(pgid)
  apply status CAS; publish XCom from the attempt log
  release global counter if the attempt was running
```

The node runner (executable nodes only):

- loads the run/version/attempt from PostgreSQL and resolves inputs/credentials itself; secrets
  are never passed on the command line or in an environment variable visible to other processes;
- writes the attempt log to the existing `logs/{dag_id}/{run_id}/{attempt_id}.log`;
- runs exactly one executable operator;
- returns `{status, message, selected_edge}` as JSON on the result pipe;
- never writes the attempt's terminal status; the slot thread owns the lease compare-and-set.

The parent slot applies the result after the child exits. If the child wrote a success but the
parent lost the lease, the parent discards the result and logs `lease lost` (§6.4).

### 2.3 Killing the tree (executable nodes)

Only executable nodes have a process group. Control nodes have no process, so there is nothing
to signal; cancelling one is a status update. For executable nodes the only supported kill
sequence is:

```
terminate_process_group(pgid, grace_seconds):
  os.killpg(pgid, SIGTERM)
  wait up to grace_seconds for the group to exit
  if still alive:
    os.killpg(pgid, SIGKILL)
  reap the leader and any remaining group members
```

Details:

- `grace_seconds` is `CANCEL_KILL_GRACE_SECONDS` (default 2) for a user cancel and
  `TIMEOUT_KILL_GRACE_SECONDS` (default 1, capped at 1 second) for a timeout. A timeout is
  capped so a node that ignored `SIGTERM` releases its worker slot promptly; cancel keeps its
  own grace.
- `pgid` is the node runner's pid because it called `start_new_session=True`.
- Operator subprocesses must **not** call `start_new_session=True` in node mode. They inherit the
  node runner's process group, so one `killpg` reaches the whole tree. The existing bash, python,
  ssh, and timedelta code currently creates a new session; the node-mode context must disable
  that (`new_session=False`) so descendants stay in the runner's group.
- A child that traps `SIGTERM` still dies at `SIGKILL` after the grace period. The grace period
  exists so a well-behaved operator can flush logs or close a database transaction.
- After the leader exits, call `killpg(pgid, SIGKILL)` once more to catch descendants that
  outlived it; ignore `ProcessLookupError`.
- `SIGTERM` is sent to the group, not only the leader, so `bash -c 'sleep 100 & wait'` and its
  children all receive it.

### 2.4 Operator subprocesses

- In node mode, the runner is the session leader; operator subprocesses inherit its group.
- The runner sets resource limits before exec (reuse `rlimit_preexec`/`Budget`), so every
  descendant inherits them.
- SQL, HTTP, SMTP, and SFTP operators run inside the runner process; killing the runner closes
  their connections. The SQL runner also sets a driver statement timeout and installs a
  `SIGTERM` handler that calls `connection.cancel()`/`interrupt()` before exiting, so a
  well-behaved database query stops before `SIGKILL`.
- `start`, `branch`, and `empty` do **not** run inside the runner; they are control nodes
  evaluated inline (§2.1). Only executable operators cross the process boundary.

### 2.5 Worker death and orphan prevention

If the worker process dies, an executable node runner and its children must not become orphaned
side effects. A control node is evaluated inside a database transaction; if the worker dies, the
transaction rolls back and the node stays queued for another worker.

- The node runner sets Linux `prctl(PR_SET_PDEATHSIG, SIGKILL)` immediately after start, then
  checks `os.getppid()`; if the parent already died, it exits.
- Operator subprocesses set the same parent-death signal in `preexec_fn`, so if the runner dies
  they are killed too. (The signal is not inherited across `fork`, so it must be set per child.)
- The deployment target is Linux (containers); on a platform without `PR_SET_PDEATHSIG`, the
  design does not claim orphan safety and the deployment is unsupported.
- If the worker dies after the operator has external side effects but before success is
  committed, the node is failed by the stale-lease sweep; this is the at-most-once boundary.

### 2.6 Timeout (executable nodes only)

- **Control nodes reject a timeout.** `start`, `branch`, and `empty` have no execution time to bound;
  validation fails with a clear error if a control node sets `timeout_seconds`. `max_retries`
  is likewise not applicable to control nodes.
- **Executable nodes default to none.** `NODE_DEFAULT_TIMEOUT_SECONDS` defaults to `0`, meaning
  no deadline. A node with no explicit timeout may run for as long as it needs. This matches the
  product reality that tasks are not always short.
- **Per-node opt-in.** A node may set `config.timeout_seconds`. When it is greater than zero, it
  is the node's deadline, clamped to `OPERATOR_TIMEOUT_MAX_SECONDS` (default `86400`, raised
  from `3600`). Setting a timeout is a deliberate per-node decision.
- **Precedence (all modes):** node `config.timeout_seconds` > `NODE_DEFAULT_TIMEOUT_SECONDS`
  > `OPERATOR_TIMEOUT_SECONDS` > no deadline. `OPERATOR_TIMEOUT_SECONDS` defaults to `0` in
  **both** node mode and legacy mode, so neither path cuts a long task by default. If an
  existing deployment explicitly sets it above zero, it is only a fallback; any non-zero
  node/default/legacy deadline is clamped to `OPERATOR_TIMEOUT_MAX_SECONDS`.
- For an executable node, the timeout starts when the node transitions to `running` (after
  claim), so connection-seat waiting counts against it when a deadline exists. With no deadline,
  there is no clock at all. Control nodes have no clock.
- **Implementation note:** `_timeout()` currently returns a float and treats `0` as "fall back to
  the setting"; it must become `float | None`, with `None` meaning unbounded. `Budget` and the
  process-group wait must accept an unbounded mode; `Budget.start(0)` would otherwise mark every
  node as already expired.
- On expiry, the slot calls `terminate_process_group(pgid, TIMEOUT_KILL_GRACE_SECONDS)`:
  `SIGTERM`, a grace of at most 1 second, `SIGKILL`.
- The attempt is marked `failed` with `failure_cause='timeout'`, and failure isolation runs (§5.1).
- Timeouts do **not** consume `max_retries` in Phase 1. Lucas's instruction is timeout → failed
  cause=timeout → failure isolation; a future phase may make timeout retryable.
- Log lines record the deadline (or `no deadline`), the `SIGTERM`, the grace period, and the
  `SIGKILL` so an operator author can see why the process died.
- **No-deadline risk:** a hung node can occupy a slot indefinitely. This is observable through
  slot occupancy and running-duration metrics; operators that need a bound opt in per node. The
  design does not add a hidden default to protect against this — that would recreate the 60-second
  surprise Lucas rejected.

### 2.7 Cancel control channel

The API cannot kill a worker's child. The control channel is PostgreSQL:

1. `POST /runs/{id}/cancel` runs one transaction:
   - set `runs.status='cancelled'` (terminal, as today);
   - set every queued current attempt to `cancelled`;
   - set `attempts.cancel_requested_at=now()` on every running attempt.
2. Commit, then return immediately. The API does not wait for processes.
3. Each worker slot polls every `NODE_CANCEL_POLL_MS` (default **200 ms**, range 50–2000):
   - `runs.status` for its run;
   - `attempts.cancel_requested_at` for its attempt;
   - its own lease ownership (`lease_owner`, `lease_expires_at`).
4. For an executable attempt, the slot calls `terminate_process_group(pgid,
   CANCEL_KILL_GRACE_SECONDS)` and marks the attempt `cancelled` with
   `failure_cause='cancelled'`. A control attempt has no process: the cancel transaction simply
   marks it `cancelled` (or, if evaluation already committed, leaves its success as history).
   The run is already `cancelled`.
5. If the slot lost its lease (stale sweep or another worker), it kills the child but does not
   write a terminal status; the new owner/sweeper owns the row.

**Optional push.** The same transaction may `NOTIFY node_cancel, '<run_id>'`. Each worker keeps
one dedicated session connection with `LISTEN node_cancel`; a notification wakes the slot
immediately instead of waiting for the next 200 ms poll. The 200 ms poll **remains mandatory**:
`LISTEN` needs a dedicated connection, transaction-mode PgBouncer breaks it, and a dropped
connection misses notifications. Push only removes the poll wait; it is never the sole cancel
mechanism.

### 2.8 Worst-case latency and failure modes

| Event | Path | Worst-case latency |
| --- | --- | --- |
| Control node cancel | Cancel transaction marks it `cancelled`; no process to kill | immediate (next transaction) |
| Timeout (executable) | Slot deadline → `SIGTERM` → 5s grace → `SIGKILL` | deadline + 5s + scheduling |
| Cancel (polling) | API commit → next 200 ms poll → `SIGTERM` → 2s grace → `SIGKILL` | ~0.2s + 2s + scheduling |
| Cancel (`LISTEN/NOTIFY`) | API commit + `NOTIFY` → listener → `SIGTERM` → 2s grace → `SIGKILL` | ~10–50 ms + 2s + scheduling |
| Worker killed | `PR_SET_PDEATHSIG` kills runner/children | immediate on parent death |
| API killed | Cancel state is either committed or not; worker acts on committed state | as above |
| PostgreSQL down | Worker cannot read cancel; heartbeat fails; process may continue | degraded; see below |
| Worker killed before PDEATHSIG is set | Small race window; stale lease sweep fails the node | lease TTL |

Most subprocesses die on `SIGTERM` immediately, so the perceived cancel latency is usually close
to the poll interval, not the full grace period. The 200 ms poll is the baseline; `NOTIFY` is an
optional accelerator. A missed notification is a latency regression, never a correctness bug,
because the poll still sees the committed cancel state.

If PostgreSQL is unavailable, the worker cannot see a cancel or refresh its lease. The child may
continue until the database returns; then the lease is stale and the node is failed. This is a
degraded mode, not a silent success; operators should have their own server-side timeouts where
possible.

## 3. Data model (PostgreSQL)

### 3.1 Reuse `Attempt` as the node execution unit

`Attempt` already has everything a node execution needs: `run_id`, `node_id`,
`attempt_number`, `status`, `log_path`, `read_only`, and per-attempt log files. Clear already
creates a new attempt generation and marks old rows read-only. Reusing `Attempt` avoids a
second queue table and keeps `/runs/{id}`, logs, XCom, and Clear compatible.

`attempt_number` stays the **Clear generation**. Node retries use a separate `retry_index`, so a
retry does not look like a Clear to the UI or to `attempts_match_run()`.

### 3.2 Schema changes

All changes are additive and nullable or defaulted. No table rebuild is required for `attempts`
or `runs`.

**`attempts` — new columns**

| Column | Type | Null/default | Purpose |
| --- | --- | --- | --- |
| `lease_owner` | `VARCHAR(255)` | `NULL` | Worker identity holding the node lease |
| `lease_expires_at` | `TIMESTAMPTZ` | `NULL` | Lease deadline; stale when `<= now()` |
| `heartbeat_at` | `TIMESTAMPTZ` | `NULL` | Last heartbeat from the lease owner |
| `retry_index` | `INTEGER` | `NOT NULL DEFAULT 0` | 0 for the first try, 1..N for retries |
| `selected_edge` | `VARCHAR(16)` | `NULL` | `true`/`false` written by a branch node |
| `failure_cause` | `VARCHAR(64)` | `NULL` | `operator_failed`, `timeout`, `cancelled`, `stale_lease`, ... |
| `cancel_requested_at` | `TIMESTAMPTZ` | `NULL` | Set on running attempts during a user cancel |

**`attempts` — new indexes**

| Index | Columns | Purpose |
| --- | --- | --- |
| `ix_attempts_ready` | `(run_id, status, read_only)` | Ready and cap-count queries |
| `ix_attempts_lease` | `(status, lease_expires_at)` | Stale-lease sweep |
| `ix_attempts_owner` | `(lease_owner, status)` | One batched heartbeat update per worker |

**`runs` — new columns**

| Column | Type | Null/default | Purpose |
| --- | --- | --- | --- |
| `node_mode` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Snapshot: this run uses the node executor |
| `node_max_parallel` | `INTEGER` | `NULL` | Snapshot of the per-run cap at activation |
| `last_progress_at` | `TIMESTAMPTZ` | `NULL` | Claim/completion heartbeat for the stall guard |

Add `ix_runs_node_mode` on `(status, node_mode)` for run activation and the completion sweep.

**`runtime_counters` — one row for the global cap**

| Column | Type | Null/default | Purpose |
| --- | --- | --- | --- |
| `id` | `INTEGER` PK | always `1` | Single row |
| `running_nodes` | `INTEGER` | `NOT NULL DEFAULT 0` | Approximate global running-node count |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | Reconciliation timestamp |

The counter is incremented atomically on claim and decremented on terminal transition. A sweep
reconciles it to `COUNT(*)` of running attempts at startup and periodically, so a crashed worker
cannot leak capacity forever.

**Current attempt per node**

A node can have several non-read-only rows: the failed original and one or more retries. The
**current attempt** for `(run_id, node_id)` is the row with the highest
`(attempt_number, retry_index)`. Readiness, cap counts, and finalization use current attempts
only; superseded failed retries stay as history and must not fail a run that later succeeded.
The `node_id IS NULL` placeholder attempt is infrastructure, not a graph node, and is ignored by
readiness/finalization except when the run itself is terminalized.

**New table `run_node_deps`**

| Column | Type | Null/default | Purpose |
| --- | --- | --- | --- |
| `id` | `BIGSERIAL` PK | autoincrement | Row identity |
| `run_id` | `BIGINT` FK `runs.id` | `NOT NULL` | Run snapshot |
| `node_id` | `VARCHAR(255)` | `NOT NULL` | Child node |
| `parent_node_id` | `VARCHAR(255)` | `NOT NULL` | Direct parent |
| `edge_label` | `VARCHAR(16)` | `NULL` | `true`/`false` for branch parents |
| `parent_is_branch` | `BOOLEAN` | `NOT NULL DEFAULT FALSE` | Readiness rule selector |
| unique | `(run_id, node_id, parent_node_id)` | | One row per edge |
| index | `(run_id, node_id)` | | Anti-join lookup |

Rows are materialized once per run from `DagVersion.definition.edges` when the first attempts
are created. Clear reuses them because the graph snapshot is immutable; only new attempts are
created. A node with no parents has no rows and is a root.

**`connection_slots` — relax the run-level uniqueness**

Drop `uq_connection_slots_one_held_per_run`. `attempt_id` is already unique, so one attempt
cannot hold two seats. Replace the dropped index with a non-unique `(run_id, state)` index for
the sweeper. The per-connection limit itself is unchanged.

### 3.3 Run mode snapshot

`runs.node_mode` is set when the run is queued (formal/scheduled), from
`NODE_LEVEL_CONCURRENCY` at that moment. `runs.node_max_parallel` snapshots
`NODE_MAX_PARALLEL_PER_RUN` at activation. This makes a run's scheduling mode stable even if the
environment changes mid-run, and lets old runs finish on the sequential path after a flag flip.

Debug, try-run, and dry-run keep `node_mode=0` in Phase 1. They execute inside the API request
and are short-lived; changing them adds no value to the first delivery.

### 3.4 Node state machine

The status values stay exactly the existing five. `ready` is **derived**, not stored, so there is
no new mutable state to migrate or reconcile.

```
queued ──claim──> running ──success──> success
   │                 │
   │                 ├──failed──> failed (operator_failed | timeout | stale_lease)
   │                 ├──skipped──> skipped (TaskSkipException | soft_fail timeout)
   │                 └──cancelled──> cancelled (cancel_requested)
   ├──branch prune / skipped trigger rule──> skipped
   ├──run cancel / failed-parent rule──> cancelled
   └──stale lease──> failed (cause=stale_lease)
```

Rules:

- `queued → running` is a lease-guarded compare-and-set; exactly one worker wins.
- `running → success|failed|cancelled` is also lease-guarded. A worker that lost its lease must
  not write a terminal status.
- `queued → skipped` covers branch-excluded nodes and trigger-rule skip propagation; `queued → cancelled` covers run cancel and unsatisfied rules caused by a failed or cancelled parent.
- There is no `running → queued` automatic transition for failure or staleness. A stale node is
  failed; Clear creates a new attempt generation if the operator is retried. The one exception
  is the explicit busy-seat release in §7.6, which returns an unstarted claim to `queued`
  without recording a failure.
- `read_only=true` rows never change, matching today's Clear history rule.

Run status transitions stay `queued → running → success|failed|cancelled`. In node mode the
finalizer performs the run transition; the existing bulk attempt sync in
`lifecycle.transition_run()` must be bypassed so running siblings are not marked terminal while
they are still executing (see §7.7).

### 3.5 Ready node computation

A node is ready when all of the following hold:

1. Its run is `running` and `node_mode=1`.
2. Its **current** attempt is `queued`, `read_only=false`.
3. Every direct parent that has a **current** attempt has `success`. A parent with no current
   attempt is ignored: this is the Clear-subset case, where the parent was already successful in
   a previous generation and was not selected for re-run. Initial materialization creates a
   current attempt for every node, so this rule cannot hide a missing dependency on a fresh run.
4. If the parent is a branch **and has a current attempt**, the parent's `selected_edge` equals
   the dependency's `edge_label`. A node whose only path is the unchosen edge is never ready and
   is pruned as soon as the branch decision is persisted (§3.7). A branch that was not re-run by
   Clear has no current attempt, so its old decision does not block a downstream-only retry,
   matching today's `_order_subset()` behaviour.
5. The run is not at its per-run cap, the worker has a free slot, and the global cap has room.

The candidate query is a portable anti-join over current attempts:

```sql
WITH current_attempt AS (
  SELECT a.*
  FROM attempts a
  WHERE a.read_only = false
    AND NOT EXISTS (
      SELECT 1
      FROM attempts newer
      WHERE newer.run_id = a.run_id
        AND newer.node_id = a.node_id
        AND newer.read_only = false
        AND (newer.attempt_number > a.attempt_number
          OR (newer.attempt_number = a.attempt_number
              AND newer.retry_index > a.retry_index))
    )
)
SELECT a.id
FROM current_attempt a
JOIN runs r ON r.id = a.run_id
WHERE r.status = 'running'
  AND r.node_mode = true
  AND a.status = 'queued'
  AND a.node_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM run_node_deps d
    WHERE d.run_id = a.run_id
      AND d.node_id = a.node_id
      AND EXISTS (
        SELECT 1
        FROM current_attempt p
        WHERE p.run_id = a.run_id
          AND p.node_id = d.parent_node_id
          AND (
            p.status <> 'success'
            OR (d.parent_is_branch = true
                AND p.selected_edge IS DISTINCT FROM d.edge_label)
          )
      )
  )
ORDER BY a.id
LIMIT 1;
```

`graph.reachable_node_ids()` remains the reference implementation for branch reachability and is
used by the finalizer to decide which queued nodes to cancel. The SQL query and the reference
function are kept in sync by the property test in §10.1.

### 3.6 Idempotent claim

The claim is one conditional update, not a read-then-write:

```sql
UPDATE attempts
SET status = 'running',
    lease_owner = :worker,
    heartbeat_at = now(),
    lease_expires_at = now() + make_interval(secs => :ttl)
WHERE id = :attempt_id
  AND status = 'queued'
  AND read_only = false
  AND EXISTS (
    SELECT 1 FROM runs
    WHERE runs.id = attempts.run_id AND runs.status = 'running'
  );
```

`rowcount = 1` means this worker owns the node. `rowcount = 0` means another worker won, the run
was cancelled, or the attempt changed; the worker re-selects. The same transaction checks the
per-run and global caps, so a cap cannot be exceeded by two workers claiming different nodes of
the same run.

A **control node** uses a different claim: one short transaction selects the ready attempt
`FOR UPDATE SKIP LOCKED`, evaluates it inline, writes the terminal status (and
`selected_edge` for a branch), and commits. It takes no lease and does not touch
`runtime_counters`. Two workers cannot evaluate the same control node twice because the row lock
and status check are in the same transaction; a crash rolls the transaction back and the node
stays queued. This is why control nodes need no heartbeat or kill path.

The executable claim and the control lane are disjoint by operator class: the executable path
filters control operators out; the control lane selects `start`, `branch`, and `empty`. A row
cannot be claimed by both.

### 3.7 Branch decisions

The `branch` control node computes `selected_edge="true"|"false"` inline. That value is written
to `attempts.selected_edge` in the same short transaction that marks the branch attempt
successful. Other workers read it from PostgreSQL; no in-memory `decisions` dict is shared.

`selected_edge` is per attempt, so a Clear that re-runs the branch creates a new decision on the
new attempt while the old read-only row keeps its history. The finalizer reads the current
branch attempt for each branch node.

As soon as the decision is persisted, the same transaction (or an immediate follow-up in the
same claim) cancels queued current attempts on the unchosen edge. This keeps the run detail
honest and prevents a stale `queued` node from looking runnable. The finalizer also prunes
unreachable nodes as a safety net if a branch decision is written by an older code path.

### 3.8 Run activation

A node claim needs `runs.status='running'`, but in node mode no worker claims the whole run.
Add one activation step before node claims:

```
activate_queued_node_run():
  begin
  select the oldest queued run where node_mode = true
    for update skip locked
  CAS queued -> running (set started_at, worker_id = activating worker)
  materialize one Attempt per graph node in topological order
  materialize run_node_deps from the version definition
  set last_progress_at = now()
  commit
```

The CAS makes activation idempotent: two workers may race, one wins, the loser re-selects.
Materialization is also idempotent: if a worker dies after the run became `running` but before
attempts were created, the next activation/claim pass sees a running run with no node attempts
and materializes them. The existing `node_id IS NULL` placeholder attempt is the row that lets
`transition_run()` move `queued → running`; it is kept and terminalized by the finalizer.

`claim_next_job()` must filter `Run.node_mode.is_(False)`, so the legacy executor never picks a
node-mode run and runs it sequentially. Symmetrically, activation only selects `node_mode=1`
runs. While old runs drain, the worker keeps a legacy lane (the main loop, or one reserved slot)
that calls `claim_next_job()` for `node_mode=0` runs.

### 3.9 Run finalization

Every terminal node transition, and a completion sweep on each poll, calls
`finalize_run_if_done(run_id)`:

1. Open a short transaction and `SELECT ... FROM runs WHERE id=:id FOR UPDATE`.
2. If the run is not `running`, return. (A cancelled run is already terminal; the cancel path
   owns its attempts.)
3. Load current attempts (`node_id IS NOT NULL`) and branch decisions; compute the reachable
   node set with `reachable_node_ids()`. A node with no current attempt is not part of this
   generation (the Clear-subset case) and is ignored, not treated as failed or queued.
4. Decide:
   - any reachable current attempt `failed` → run `failed`;
   - all reachable current attempts `success` → run `success`;
   - no running attempts, no ready queued attempts, and some reachable queued attempts remain,
     **and** `last_progress_at` is older than `NODE_RUN_STALL_SECONDS` → run `failed` with
     `cause=no_ready_nodes` (stall guard). The age check prevents a just-activated run from
     being failed before its first node is claimed;
   - otherwise return and wait for more nodes.
5. Settle unreachable queued attempts: branch exclusions and skipped rules become `skipped`, failed/cancelled propagation becomes `cancelled`; leave running attempts alone.
6. Compare-and-set the run status (`UPDATE runs ... WHERE id=:id AND status='running'`); if
   `rowcount=0`, another finalizer won and this call is a no-op.
7. Move the `node_id IS NULL` placeholder attempt to the run's terminal status (or mark it
   read-only) so `attempts_match_run()` and old UI code do not see a queued orphan.
8. Append the existing `execute` audit row with the attempt ids, and remove the run directory
   only after the run is terminal **and** no attempt is still running. A failed run can be
   terminal while a killed sibling is still in its grace period; removing the directory then
   would race the child's log writes. If siblings are still running, defer cleanup to the
   completion sweep, which sees the terminal run with no running attempts.

The compare-and-set makes the last-node race safe: several workers can finish the last nodes at
the same time, but only one finalizer moves the run.

A **completion sweep** in `poll_once()` finds `node_mode=1` runs with no running attempts and
finalizes them. This covers a finalizer crash without requiring a coordinator lease. The same
sweep also performs cleanup-only for a run that is already terminal but still has a running
sibling once that sibling stops: terminalize the placeholder, remove the run
directory, and reconcile the counter, without changing the run status.

## 4. Concurrency control

### 4.1 Caps and settings

| Setting | Default | Range | Meaning |
| --- | --- | --- | --- |
| `NODE_LEVEL_CONCURRENCY` | `1` | 0/1 | Feature flag; `1` (default) enables node mode for new runs, `0` rolls back to sequential |
| `NODE_MAX_PARALLEL_PER_RUN` | `4` | 1–64 | Maximum running executable nodes in one run |
| `WORKER_NODE_SLOTS` | `4` | 1–64 | Executable execution slots in one worker process |
| `WORKER_SHUTDOWN_GRACE_SECONDS` | `10` | 0–300 | SIGTERM/SIGINT grace for in-flight node slots before exit. Docker `stop_grace_period` must stay above this value |
| `NODE_MAX_PARALLEL_GLOBAL` | `16` | 1–1024 | Maximum running executable nodes across all runs |
| `NODE_LEASE_TTL_SECONDS` | `60` | 5–3600 | Lease lifetime; must exceed the heartbeat interval |
| `NODE_HEARTBEAT_INTERVAL_SECONDS` | `5` | 1–300 | Lease refresh interval |
| `NODE_CANCEL_POLL_MS` | `200` | 50–2000 | Cancel/lease watcher poll interval, in milliseconds |
| `CANCEL_KILL_GRACE_SECONDS` | `2` | 0–60 | Cancel `SIGTERM` → `SIGKILL` grace period |
| `TIMEOUT_KILL_GRACE_SECONDS` | `1` | 0–60 | Timeout `SIGTERM` → `SIGKILL` grace period (capped at 1 second) |
| `NODE_DEFAULT_TIMEOUT_SECONDS` | `0` | 0–86400 | Default node deadline; `0` means no deadline |
| `OPERATOR_TIMEOUT_SECONDS` | `0` | 0–86400 | Default fallback in all modes; `0` means no deadline |
| `OPERATOR_TIMEOUT_MAX_SECONDS` | `86400` | 1–86400 | Upper clamp for any non-zero deadline |
| `NODE_DEFAULT_MAX_RETRIES` | `0` | 0–5 | Fallback node retry count when the node sets none |
| `NODE_RUN_STALL_SECONDS` | `300` | 30–86400 | No-progress guard for a run with no running nodes |

Startup validation rejects `heartbeat >= lease`, `per_run > global`, and values outside their
ranges. `WORKER_NODE_SLOTS` is ignored when the flag is off. **Slots and caps count executable
nodes only**; a control node is inline and never consumes a slot or the global counter.

Defaults are starting points, not targets: 4 nodes per run keeps one wide DAG from consuming the
whole global pool; 4 slots per worker matches the number of child process groups a single
process can monitor comfortably; 16 global equals 4 workers × 4 slots as a safety valve. Tune
with the metrics in §4.4.

### 4.2 Enforcement

- **Per run:** inside the executable claim transaction, hold the run row lock and count
  `attempts` with `status='running'` for executable nodes; refuse the claim when the count is at
  `runs.node_max_parallel`.
- **Per worker:** the worker has exactly `WORKER_NODE_SLOTS` executable slot threads; a slot only
  claims when it is free. This is a local invariant, not a database one. Control nodes run on a
  separate lane and do not consume a slot.
- **Global:** atomically increment `runtime_counters.running_nodes` only when it is below
  `NODE_MAX_PARALLEL_GLOBAL`; decrement on terminal transition. Only executable claims touch the
  counter. Reconcile periodically.

Caps are upper bounds, not reservations. Claims pick the oldest ready attempt
(`ORDER BY attempts.id`) to avoid starvation. There is no priority, fair-share, or pool concept
in Phase 1.

### 4.3 Worker loop

`worker.py` keeps one maintenance loop and a persistent slot pool that survives across polls:

```
main loop (never waits for a node):
  init_db()
  pool = NodeSlotPool(WORKER_NODE_SLOTS)   # persistent executor
  while not stopping:
    tick_schedules()
    recover_stale_nodes()
    pool.reap()                 # collect finished futures, log failures
    evaluate_ready_control_nodes()   # start/branch/empty inline; no slot
    pool.fill()                 # activate queued runs + claim free slots
    finalize_completed_runs()   # completion sweep
    reconcile_runtime_counter()
    recover_stale_runs()        # skips node_mode=1 runs
    sweep_dead_slots()
    sweep_idle_run_directories()
    sweep_retention()           # at most hourly, as today
    wait(poll_interval)         # SIGTERM/SIGINT interrupts the wait

slot threads (N = WORKER_NODE_SLOTS, executable only):
  execute_claimed_node(attempt_id)   # one child process group per slot

legacy lane (only while no node-mode work is pending and the pool is empty):
  run_id = claim_next_job()          # filters node_mode=0
  if run_id is not None: execute_claimed_run(run_id)
```

A future that raises is logged and removed by `pool.reap()`, so one bad node never leaks a slot
or stops the loop. `execute_claimed_run()` stays for debug/try/dry runs, which execute on demand
rather than through the worker poll. `--once` and direct `node_tick()` calls keep the blocking
drain-all semantics for deterministic CLI use and tests.

On `SIGTERM`/`SIGINT` the loop stops claiming, waits up to `WORKER_SHUTDOWN_GRACE_SECONDS` for
in-flight node futures, then exits. A node that outlives the grace window keeps its lease, so the
stale sweep in this or the next worker recovers it. Keep Docker `stop_grace_period` above this
setting; if you raise the grace toward its 300s maximum, raise `stop_grace_period` too or Docker
will `SIGKILL` the worker before it can drain.

### 4.4 Non-goals

- Airflow-style pools, priority weights, and queue fairness.
- Cross-run priority or SLA scheduling.
- A separate Celery/Redis queue or broker.
- Dynamic DAG mutation during a run.
- Per-node resource classes (CPU/memory reservations).
- Exactly-once external side effects.
- SQLite support; it is removed in the prerequisite (§9.4).

## 5. Failure semantics

### 5.1 Failure isolation (Airflow semantics)

A node failure never cancels an independent parallel branch. When a node fails (operator failure,
timeout, or exhausted retries):

1. The node is marked `failed` with `failure_cause='operator_failed'` or
   `failure_cause='timeout'`.
2. Queued current attempts that are downstream of the failure and whose `trigger_rule` can no
   longer be satisfied are marked `cancelled` (`all_success` after a failure,
   `none_failed_min_one_success` after a failure). `all_done` nodes are never pruned;
   pure skip propagation (skipped parents without a failure) marks nodes `skipped`.
3. Every other queued or running node keeps its lease. A running sibling on an independent branch
   finishes normally, and its downstream still runs.
4. The run becomes `failed` with the existing audit detail (`cause`, `node_id`) once no executable
   attempt is left. The first failure supplies the terminal cause.
5. The `node_id IS NULL` placeholder attempt is terminalized with the run.

The failed node remains `failed`; downstream nodes cancelled by the failed parent end
`cancelled`, not `failed`, while deliberately skipped nodes end `skipped`. A user
cancel is unchanged: it cancels every active and queued node of the run (§5.3).

### 5.2 Timeout

See §2.6. Only executable nodes have deadlines. There is no default; an executable node opts in
with `timeout_seconds`. When a deadline expires, it is a failure: attempt `failed`,
`failure_cause='timeout'`, then failure isolation. It does not consume `max_retries` in Phase 1. A
control node that sets `timeout_seconds` is rejected by validation.

### 5.3 Cancel

See §2.7. The run is `cancelled` immediately; running executable nodes are killed by their
worker and end `cancelled` with `failure_cause='cancelled'`. A node that has already finished
execution and is writing/publishing its result when the cancel arrives may settle `success`; its
XCom output is kept. The run is still `cancelled`, and every downstream or unfinished node
settles `cancelled` without being scheduled. A queued control node is simply
marked `cancelled` in the cancel transaction; it has no process to kill. A cancel is not a
failure, so it does not trigger failure isolation; the run is already terminal.

### 5.4 Node retries

`max_retries` is read from the node config, falling back to `NODE_DEFAULT_MAX_RETRIES`. It is
capped at 5. Control nodes do not retry; their evaluation is deterministic and a validation
error is not transient. For executable nodes, a retry:

- applies only to a retryable operator failure (`OperatorOutcome.status == "failed"`), not to
  timeout, cancel, stale lease, graph/template/config validation errors, or a refused operator
  (deterministic errors);
- creates a new `Attempt` row with the same `attempt_number`, `retry_index + 1`, `status=queued`,
  and its own log file; the failed row stays as history;
- is immediate (no backoff) in Phase 1.

When retries are exhausted, failure isolation runs. Retry rows are visible in the run detail; the UI
prefers the highest `(attempt_number, retry_index)` for the node.

### 5.5 Continue-on-failure

Independent-branch continuation is the default behaviour (§5.1), matching Airflow: a failed node
fails only its own downstream subtree and lets independent branches finish. The run still ends
`failed` when any node failed, so the UI keeps one honest terminal status.

### 5.6 Interaction with Clear

Clear remains terminal-only and unchanged:

- old attempts become `read_only=true`;
- a new attempt generation is appended for the selected nodes;
- `retry_index` resets to 0 for the new generation;
- branch decisions on re-run branch nodes are new attempt rows, so downstream readiness uses the
  new decision;
- `run_node_deps` is reused (the graph snapshot is immutable);
- the run returns to `queued` and is claimed again, in the same `node_mode` snapshot.

Clear does not automatically retry stale, timed-out, or failed nodes; the caller still selects
them.

## 6. Heartbeat and lease

### 6.1 Per-node lease

Each running **executable** attempt carries `lease_owner`, `heartbeat_at`, and
`lease_expires_at`. Control nodes are evaluated inside a short transaction and never hold a
lease. A single heartbeat thread per worker process refreshes all executable leases every
`NODE_HEARTBEAT_INTERVAL_SECONDS`:

```sql
UPDATE attempts
SET heartbeat_at = now(),
    lease_expires_at = now() + make_interval(secs => :ttl)
WHERE lease_owner = :worker
  AND status = 'running'
  AND read_only = false;
```

One thread per worker, not one thread per executable node, keeps the thread count bounded by
`WORKER_NODE_SLOTS`. A long operator does not need to cooperate; the heartbeat is independent.
The slot also checks its own lease every cancel poll; if it is no longer the owner, it kills the
child and discards the result.

### 6.2 Stale detection

A lease is stale when `lease_expires_at <= now()`, using the **database clock**. This avoids
multi-host skew between workers; the application clock is only used for log timestamps.

`recover_stale_nodes()` runs at startup and on every poll:

1. Select running **executable** attempts whose lease has expired (`FOR UPDATE SKIP LOCKED`).
   Control nodes never hold a running lease.
2. If the run is already terminal (`cancelled` or `failed`), compare-and-set the attempt to
   `cancelled`.
3. Otherwise compare-and-set it to `failed` with `failure_cause='stale_lease'`, clear the lease,
   and append a `node_stale_failed` audit row (worker id, last heartbeat, lease expiry).
4. Apply failure isolation to that run.
5. Decrement the global counter for the terminalized running attempt.

This preserves today's rule: a stale execution is **failed**, not automatically requeued. The
operator may have had side effects, and the system cannot know whether it is safe to repeat.
An opt-in `requeue_on_stale` per node is left for a later phase and limited to idempotent
operators.

### 6.3 Recovery

- A worker crash stops its heartbeat; leases expire after the TTL; any worker (or the restarted
  worker) sweeps them.
- A finalizer crash is covered by the completion sweep: a run with no running attempts and all
  reachable attempts terminal is finalized on the next poll.
- A run with no running attempts, queued nodes, and no progress for
  `NODE_RUN_STALL_SECONDS` is failed with `cause=no_ready_nodes` instead of hanging forever.
- `recover_stale_runs()` must skip `node_mode=1` runs. Their `runs.heartbeat_at` is not refreshed
  in node mode; using it would fail a healthy parallel run after 60 seconds.
- `runtime_counters.running_nodes` is reconciled to the real count at startup and periodically;
  a crash cannot leak global capacity permanently.

### 6.4 Lost lease

Before writing any terminal status, a worker performs:

```sql
UPDATE attempts
SET status = :target,
    lease_owner = NULL,
    lease_expires_at = NULL,
    failure_cause = :cause
WHERE id = :attempt_id
  AND status = 'running'
  AND lease_owner = :worker
  AND read_only = false;
```

`rowcount = 0` means the lease was lost (stale sweep, cancel, or another worker). The worker logs
`lease lost`, discards the outcome, and must not touch the run. External side effects may
already have happened; this is the at-most-once boundary and must be stated in operator docs.

### 6.5 Cancel run

`POST /runs/{id}/cancel` keeps its current contract: the run becomes `cancelled` in that
request, queued work is cancelled immediately, and in-flight work is killed by the worker, not
by the API.

- The route uses a node-mode transition that sets the run to `cancelled`, marks queued attempts
  `cancelled`, and sets `cancel_requested_at` on running attempts. It must not use the existing
  bulk attempt sync that would mark running attempts terminal before they stop.
- Each worker slot polls the run status and attempt flag every `NODE_CANCEL_POLL_MS`,
  performs `terminate_process_group`, and marks the attempt `cancelled`.
- The API returns immediately; it does not wait for operators to die.
- If the worker itself dies, `PR_SET_PDEATHSIG` kills the child; the stale-lease sweep fails or
  cancels the attempt depending on the run status.

## 7. Locks and transactions (PostgreSQL)

### 7.1 Claim transaction shape

The **executable** claim transaction must stay short and must not perform I/O beyond the
database. Control nodes use a separate single transaction (§3.6) and never touch the slot or
counter path:

1. `SELECT` one run with ready work, `FOR UPDATE OF r SKIP LOCKED`.
2. `SELECT` one ready current attempt in that run, `FOR UPDATE OF a`.
3. Re-check the per-run cap and readiness under the run lock.
4. Atomically increment `runtime_counters.running_nodes` if below the global cap.
5. Compare-and-set the attempt to `running` with the lease.
6. Commit.

Only after commit does the slot spawn the node runner, open the log, bind inputs, resolve
credentials, and run the operator. The transaction target is under 10 ms; a long claim
transaction would serialize workers and defeat the point of parallelism.

The same rule applies to finalization: lock the run row, decide, compare-and-set, commit; remove
the run directory after commit.

### 7.2 `SKIP LOCKED` vs the single advisory lock

Today every critical section takes one transaction-scoped PostgreSQL advisory lock
(`0x746F726F`), so claim, trigger, heartbeat, clear, and retention never interleave. That is
simple and correct, but it serializes every worker's claim behind one lock and is unnecessary
once the design is PostgreSQL-only.

Proposed for node claims:

- Pick a run with ready **executable** work using `FOR UPDATE OF r SKIP LOCKED`. Workers do not
  wait for a run another worker is activating/claiming; they move to the next run. Control nodes
  use their own inline lane and do not participate in this selection.
- Hold the run row lock while counting running nodes and claiming one attempt. This serializes
  only claims/finalization for that run, not the whole system.
- Use an atomic `runtime_counters` update for the global cap, so there is no global lock on the
  hot path.
- Use a conditional update (CAS) on the attempt for idempotency.

Trade-offs:

| | Single advisory lock | Row locks + `SKIP LOCKED` + counter |
| --- | --- | --- |
| Correctness | Simple, global | Requires careful lock order and counter reconciliation |
| Throughput | All claims serialized | Claims for different runs proceed concurrently |
| Fairness | Global FIFO-ish | `SKIP LOCKED` can skip a hot run; oldest-id ordering |
| Complexity | Low | Moderate: run lock, counter, retry on lost candidate |
| SQLite | Works via `BEGIN IMMEDIATE` | Not applicable; PostgreSQL only |

Recommendation: use row locks + `SKIP LOCKED` + counter. Keep the advisory lock for the
non-node paths (trigger, Clear, retention) until they are separately refactored; do not take it
in the node claim path. The N2 `db_lock_wait_exceeded` WARN remains useful for those paths and
for any residual run-row waits.

`SKIP LOCKED` caveat: if many workers repeatedly skip the same locked run, that run can be
starved. Per-run caps and a short run-lock hold bound this. If starvation is observed, add a
small random jitter or a retry queue; do not add priority in Phase 1.

### 7.3 Global counter

`runtime_counters` is a single row:

```sql
UPDATE runtime_counters
SET running_nodes = running_nodes + 1,
    updated_at = now()
WHERE id = 1
  AND running_nodes < :global_cap
RETURNING running_nodes;
```

No row means the global cap is full. The increment is in the same transaction as the claim; a
failed claim rolls it back. On every terminal transition (success/failed/cancelled/stale), the
slot or sweeper decrements:

```sql
UPDATE runtime_counters
SET running_nodes = GREATEST(running_nodes - 1, 0),
    updated_at = now()
WHERE id = 1;
```

Reconcile at startup and periodically. Lock the counter row first (`SELECT ... FOR UPDATE`),
then count in the same transaction, so a concurrent claim's increment is not lost:

```sql
BEGIN;
SELECT running_nodes FROM runtime_counters WHERE id = 1 FOR UPDATE;
UPDATE runtime_counters
SET running_nodes = (
  SELECT count(*) FROM attempts
  WHERE status = 'running' AND read_only = false
),
updated_at = now()
WHERE id = 1;
COMMIT;
```

The counter is an optimization for the cap check, not the source of truth for whether a node is
running; the attempts table is.

Decrement exactly once, by whoever wins the `running → terminal` compare-and-set. If the CAS
returns `rowcount = 0`, the worker must not decrement: the stale sweep, cancel path, or another
worker already did. A double decrement would under-count and silently allow more than the global
cap until the next reconciliation.

### 7.4 Lock ordering and nesting

- Executable claim: run row → attempt row → counter row (counter is an atomic update, not a
  held lock).
- Control claim: attempt row only, in a short inline transaction; it takes no run-row or counter
  lock.
- Finalizer/cancel: run row → attempt rows.
- Never lock an attempt before its run in a path that can also lock another run; the run row is
  the per-run mutex.
- Never hold a transaction while reading logs, decrypting inputs, resolving connections, or
  running an operator.
- Do not call `immediate_transaction()` inside another `immediate_transaction()` in the node
  path. Claim, completion, heartbeat, and finalization each own one short transaction.

### 7.5 `LISTEN/NOTIFY` (optional)

Baseline cancel uses a 200 ms poll. For near-instant cancel, add:

- `NOTIFY node_cancel, '<run_id>'` in the cancel transaction after commit;
- one dedicated session connection per worker running `LISTEN node_cancel`;
- the listener signals the slot for that run;
- the 200 ms poll remains as a fallback for missed notifications and reconnects.

`NOTIFY` is delivered after commit and is not durable; a worker that is disconnected misses it.
The listener needs a dedicated connection that stays out of transaction pooling:
**transaction-mode PgBouncer breaks `LISTEN`**, and a dropped listener must reconnect and rely on
the poll until it does. Therefore `NOTIFY` is an accelerator only; it is never the sole cancel
mechanism.

Cost/benefit: `LISTEN/NOTIFY` cuts the signal path from up to ~200 ms to roughly 10–50 ms, at the
cost of one long-lived connection per worker, a reconnect path, and a deployment constraint on
PgBouncer mode. The 200 ms poll alone is already near-instant for a human cancel; enable push only
if the measured cancel latency matters.

### 7.6 Connection gate

`connection_slots` currently enforces one held slot per run via
`uq_connection_slots_one_held_per_run`. That is incompatible with two executable nodes of one
run using a connection at the same time. Control nodes never open a connection. Changes:

- Drop the run-level unique index; `attempt_id` uniqueness remains.
- `RunGate` becomes a per-attempt `NodeGate`: `try_take(attempt_id, target)` and
  `give_back(attempt_id)` stay, but `close()` and `_sweep()` must filter by `attempt_id` and
  `worker_id`, not `run_id`. Otherwise one node's cleanup deletes a sibling's held seat.
- The per-connection limit (`max_concurrency`) is unchanged and remains the real protection.
- Waiting logs and fairness (`polled_at`) are unchanged.
- **Busy seats must not pin a slot.** Today `_pick()` does not return a node until a seat is
  available. In node mode the claim happens first, so a claimed node can find its connection
  busy. Phase 1 keeps the node `running` and logs `Waiting for connection`, which is simple but
  occupies a slot. Phase 4 should release the claim (`running → queued`, clear the lease) when
  the seat is busy, so another ready node can use the slot; a short `not_before`/poll marker
  prevents a tight retry loop. Document whichever behaviour ships, because it changes the
  effective parallelism of connection-heavy DAGs.

### 7.7 Existing bulk attempt sync

`lifecycle.transition_run()` currently updates attempts in `(running, queued)` to the run's
terminal target. That is correct for one executor but wrong for node mode: it would mark running
siblings `failed` while they are still executing. Node mode needs one of:

- `transition_run(..., sync_attempts=False)` plus explicit per-attempt updates, or
- a dedicated `finish_node_mode_run()` in the finalizer.

The sequential path keeps the existing bulk sync unchanged. Node mode must also terminalize the
`node_id IS NULL` placeholder attempt explicitly; otherwise `attempts_match_run()` sees a queued
orphan and the admin `POST /runs/{id}/complete` route can leave the run in an inconsistent state.
That route should either be refused for `node_mode=1` runs or route through the finalizer.

### 7.8 Cross-node state that must move

These are easy to miss and are prerequisites for correctness:

| State | Today | Node mode |
| --- | --- | --- |
| XCom | Loaded once per run, kept in memory | Reload `load_run_xcom(run_id)` per executable node before rendering templates |
| Input scope | One `open_scope()` per run, temp dir removed at end | One `open_scope()` per executable node; remove the run directory only at finalization |
| Log redaction | Global `_REDACT` union across threads | Thread-local (or explicit) redaction scope, so one node's secret does not redact another node's log |
| Run directory | Removed in `execute_claimed_run()` `finally` | Removed only after the run is terminal and no executable sibling is running |
| Connection gate | `RunGate` closes by run | `NodeGate` closes by attempt; control nodes bypass it |
| Cancel watch | One per run | One per running executable node, plus the slot's process-group kill; control nodes need none |
| Heartbeat | One per run | One per worker, batched over executable leases |
| Control nodes | Same run loop | Inline evaluation, no child, no lease, no slot |

## 8. API and UI

### 8.1 `GET /runs/{id}`

Additive fields only; existing clients ignore them.

Run level:

- `node_mode: boolean`
- `node_max_parallel: number | null`
- `running_nodes: number` — running executable nodes only
- `ready_nodes: number` — ready executable nodes only
- `control_nodes: number` — control nodes in the run (they are never counted as running)

Attempt level:

- `node_class: "control" | "executable"`
- `retry_index: number`
- `ready: boolean`
- `selected_edge: "true" | "false" | null`
- `failure_cause: string | null`
- `lease_expires_at: string | null`

Do not expose `lease_owner`; worker identity stays internal. `log_path`, `started_at`,
`finished_at`, and `connection_wait` keep their current shape.

### 8.2 Node status display

The run-detail diagram already paints one attempt per node via
`frontend/lib/attemptStatus.ts::nodeAttemptStatus()`. Several nodes can now be blue `running` at
once. Add:

- a header count, for example `Running 3 / 4` (executable only);
- control nodes render as a small `Control` badge and never show a running spinner; their status
  flips from queued to success/failed in one poll;
- a subtle `Ready` tag for queued-but-ready nodes (driven by the `ready` field), without adding a
  new status enum;
- `retry_index` as a tiebreaker in `preferAttempt()` so a retry row is shown over the failed
  original;
- a `Timed out` / `Cancelled` label driven by `failure_cause`, not a new attempt status.

No new run status, no new attempt status.

### 8.3 Cancel and Clear

- **Cancel:** same route, same button, same terminal result. The request returns immediately;
  the UI may show `Stopping N running nodes` while the run detail polls. The worker kills the
  executable processes; queued control nodes are marked cancelled with no process to stop, and
  the API never kills anything.
- **Clear:** same route and confirmation text; still refused while `queued` or `running`. In node
  mode it creates the new attempt generation and reuses `run_node_deps`. The UI is unchanged.
- **Run list:** unchanged; it shows the run status, not node counts.

### 8.4 Logs and XCom

Per-attempt logs and `GET /runs/{id}/xcom` keep their current contracts. A retry creates another
attempt row and log file; the UI's attempt picker shows `retry_index`. Cross-worker XCom works
because the downstream node reloads from `attempt_xcom` instead of relying on an in-memory dict.

### 8.5 Debug, try-run, dry-run

Phase 1 keeps these on the sequential path. They execute inside the API request, return
synchronously, and do not benefit from worker slots. Their payloads gain the same additive
fields (`node_mode=false`, `retry_index=0`) but no behaviour change.

## 9. Migration and compatibility

### 9.1 Feature flag

- `NODE_LEVEL_CONCURRENCY=1` (default): new formal/scheduled runs get `node_mode=1`; the worker
  uses slot claims for those runs. Runs already in flight with `node_mode=0` finish sequentially.
- `NODE_LEVEL_CONCURRENCY=0`: emergency rollback. `claim_next_job()` and
  `execute_claimed_run()` handle new runs unchanged; in-flight node-mode runs keep draining.
- The flag is read when a run is queued; it is not re-read for an in-flight run. To stop new
  node-mode work, set the flag to 0 and restart workers; in-flight node-mode runs continue until
  they finish or are cancelled.
- **Rolling back by restarting or recreating the containers changes every worker's identity.**
  A `running` attempt whose lease names the old worker stops heartbeating; after
  `NODE_LEASE_TTL_SECONDS` the stale-lease sweep marks it `failed` with
  `failure_cause='stale_lease'`. That is a failure: the run becomes `failed` once its independent
  branches finish, and the remaining `queued` attempts that depend on it are `cancelled`, not
  drained. **Other** runs that were still
  `queued` are drained normally by the restarted workers, so a flag rollback does not strand
  the global queue; a run interrupted this way must be retried with Clear. Stop and re-create
  workers one at a time if in-flight node-mode runs must finish undisturbed; a full
  replacement is only safe when those runs may fail and be retried with Clear.
- Debug/try/dry stay `node_mode=0` regardless of the flag in Phase 1.
- `NODE_LEVEL_CONCURRENCY` is a **temporary rollout flag**, not a permanent product option.
  It defaults to `1` since RFC-1 PR #3. Remove it once node mode has been stable for a release,
  old runs have drained, and the sequential executor is deleted. At that point node mode is the
  only path.

### 9.2 Schema migration

`init_db()` runs Alembic upgrades to head inside one startup transaction (unversioned non-empty
databases fail fast instead of being patched in place). For PostgreSQL:

- `attempts` columns and indexes from §3.2;
- `runs.node_mode`, `runs.node_max_parallel`, `runs.last_progress_at`, `ix_runs_node_mode`;
- `runtime_counters` seeded with `id=1, running_nodes=0` if missing;
- `run_node_deps` (created by `create_all`);
- drop `uq_connection_slots_one_held_per_run` and add `ix_connection_slots_run_state`.

The application has not been released to production users, so there is **no backward-compatibility
burden**: the schema may change in one step rather than using an expand/contract sequence. A
migration and a backup are still mandatory before applying it. `init_db` remains idempotent, and
`run_node_deps` is materialized lazily when a run first creates attempts.

### 9.3 In-flight runs

- New runs created after the code deploy use node mode directly; there is no legacy database to
  keep compatible and no SQLite upgrade path.
- During the rollout window the worker can still run `node_mode=0` runs while they drain, but this
  is a short-lived transition, not a supported compatibility mode.
- The dropped `uq_connection_slots_one_held_per_run` index is not recreated: the new
  per-attempt model is the only supported shape.

### 9.4 Remove SQLite outright (separate implementation)

This is **not** part of this docs-only PR. The application has not shipped, so SQLite is removed
**outright** in the prerequisite implementation — no compatibility layer, no dual-dialect
migration, and no dual-dialect tests:

- delete SQLite branches from `backend/app/database.py` (`_sqlite_transaction`,
  `BEGIN IMMEDIATE`, SQLite triggers, the SQLite startup transaction);
- delete SQLite-specific branches from `backend/app/services/cancel_watch.py`,
  `backend/app/services/sql_driver.py`, `sql_execute`, `sql_export`, and the operator tests;
- delete the SQLite test fixture and parameterization from `backend/tests/conftest.py`; keep one
  PostgreSQL suite;
- collapse the CI `backend` (SQLite) and `backend-postgres` jobs into one PostgreSQL backend
  job; keep `frontend` and `e2e`;
- make PostgreSQL the default in `docker-compose.yml`; delete the SQLite data volume and
  SQLite-specific environment/docs;
- update `docs/ARCHITECTURE-LOCK.md`, `README.md`, `README.zh-Hant.md`, and `.env.example` to say
  PostgreSQL only;
- keep `docker-compose.live-sql.yml` for external SQL operator tests, not for the metadata DB.

This docs-only PR does not change CI: its four existing jobs still run. The implementation PR
that removes SQLite deletes the SQLite job and the dual-dialect path entirely.

### 9.5 Rollout

1. Land the SQLite-removal implementation (outright); confirm the PostgreSQL-only suite and
   compose are green.
2. Merge this ADR with the flag off; no behaviour change.
3. Land schema/readiness (Phase 2) with the flag off.
4. Enable node mode on staging with `WORKER_NODE_SLOTS=2`,
   `NODE_MAX_PARALLEL_PER_RUN=2`, `NODE_MAX_PARALLEL_GLOBAL=4`; run a wide DAG, a timeout test,
   and a cancel test.
5. Enable in production with conservative caps; raise caps only after claim latency, lock waits,
   timeout/cancel latency, and run wall-clock metrics look healthy.
6. Keep the sequential executor for `node_mode=0` runs until they drain, then remove it in a
   later cleanup PR.
7. Before go-live, provision the primary plus asynchronous standby (two databases) from §9.6.
   For later application upgrades, use the planned switchover procedure in §9.6 instead of
   upgrading the live primary in place.

### 9.6 Multi-site deployment (active-passive DR)

The supported two-site topology is **active-passive**: two sites, each with its own PostgreSQL
instance. The primary streams WAL to the standby; the application is deployed in both sites, but
the standby does not accept writes (it may serve read-only traffic or stay idle). Workers in the
standby do not claim nodes; only the primary site's workers claim. Put the site in `worker_id`
(for example `site-a:host:pid`) so leases and drains are observable.

**Asynchronous replication, RPO of seconds.** Use async streaming replication: a write is
acknowledged by the primary without waiting for the standby. Normal lag is seconds — typically
under 1 second in-region, 1–5 seconds cross-region, and larger under heavy write load; there is
no hard upper bound. An unplanned site death loses the last transactions that had not reached the
standby; Lucas accepts this because site failure is a rare event. This is the main reason for
choosing async: a standby failure does not block writes. Alert on replication interruption and
restore it quickly.

Only **two databases** are required (one per site). No second standby or third database is
needed. If RPO=0 is required later, switch to synchronous replication and accept that a standby
failure will block writes.

**Fencing is mandatory.** Before promoting a standby, fence the old primary (STONITH, power
fence, or a quorum/witness decision that makes it read-only). Without fencing, a network
partition can produce two primaries and duplicate execution — exactly the failure this design
is trying to prevent.

**Planned switchover for upgrades.** A planned switchover is zero-loss even with async
replication, because it waits for catch-up. Do not upgrade the live primary in place:

1. Stop writes on the old primary.
2. Wait until the standby has replayed everything: `pg_last_wal_replay_lsn()` on the standby
   equals the old primary's last flushed LSN.
3. Fence the old primary.
4. Promote the standby to primary.
5. Run the migration and deploy the new application version on the new primary.
6. Point the application's `DATABASE_URL` / DNS / load balancer at the new primary, start the
   workers, and verify `/health`.
7. Rebuild/reattach the old site as a standby; optionally switch back in a later window.

The “wait for catch-up” step is only possible for a planned switchover; an unplanned death has
no opportunity to wait. RTO is a manual, minutes-level operation. Automated failover
orchestration is out of scope.

**Unplanned site death.** New requests continue from the surviving site after the same
confirm-and-promote sequence. A run that was executing on the dead site is **not** resumed
seamlessly: its node leases stop heartbeating, and after `NODE_LEASE_TTL_SECONDS` the stale sweep
marks the node failed (and failure isolation fails the run once nothing else can run). The operator uses Clear/retry to re-run the
selected nodes. Seamless resume would require durable node checkpoints plus idempotent operators;
that remains a non-goal.

**Migrations.** Run migrations only on the primary; asynchronous replication carries them to the
standby. Because the application has not shipped, a single-step schema change is acceptable — no
expand/contract sequence is required — but a migration and a backup are still mandatory before
applying it. Deploy the matching application version with the migration so the promoted primary
and the app are compatible.

**Out of scope:** active-active, multi-primary, automatic failover orchestration, and seamless
resume of in-flight runs. Those require a different design (consensus, multi-primary replication,
global routing, and checkpoint/idempotency) and are not part of this ADR.

## 10. Test strategy (PostgreSQL only)

After the prerequisite, CI has one PostgreSQL backend job, plus `frontend` and `e2e`. New tests
must not add a SQLite path.

| Area | Test |
| --- | --- |
| Readiness | Property test: seeded random DAGs and branch decisions; compare the SQL anti-join with `reachable_node_ids()` and a reference topological model |
| Claim race | N workers claim the same ready node; exactly one wins; no duplicate execution |
| Per-run cap | Many ready nodes, cap 4; never more than 4 `running` attempts for the run under race |
| Per-worker slots | A worker with 2 slots never runs 3 executable node runners at once; a long executable node does not block the other slot |
| Global cap | Several runs claim concurrently; `runtime_counters` and the real running count never exceed the cap |
| Counter recovery | Kill a worker mid-node; reconcile restores the correct count; capacity is not leaked |
| Idempotency | Duplicate claim after success/failure is a no-op; retry creates a new row, not a status reset |
| Control nodes | `start`, `branch`, and `empty` evaluate inline: no child process, no slot, no global counter, no lease, no timeout |
| Control validation | A control node that sets `timeout_seconds` is refused at publish/validation time |
| Control cancel | Cancelling a run with a queued control node marks it `cancelled`; there is no process to kill |
| Timeout default | An executable node with no `timeout_seconds` has no deadline and is not killed by a timer; `NODE_DEFAULT_TIMEOUT_SECONDS=0` |
| Timeout | An executable node with an opted-in timeout that ignores `SIGTERM` is `SIGKILL`ed after the 5s grace; attempt `failed` cause `timeout`; failure isolation applies |
| Process tree kill | `bash -c 'sleep 100 & wait'` and a nested child are all gone after timeout/cancel |
| Cancel | Cancel with several running nodes; run `cancelled`, queued `cancelled`, running killed, attempt `cancelled`; a node already finished in its publish phase may settle `success` with its XCom, while all downstream nodes are `cancelled` and never scheduled |
| Cancel latency | With the 200 ms poll, assert `SIGTERM` arrives within ~200 ms plus margin; with `LISTEN/NOTIFY`, assert ~10–50 ms; dead within the 2s cancel grace |
| Worker death | Kill the worker; `PR_SET_PDEATHSIG` kills the runner and children; stale sweep fails the node |
| Stale lease | Age `lease_expires_at`; sweep marks the node failed and failure isolation applies; a live heartbeat prevents it |
| Lost lease | A worker that lost its lease cannot write success; its result is discarded |
| Failure isolation | One node fails while an independent sibling runs; the sibling finishes, downstream of the failure is cancelled, run `failed` |
| Retry | `max_retries=2` gives two retries then failure isolation; deterministic errors and timeouts do not retry |
| Branch | Only the selected edge runs; the other branch is skipped; decisions persist across workers |
| XCom | Upstream on worker A, downstream on worker B reads the value |
| Connection gate | Two nodes of one run use the same connection up to `max_concurrency`; no run-level uniqueness error |
| Migration | PostgreSQL fixture upgrades in place; old run executes sequentially; second `init_db` is a no-op |
| API/UI | Run detail shows several running nodes; cancel/clear semantics; Playwright parallel DAG |

### 10.1 Property test for readiness

Use a seeded `random.Random` (no new dependency) or `hypothesis` if the project approves it.
Generate DAGs with 1–30 nodes, a mix of roots, joins, and branch nodes with exactly `true` and
`false` outgoing edges. For each generated DAG and decision set, assert:

- a node is ready only when every parent's current attempt is successful and the branch label
  matches;
- no node on an unchosen branch is ever ready;
- a root is ready at the start;
- the SQL query and `reachable_node_ids()` agree on the reachable set;
- no node can be claimed twice.

### 10.2 Race and kill tests

- Use real threads and separate database sessions for claim/cap races.
- Use a slow bash node (`sleep`) and a slow SQL node (`pg_sleep`) to cover timeout and cancel.
- Use a node that traps `SIGTERM` to prove the `SIGKILL` fallback.
- Use a nested process tree to prove `killpg` reaches descendants.
- Kill the worker process in a test and assert the child group is gone (PDEATHSIG), then run the
  stale sweep.

### 10.3 End-to-end

A Playwright DAG with two independent `timedelta`/`bash` nodes:

1. Trigger the run; both nodes show `running` at the same time.
2. The header shows `Running 2 / 4`.
3. Cancel; both stop and the run shows `cancelled`.
4. A failing node with a running independent sibling lets that sibling finish; the run ends failed.
5. A node with a short timeout shows `Timed out`, and the run ends failed once its independent branches finish.

## 11. Phased delivery plan

Each phase is one reviewable PR. Every phase ships with the flag off until the rollout phase; no
phase requires a big-bang cutover.

| Phase | PR scope | Estimate | Exit criteria |
| --- | --- | --- | --- |
| 0 | Prerequisite: remove SQLite; PostgreSQL-only code, tests, CI, compose, docs | 3–5 days | One PostgreSQL backend suite green; compose/docs say PostgreSQL only |
| 1 | This ADR (docs only) | 1 day | Decision from Lucas; no code changed |
| 2 | Schema and readiness foundation: columns/indexes, `run_node_deps`, `runtime_counters`, materialization, ready query, property tests; flag off | 3–4 days | PostgreSQL suite green; property test green; `init_db` idempotent |
| 3 | Inline control lane, executable node runner process, opt-in timeout/kill flow, 200 ms cancel channel, claim/lease, activation, finalizer; per-run cap fixed at 1 first | 7–9 days | `NODE_MAX_PARALLEL_PER_RUN=1` produces the same run results as the sequential executor; control-inline, no-deadline, timeout, cancel, and worker-death tests green |
| 4 | Parallel caps, `SKIP LOCKED` claims, global counter, failure isolation, connection gate, XCom reload, redaction scope, run-directory lifecycle; race tests | 4–6 days | Caps never exceeded under race; cancel/isolation tests green; process-tree kill proven |
| 5 | API/UI fields and counts, retries, env/docs, rollout runbook; enable in staging, then production | 3–4 days | E2E parallel DAG green; timeout/cancel latency and claim metrics reviewed; flag flipped |

**Rough total:** 20–28 engineer-days (about 4–6 weeks) for one engineer, plus review and QA,
including the SQLite-removal prerequisite. The largest risk is Phase 3 (process lifecycle,
timeout, cancel, and finalizer correctness), so it is deliberately kept behind a flag and
validated with `per-run=1` before Phase 4 turns on real parallelism.

## Alternatives considered

1. **Thread pool inside one run claim (run coordinator).** Keep `runs.worker_id`, claim a run,
   and execute its ready nodes in a local thread pool. Simpler, no distributed claim, but the
   worker still owns the whole run, cross-worker caps are coarse, and a crashed coordinator
   loses the run. It also cannot kill SQL/HTTP operators without a child process. Rejected as the
   final design; it is a possible stepping stone for Phase 3.
2. **Separate `node_jobs` queue table.** More explicit, but duplicates `Attempt`, and Clear,
   logs, XCom, and the run-detail UI all key off `Attempt`. Rejected.
3. **CeleryExecutor / KubernetesExecutor.** Both are rejected for Phase 1; see the comparison
   below.
4. **Stored `ready` status.** Adds a mutable state that must be recomputed on every parent
   completion and can drift after a crash. Derived readiness plus `run_node_deps` is simpler and
   testable. Rejected.
5. **Per-node PostgreSQL advisory locks.** The claim is already a row-level compare-and-set;
   per-node locks add contention without correctness. Per-run row locks are the natural
   granularity.
6. **Automatic stale requeue.** Tempting for throughput, but external operators are not
   guaranteed idempotent. Rejected as the default; an opt-in per-node flag is left for later.
7. **Keep SQLite and emulate `SKIP LOCKED`.** Lucas has ruled SQLite out; emulation would double
   the claim/lease code and weaken timeout/cancel testing. Rejected.

### CeleryExecutor / KubernetesExecutor: why not Phase 1, and when to revisit

- **The database is already the queue.** PostgreSQL with `SKIP LOCKED` gives durable claims,
  leases, and visibility in one place. Adding Celery/Redis creates two sources of truth for
  "what is running", which invites inconsistent state and duplicate delivery during failover.
- **Celery revoke is best-effort.** Revoking a long-running task is not a reliable way to kill a
  process tree immediately; the worker must still cooperate. Visibility timeout and
  `acks_late` would need separate tuning to avoid duplicate execution, and the timeout/cancel
  guarantees in this ADR would become weaker, not stronger.
- **Kubernetes isolation is excellent but expensive for short executable nodes.** A pod start is
  roughly 1–3 seconds before the operator begins, which is poor for a short SQL check or a tiny
  bash step, and it adds a cluster, image registry, log/metrics pipeline, and scheduling layer to
  operate. Control nodes stay inline either way.
- **Revisit when the product needs:** elastic scale across many machines, GPU or large-memory
  isolation per node, execution of untrusted code, or per-task network policy. At that point
  prefer KubernetesExecutor over CeleryExecutor: it gives stronger isolation and a cleaner
  lifecycle for the same "one execution unit" model.
- **Keep the door open:** the node runner sits behind an executor interface (`claim → execute →
  finalize`). Phase 1 implements a local process-group executor; a Kubernetes executor can
  replace it later without changing readiness, leases, or the run finalizer.

## Risks and open questions

- **At-most-once side effects.** A crash after an operator acts but before success is committed
  can leave an external effect without a recorded success. The design fails the node and the
  run; it does not retry automatically. Operators that must be retried need an idempotency key
  or an explicit `requeue_on_stale` opt-in in a later phase.
- **Async DR data loss and duplicate side effects.** Async replication gives an RPO of seconds:
  an unplanned failover can lose the last un-replicated transactions. A node that had committed
  `success` may disappear and be re-run after recovery, causing duplicate external side effects.
  This is an accepted risk for a rare site failure. A later phase can add operator idempotency
  keys as mitigation; it is not Phase 1. Fencing remains mandatory, and replication lag must be
  monitored and alerted.
- **Process-per-executable-node overhead.** Each executable node pays fork/exec and IPC; control
  nodes are inline and pay none. Confirm the cost is acceptable for very short executable nodes
  (for example a one-statement SQL check); if not, a later optimization may batch or reuse a
  runner, but not for operators that need a hard kill boundary.
- **`PR_SET_PDEATHSIG` is Linux-only.** The deployment is Linux containers; confirm no supported
  non-Linux worker is planned.
- **Cancel latency target.** The baseline is a 200 ms poll plus a 2-second grace. If measured
  latency is not good enough, `LISTEN/NOTIFY` cuts the signal path to ~10–50 ms; it still needs
  the poll fallback and a dedicated listener connection.
- **No default deadline.** A hung node can occupy a slot indefinitely by design. This is visible
  through slot occupancy and running-duration metrics; opt in per node when a bound is needed.
  Do not add a hidden default later without an explicit product decision.
- **Global counter drift.** Reconciliation is periodic; a crash can temporarily over-count and
  reduce throughput, not exceed the cap. Confirm the reconcile interval.
- **Fairness.** Oldest-ready ordering can let a large backlog of one run delay another run's
  ready nodes. Per-run caps bound this; a real fair-share scheduler is out of scope.
- **UI polling.** Several running nodes do not change the polling contract, but the run-detail
  payload grows. Keep the list endpoints on the summary payload; only `/runs/{id}` gains fields.
- **Retry safety.** Default 0 retries; only operator failures retry. Confirm whether any
  first-party operators (for example `timedelta`) should default to a higher value.
- **Per-DAG flag.** This ADR proposes a global flag. If Lucas wants a per-DAG rollout, add
  `Dag.node_concurrency_enabled` in Phase 2 instead of relying only on the environment.
- **`start` node.** It is a control node: inline, no process, no slot, succeeds immediately. It
  is still a root for readiness; confirm that the existing "prefer start" ordering is not
  required when multiple roots are ready.
- **Admin complete route.** `POST /runs/{id}/complete` needs a node-mode policy: refuse, or route
  through the finalizer. Do not let it mark a run terminal while child processes are alive.

## References

- `docs/ARCHITECTURE-LOCK.md` — current run lifecycle, claim, concurrency, and worker rules.
- `backend/app/worker.py` — poll loop and maintenance.
- `backend/app/services/job_claim.py` — run-level claim.
- `backend/app/services/execution.py` — sequential node loop, `_pick`, `_finish`.
- `backend/app/services/heartbeat.py` — run heartbeat and stale recovery.
- `backend/app/services/lifecycle.py` — status transitions and bulk attempt sync.
- `backend/app/models/attempt.py`, `backend/app/models/run.py` — current schema.
- `backend/app/models/connection_slot.py` — one-held-slot-per-run index.
- `backend/app/services/connection_gate.py` — connection seats and waiting.
- `backend/app/services/cancel_watch.py` — current best-effort cancel watch.
- `backend/app/services/operators/process_group.py` — existing process-group wait/kill.
- `backend/app/services/run_inputs.py` — `open_scope` input binding.
- `backend/app/services/logs.py` — global redaction scope.
- `backend/app/database.py` — `immediate_transaction` and the PostgreSQL advisory lock.
- `backend/app/services/serialization.py` — run/attempt payloads.
- `frontend/lib/attemptStatus.ts`, `frontend/components/RunDetailView.tsx` — node status display.
- `backend/tests/test_claim_concurrency.py`, `backend/tests/test_heartbeat.py` — existing race and
  stale tests.
- `.github/workflows/ci.yml` — the current four CI jobs.
