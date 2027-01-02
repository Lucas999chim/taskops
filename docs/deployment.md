# Deployment Guide

This guide covers production deployment of `task-orchestrator` on PostgreSQL 16. It has one section per supported topology:

- **Single node (default)** — one PostgreSQL instance and one application site. Disaster recovery is backup and PITR, not a standby. Start here.
- **Async DR (upgrade path)** — two sites, one primary and one streaming standby, asynchronous replication. Add this when you need higher availability.
- **Sync DR (advanced)** — the same two-site shape, but commits wait for a standby. Use only after async latency is measured.

Read [Choosing a mode](#choosing-a-mode) first, then read only the section for the mode you picked plus the shared [Common prerequisites](#common-prerequisites), [Backup and restore](#backup-and-restore-all-modes), [Runbooks](#runbooks), and [Verification checklist](#verification-checklist).

This guide deliberately describes **manual, fenced** failover. It does not describe an automatic failover orchestrator, active-active, or multi-primary.

---

## Choosing a mode

| | Single node (default) | Async DR (upgrade path) | Sync DR (advanced) |
| --- | --- | --- | --- |
| **PostgreSQL instances** | 1 | 2 (primary + standby) | 2 with one standby; 3 with two standbys and `ANY 1` |
| **RPO for committed transactions** | Time since the last archived WAL (seconds to minutes with continuous archiving) or the last VM image (hours) | Same region/zone: under 1 second. Cross-region: 1–5 seconds. Sustained write bursts can be larger; there is no hard upper bound | 0 for committed transactions |
| **Behaviour when the standby dies** | No standby to die | Writes continue; replication stops; alert and repair | Writes block until the standby returns or an operator deliberately degrades to async |
| **Planned upgrade/switchover downtime** | Database restart plus application restart; full write outage | Write pause while the standby catches up, then promote and restart the app; seconds to minutes | Same as async, plus confirmation that the sync standby is connected |
| **Unplanned failure impact** | Site or host loss means restore from backup; data loss up to the recovery point | Promote the standby; lose the last unreplicated transactions; minutes of write outage | Promote the standby; no committed transaction loss; writes are unavailable while the standby is down |
| **Operational complexity** | Low | Medium to high: slots, fencing, lag monitoring, regular drills | High: replication plus commit-latency and availability coupling, and a third database for `ANY 1` |

**Default recommendation: start with Single node.** Run one PostgreSQL 16 instance with continuous WAL archiving, PITR, an off-site copy, and VM image backups. This is the simplest path to production and gives a working restore story without replication. When availability or a smaller RPO becomes a requirement, follow Section B to add a streaming standby; you do not need to rebuild the existing database.

Async DR is the first upgrade when a standby is needed: a standby failure does not stop production writes, and the RPO is measured in seconds. Sync DR is a later, advanced option after commit latency has been measured. Replication is not a backup in any mode; every mode still needs PITR and an off-site copy.

---

## Common prerequisites

### Versions and topology

- PostgreSQL **16** on every database host, same minor version on primary and standby.
- One application release with three roles:
  - **`api`** — FastAPI process, listens on `8765`, runs `init_db` at startup.
  - **`worker`** — separate process (`python -m app.worker`), claims queued runs from the same database and writes attempt logs.
  - **`frontend`** — Next.js UI and BFF, listens on `43123`, proxies browser `/api/*` calls to the API.
- **nginx is deployed separately.** It is not a service in the application compose file. The example configuration is `docs/nginx.example.conf`; copy it to the proxy host and adapt the names and certificates there.
- Use NTP or another clock source on every host. Replication lag, sessions, and audit timestamps all assume reasonably synchronized clocks.

### Ports and exposure

| Port | Process | Reachable from |
| --- | --- | --- |
| `5432` | PostgreSQL | Application hosts and the standby only; never the public internet |
| `8765` | API | Frontend BFF, nginx `/health` and allowlisted `/metrics` scrapes, and operators on the private network; never public |
| `43123` | Frontend / BFF | nginx only; never public |
| `80`, `443` | nginx | Users |
| `22` | SSH / operations | Bastion or operations network only |

Publish container ports on private interfaces only. If the app runs under Docker Compose, prefer `127.0.0.1:8765:8765` and `127.0.0.1:43123:43123` plus a private reverse proxy, rather than `0.0.0.0`.

### Volumes

| Volume | Mount | Purpose |
| --- | --- | --- |
| `pgdata` | `/var/lib/postgresql/16/main` | PostgreSQL data directory; put it on local NVMe |
| `pgwal` (optional) | separate disk mounted at `pg_wal` | Keeps WAL I/O away from data; otherwise leave `pg_wal` inside `pgdata` |
| archive target | off-site object storage or a mounted archive gateway | WAL archive for PITR; must be reachable from both sites |
| `app-data` | `/app/data` | API and worker state that must survive a restart; holds `credential.key` when `CREDENTIAL_KEY` is not set. The repository compose file uses the `app-data` volume |
| `attempt-logs` | `/app/logs` | Attempt log files; shared by API and worker |
| frontend | none | Stateless; rebuild from the image |

`api` and `worker` must share the same `/app/data` volume (`app-data` in the repository compose file) when `CREDENTIAL_KEY` is empty. The first process generates `/app/data/credential.key` atomically with mode `0600`, owned by root; the other must read the same file. Task-node subprocesses run as the unprivileged `taskrunner` account (`OPERATOR_RUN_AS_USER`) and cannot read that key or the api/worker `/proc/<pid>/environ`. In production, set `CREDENTIAL_KEY` from a secret manager instead and keep the volume for logs and any future local state.

### Database and application role

Create a dedicated application role and database on the primary. Do not let the application connect as a PostgreSQL superuser:

```sql
CREATE ROLE orchestrator LOGIN PASSWORD '<APP_DB_PASSWORD>';
CREATE DATABASE orchestrator OWNER orchestrator;
```

Allow the application hosts in `pg_hba.conf`:

```conf
# TYPE   DATABASE       USER            ADDRESS          METHOD
host     orchestrator   orchestrator    10.0.0.0/24      scram-sha-256
```

The database owner can create the schema and run the idempotent `init_db` migrations at API startup. Replication uses the separate `replicator` role described in Section B; the application role does not need replication privileges.

Schema changes are Alembic revisions under `backend/alembic/versions/`. `init_db` runs `alembic upgrade head` at startup; a pre-Alembic database is adopted in place (missing tables and columns are added, then the baseline is stamped) without deleting rows. To inspect a database manually from `backend/`:

```bash
DATABASE_URL=... alembic upgrade head
DATABASE_URL=... alembic current
DATABASE_URL=... alembic check
```

`alembic check` fails when `Base.metadata` and the latest revision disagree; the backend test suite runs the same check against a real PostgreSQL schema.

### Required environment variables

Use placeholders in documentation and inject real values from a secret manager or the host environment. Never commit a password, token, or private key.

| Variable | Role | Example / note |
| --- | --- | --- |
| `DATABASE_URL` | api, worker | `postgresql+psycopg://orchestrator:<APP_DB_PASSWORD>@db-primary.internal:5432/orchestrator` |
| `DB_POOL_SIZE` | api, worker | `5` |
| `DB_MAX_OVERFLOW` | api, worker | `10` |
| `DB_POOL_TIMEOUT` | api, worker | `30` seconds |
| `DB_POOL_RECYCLE_SECONDS` | api, worker | `1800` |
| `API_HOST` | api | `0.0.0.0`; bind address |
| `API_PORT` | api | `8765` |
| `ENVIRONMENT` | api, worker | `development` (default). Only `development`, `dev`, `test`, `local`, and `ci` (case-insensitive, surrounding whitespace ignored) are local exemptions; any other value, including `testing`, is treated as a real deployment and must pass the `SECRET_KEY` check. Also selects the default UI environment badge and enables the non-local wildcard `CORS_ORIGINS` warning |
| `SECRET_KEY` | api, worker | Signs session token hashes. Outside the local environments the API and worker fail fast at startup when it is empty/whitespace, shorter than 32 characters after trimming, `dev-secret`, or `change-me` (case-insensitive). Use at least 32 random characters |
| `ENV_BANNER_LABEL` | api | Optional public UI badge label; whitespace and control characters are collapsed and it is capped at 24 characters. Empty infers from `ENVIRONMENT`: `PROD` (red) for production/prod, `UAT` (amber) for uat/stage/preprod, `STAGING` (amber) for staging, `DEV` (neutral) for development/dev/local/test/ci, otherwise the sanitized uppercased value with neutral tone |
| `ENV_BANNER_TONE` | api | Optional badge palette override: `red`, `amber`, `blue`, or `neutral`. Empty or unrecognized falls back to the inferred tone. Public `GET /system/env` returns only the resolved label and tone |
| `PUBLIC_BASE_URL` | api, worker | Optional public TaskOps UI base URL (for example `https://taskops.example.com`). Failure alert and run-SLA alert emails/webhooks use it to build clickable `<base>/runs/<id>` links; trailing slashes are stripped and empty omits the links |
| `CREDENTIAL_KEY` | api, worker | Fernet key; same value in both roles, stored in the secret manager |
| `CORS_ORIGINS` | api | `https://orchestrator.example.com` |
| `LOCAL_ADMIN_USERNAME` | api | `admin` |
| `LOCAL_ADMIN_PASSWORD` | api | `<BOOTSTRAP_PASSWORD>`; used only on the first boot that finds no local admin row |
| `LDAP_URL`, `LDAP_BASE_DN`, `LDAP_USER_DN_TEMPLATE`, `LDAP_GROUP_ATTRIBUTE`, `LDAP_BIND_DN`, `LDAP_BIND_PASSWORD` | api | Set only when directory login is used; use placeholders in examples |
| `LOG_DIR` | api, worker | `/app/logs` |
| `WORKER_POLL_INTERVAL_SECONDS` | worker | `2` |
| `WORKER_RETRY_SECONDS` | worker | `5`; wait after a poll-loop error |
| `WORKER_HEARTBEAT_INTERVAL_SECONDS` | worker | `5`; must stay below the stale timeout |
| `WORKER_STALE_TIMEOUT_SECONDS` | api, worker | `60` |
| `WORKER_SHUTDOWN_GRACE_SECONDS` | worker | `10` (0–300); SIGTERM/SIGINT grace for in-flight node slots before exit. Keep Docker `stop_grace_period` above this value |
| `RUN_DIRECTORY_SWEEP_SECONDS` | worker | `60`; interval for sweeping orphaned run artifact directories (no run row) and invalid symlinks on the poll lane; `0` sweeps on every poll |
| `WORKER_HOSTNAME` | worker | optional; overrides `socket.gethostname()` as the worker identity prefix and healthcheck scope |
| `NODE_LEVEL_CONCURRENCY` | api, worker | `1` (default, node mode); `0` rolls new formal/scheduled runs back to the sequential executor |
| `NODE_MAX_PARALLEL_PER_RUN` | api, worker | `4`; executable nodes of one run that may run at once |
| `WORKER_NODE_SLOTS` | worker | `4`; executable node groups one worker process runs at once |
| `NODE_MAX_PARALLEL_GLOBAL` | api, worker | `16`; global executable node cap across all runs and workers |
| `NODE_LEASE_TTL_SECONDS` | worker | `60`; a running node whose lease expires fails with `stale_lease` |
| `NODE_HEARTBEAT_INTERVAL_SECONDS` | worker | `5`; must be lower than `NODE_LEASE_TTL_SECONDS` |
| `NODE_CANCEL_POLL_MS` | worker | `200`; cancel poll interval inside one running node |
| `CANCEL_KILL_GRACE_SECONDS` | worker | `2`; SIGTERM grace before SIGKILL on cancel |
| `TIMEOUT_KILL_GRACE_SECONDS` | worker | `1`; SIGTERM grace before SIGKILL on timeout (capped at 1 second) |
| `NODE_DEFAULT_TIMEOUT_SECONDS` | api, worker | `0`; no deadline. A node may set `config.timeout_seconds` |
| `NODE_DEFAULT_MAX_RETRIES` | api, worker | `0`; fallback when a node has no `config.max_retries`; capped at 5 |
| `NODE_DEFAULT_RETRY_DELAY_SECONDS` | api, worker | `0` (0–86400); fallback base retry wait when a node has no `config.retry_delay_seconds`; `0` keeps immediate retries |
| `NODE_RETRY_MAX_DELAY_SECONDS` | api, worker | `3600` (1–86400); cap for one retry wait, including exponential backoff |
| `NODE_RUN_STALL_SECONDS` | api, worker | `300`; a running node-mode run with no ready node fails after this |
| `OPERATOR_TIMEOUT_SECONDS` | api, worker | `0`; fallback deadline for operators, in seconds. `0` means no deadline |
| `OPERATOR_TIMEOUT_MAX_SECONDS` | api, worker | `86400`; upper clamp for any non-zero deadline (1–86400) |
| `OPERATOR_RLIMIT_AS_BYTES` | api, worker | `1073741824`; operator address-space limit |
| `OPERATOR_RLIMIT_NOFILE` | api, worker | `256`; operator open-file limit |
| `OPERATOR_RLIMIT_FSIZE_BYTES` | api, worker | `33554432`; operator file-size limit |
| `OPERATOR_MAX_PROCS` | api, worker | `256`; `RLIMIT_NPROC` per operator UID (fork-bomb guard); `0` disables it. The default applies only under a dedicated `OPERATOR_RUN_AS_USER`; an explicit non-default value is always honored |
| `OPERATOR_LOG_MAX_BYTES` | api, worker | `10485760` |
| `OPERATOR_WORKDIR_ROOT` | api, worker | `data/work` |
| `OPERATOR_MAX_ARCHIVE_BYTES` | api, worker | `524288000` (500 MiB); maximum total uncompressed bytes for `file_compress` ZIP/GZIP extraction. Declared sizes are checked before writing and the decompressed stream is bounded while copying; Zip Slip, symlink, and encrypted members are always refused |
| `OPERATOR_MAX_ARCHIVE_FILES` | api, worker | `1000`; maximum archive entry count for `file_compress` ZIP extraction |
| `OPERATOR_RUN_AS_USER` | api, worker | optional; unprivileged account that runs operator subprocesses (Compose: `taskrunner`, uid 10001). Empty keeps the historical local behavior; `root` is refused. The child gets that uid/primary gid and no supplementary groups |
| `HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS` | api, worker | `0`; set to `1` only when tasks legitimately call private/internal hosts. Otherwise private, loopback, link-local, reserved, and metadata addresses are refused |
| `HTTP_OPERATOR_ALLOWED_HOSTS` | api, worker | optional comma-separated hostnames, IPs, or CIDRs that stay reachable either way (for example `postgres,10.0.0.0/8`); empty means none |
| `PYTHON_SCRIPTS_DIR` | api, worker | `/scripts`; read-only root for `python` / `python_branch` Script file mode |
| `TASKOPS_PLUGINS_DIR` | api, worker | optional read-only root for custom operator plugins; empty or missing means no plugins. Compose mounts `./plugins` there as `/plugins` |
| `PLUGIN_MANIFEST_TIMEOUT_SECONDS` | api, worker | `5` (greater than 0 and at most 60); wall-clock deadline for probing one plugin manifest |
| `CONNECTION_MAX_CONCURRENCY_DEFAULT` | api, worker | `10`; default seats per Data Source or Host when its `max_concurrency` is unset |
| `ATTEMPT_XCOM_RETENTION_DAYS` | worker | `30`; `0` keeps forever. See [Data retention](#data-retention) |
| `ATTEMPT_LOG_RETENTION_DAYS` | worker | `30`; `0` keeps forever. See [Data retention](#data-retention) |
| `RUN_HISTORY_RETENTION_DAYS` | worker | `0` (default; keeps finished run history forever). When greater than 0, finished runs older than this many days are deleted with their attempts, child rows, and log directories; orphaned unpublished snapshots are removed too. See [Data retention](#data-retention) |
| `API_BASE_URL` | frontend | `http://api:8765` under Compose; server-side BFF target. Standalone default is `http://127.0.0.1:8765` |
| `NEXT_PUBLIC_API_BASE_URL` | frontend build arg | `http://127.0.0.1:8765` (Compose default); baked into the frontend image at build time and used only as the server-side BFF fallback when `API_BASE_URL` is unset. The browser always calls same-origin `/api/*`; under Compose `API_BASE_URL` takes precedence, so changing this value only affects a standalone BFF without `API_BASE_URL` and requires rebuilding the frontend image |
| `SESSION_ABSOLUTE_TTL_HOURS` | api, frontend | `12` |
| `SESSION_IDLE_TIMEOUT_MINUTES` | api | `60`; a session is rejected after this much inactivity |
| `SESSION_PURGE_GRACE_DAYS` | api | `7`; invalid sessions are deleted after this many days; `0` deletes at the next sweep |
| `LOGIN_FAILURE_LIMIT` | api | `5`; failures per username or client IP inside the window before the next attempt returns `429` |
| `LOGIN_FAILURE_WINDOW_MINUTES` | api | `15`; window for the login failure counter |
| `METRICS_AUTH_TOKEN` | api | Optional static Bearer token for `GET /metrics`, compared in constant time. Setting it adds the static credential; a Global Admin session or authorized service-account Bearer token is still accepted. Empty disables only the static token. Set a long random value for Prometheus |

`DATABASE_URL` must point at a stable DNS name such as `db-primary.internal`, not at a hard-coded site address. Failover and switchback change that name's target; the app configuration does not change.

### Worker shutdown and stop_grace_period

`WORKER_SHUTDOWN_GRACE_SECONDS` is the time the worker gives in-flight node slots to finish after `SIGTERM`/`SIGINT`; it accepts up to `300`. Docker's `stop_grace_period` is a separate limit: when it expires, Docker sends `SIGKILL` even if the worker is still draining.

Keep `stop_grace_period` **above** `WORKER_SHUTDOWN_GRACE_SECONDS`, with a few seconds for the final heartbeat and executor shutdown. The compose file defaults to `15s` for the default `10s` grace. If you raise the grace to `300s`, raise `stop_grace_period` to at least `305s` (or `310s` for headroom). A shorter `stop_grace_period` kills the process early and the nodes keep their leases until the stale sweep recovers them.

### Worker health check

`python -m app.worker_healthcheck` runs in its own process inside the worker container. It reads only the heartbeat rows for its own host (`worker_id = '<host>'` or `'<host>:<pid>'`) and reports unhealthy when this host's newest row is missing or older than `WORKER_STALE_TIMEOUT_SECONDS`. A live sibling replica therefore cannot keep a dead worker healthy. Set `WORKER_HOSTNAME` only when the healthcheck runs in a different container or namespace from the worker and both must agree on the same prefix.

### Node-level concurrency rollout

`NODE_LEVEL_CONCURRENCY` is a snapshot flag: it is read when a run is queued, never for an in-flight run. Turning it back to `0` therefore stops new runs from entering node mode while every existing node-mode run still drains normally.

1. **Deploy with the default on.** The API and worker default to `NODE_LEVEL_CONCURRENCY=1`; override it to `0` only when you need the sequential path for the first release. `init_db` adds the node columns and tables in place; no data migration or downtime is required.
2. **Verify the additive contract.** `GET /runs/{id}` must include `node_mode`, `node_max_parallel`, `running_nodes`, `ready_nodes`, and `control_nodes`; each attempt must include `node_class`, `retry_index`, `ready`, `selected_edge`, `failure_cause`, and `lease_expires_at`, and must never include `lease_owner`.
3. **Stage with conservative caps.** Keep `NODE_LEVEL_CONCURRENCY=1`, set `NODE_MAX_PARALLEL_PER_RUN=2`, `WORKER_NODE_SLOTS=2`, and `NODE_MAX_PARALLEL_GLOBAL=4`, then restart the API and worker. Keep `NODE_LEASE_TTL_SECONDS` at least twice `NODE_HEARTBEAT_INTERVAL_SECONDS`.
4. **Exercise one parallel DAG.** Run a task with two empty downstream nodes. The header shows `Running 2 / 2`; both nodes finish, the run is `success`, and the runtime counter returns to zero. Cancel another run and confirm `Stopping N running nodes` followed by `cancelled`. A node with `config.timeout_seconds` must show `Timed out` and fail the run fast.
5. **Exercise retries.** Set `max_retries` on one node (or `NODE_DEFAULT_MAX_RETRIES` as a fallback) and confirm a transient failure creates a new attempt with `retry_index=1` and a separate log. A timeout, cancel, template error, or invalid configuration must not create a retry. Optionally set `retry_delay_seconds` (and `retry_exponential_backoff`) and confirm the waiting attempt is `rescheduled` with `reschedule_summary` `Waiting Xs before retry …`, holds no worker slot, wakes on time, and is cancelled immediately if the run is cancelled.
6. **Promote to production.** Raise `NODE_MAX_PARALLEL_PER_RUN` and `WORKER_NODE_SLOTS` to `4`, and `NODE_MAX_PARALLEL_GLOBAL` to `16`. Watch `running_nodes` against the global cap, claim latency, and the `no_ready_nodes` stall counter before raising them further.
7. **Roll back without a migration.** Set `NODE_LEVEL_CONCURRENCY=0` and restart the API and worker. New runs use the sequential executor; in-flight node-mode runs finish or fail through the normal finalizer. Clear remains the only way to reopen a terminal run.

### Operational metrics (`GET /metrics`)

`GET /metrics` returns Prometheus text exposition format 0.0.4 (`text/plain; version=0.0.4; charset=utf-8`) for operational monitoring. It is never unauthenticated:

1. When `METRICS_AUTH_TOKEN` is non-empty, setting it adds a static credential: `Authorization: Bearer <token>` with that exact value is accepted using a constant-time comparison. This does not disable the fallback in step 2.
2. Any other bearer token, including every token when `METRICS_AUTH_TOKEN` is unset, is authenticated as a normal session or service-account token. A Global Admin session or an authorized service account is accepted; a missing or invalid token returns `401`, and an authenticated non-admin user returns `403`.

| Metric | Type | Meaning |
| --- | --- | --- |
| `taskops_db_up` | gauge | `1` when PostgreSQL answered the metrics queries, `0` during an outage |
| `taskops_workers_online` | gauge | Workers with a `worker_heartbeats` row fresher than `WORKER_STALE_TIMEOUT_SECONDS` |
| `taskops_runs_active{status="queued"}` / `{status="running"}` | gauge | Formal runs currently queued or running |
| `taskops_runs_total{status="success"}` / `failed` / `cancelled` | gauge | Formal runs in each terminal status |
| `taskops_attempts_rescheduled` | gauge | Formal, non read-only attempts currently in `rescheduled` status |

Debug, try, and dry runs are excluded from the formal run metrics; `taskops_attempts_rescheduled` also excludes read-only historical attempts. `taskops_runs_total` is a gauge, not a counter, because retention can delete old runs. During a database outage a static-token scrape returns `200` with `taskops_db_up 0` and zero for the other samples. `/metrics` is not part of the public `/api-docs` default whitelist.

Generate `METRICS_AUTH_TOKEN` with a long random value (for example `openssl rand -hex 32`), store it in the secret manager, and give Prometheus the same value. Example scrape configuration:

```yaml
scrape_configs:
  - job_name: taskops
    metrics_path: /metrics
    scheme: https
    authorization:
      type: Bearer
      credentials: "<METRICS_AUTH_TOKEN>"
    static_configs:
      - targets: ["orchestrator.example.com"]
```

Prefer `credentials_file` in production so the token is not kept in `prometheus.yml`. `docs/nginx.example.conf` adds defence in depth by routing `/metrics` to the API only for allowlisted internal scrape IPs and denying every other client:

```nginx
location = /metrics {
    allow 127.0.0.1;
    allow ::1;
    allow 10.0.0.0/8;
    deny all;
    proxy_pass http://task_orchestrator_api/metrics;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
}
```

Replace `10.0.0.0/8` with the real Prometheus scrape subnet(s). The allowlist is not authentication; the bearer token is still required. The compose stack does not bundle Prometheus or Grafana. Manual check:

```bash
curl -fsS -H "Authorization: Bearer $METRICS_AUTH_TOKEN" \
  https://orchestrator.example.com/metrics
```

### Data retention

Retention is worker-only: the worker sweeps once at startup and at most once an hour after that, and `python -m app.worker --sweep-retention` runs one sweep and exits. Only finished runs (`success`, `failed`, `cancelled`) are ever touched; queued and running runs are never cleaned. Each cutoff is in days, and `0` keeps that side forever:

- `ATTEMPT_XCOM_RETENTION_DAYS` (default 30) deletes expired `attempt_xcom` rows of finished runs in batches of about 500.
- `ATTEMPT_LOG_RETENTION_DAYS` (default 30) deletes expired `{attempt_id}.log` files of finished runs, then prunes empty directories below `LOG_DIR`. Only `{dag_id}/{run_id}` directories belonging to finished runs are removed; a queued or running run's directory, a directory whose run id cannot be parsed or has no run row, dag-level directories, and the log root itself stay.
- `RUN_HISTORY_RETENTION_DAYS` (default `0`, keeping run history forever) deletes finished runs whose `finished_at` is older than the cutoff in batches of 200. For each selected run it deletes the dependent `connection_slots`, `attempt_xcom`, `run_node_deps`, `run_input_files`, and `schedule_fires` rows, then the run's `attempts`, then the `runs` row, and finally removes the run's directory under `LOG_DIR` with any attempt log files left in it and its artifact directory under `OPERATOR_WORKDIR_ROOT/files/{dag_id}/{run_id}`. Runs missing `finished_at` are never selected. Unpublished debug/try-run snapshot `dag_versions` rows left with no run reference and no active task pointer are removed too.

The sweep is idempotent: a second sweep with the same cutoff finds nothing. A sweep that deletes rows, log files, runs, or orphaned snapshot versions writes one `retention_sweep` audit row whose `detail` carries every cutoff and count (`xcom_cutoff`, `log_cutoff`, `run_history_cutoff`, `xcom_rows_deleted`, `log_files_deleted`, `log_dirs_removed`, `deleted_runs`, `dag_versions_deleted`, `run_dirs_removed`). Removing only empty directories writes no audit row. Audits are not cleaned by this sweep; they follow their own purge policy. After XCom rows expire, a Clear that re-runs only downstream nodes fails with `xcom missing: <node>.<key>`; after a log file expires, the run page still lists the attempt but its log opens empty.

### nginx contract

The proxy is the only public entry point:

- `/api/*`, including `/api/auth/login` and `/api/auth/logout`, goes to the **frontend BFF** on `43123`.
- `/health` goes to the **API** on `8765`.
- `/metrics` goes to the **API** on `8765` only from allowlisted internal scrape IPs; every other client is denied by nginx, and the API still requires a bearer token.
- `/` and all other UI routes go to the frontend on `43123`.
- Never proxy `/api/*` directly to the API. The BFF owns the HttpOnly session cookie and adds the bearer token.
- Set `Host`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Host`, and `X-Forwarded-Proto`; enable HTTP/1.1 and WebSocket upgrade for the frontend.
- Apply TLS at nginx. Keep the API and frontend on the private network.

### Common bring-up order

1. PostgreSQL is running, reachable, and has the application database and role.
2. Start **one** `api` process first. It runs `init_db` and applies idempotent schema and index migrations. Wait for `GET /health` to return `{"status":"ok"}`.
3. Start the remaining `api` processes, then the `worker` processes, then `frontend`.
4. Start nginx and point DNS at it.

Starting one API first makes a migration failure obvious and avoids a thundering herd of processes competing for the same startup work. Multiple API and worker processes are supported after that.

Health check:

```bash
curl -fsS http://127.0.0.1:8765/health
# {"status":"ok"}
```

---

## Section A — Single node (default)

### What this mode is

This is the default starting path: one PostgreSQL instance, one application site, no standby, and no streaming replication. Follow this section end to end for a first production deployment. Section B and Section C are later upgrades, not prerequisites.

First deployment order:

1. Provision the database host and PostgreSQL 16, then apply the configuration below.
2. Restart PostgreSQL, create the application role and database, and confirm `pg_isready`.
3. Configure WAL archiving and take the first base backup.
4. Deploy the app with the [Common bring-up order](#common-bring-up-order), then run the [Single node checklist](#single-node).

- `synchronous_standby_names = ''` — no synchronous standby. This is equivalent to async replication with zero replicas.
- `synchronous_commit = on` — each commit waits for the **local** WAL flush to disk. It does not wait for another host.
- Disaster recovery is **PITR plus an off-site backup plus a VM image**. The RPO is the time since the last recoverable point, not zero.

A single-node deployment can be upgraded later to Async DR without rebuilding the database. Because `wal_level = replica` and `max_wal_senders` are already set, you can take a base backup, create a slot, and start a standby against the existing primary. No primary re-initialization is needed.

### Reference machine

The values below assume the reference machine:

- **14 GiB RAM**
- **16 vCPU**
- **local NVMe**

Adjust `shared_buffers` and `effective_cache_size` if the machine differs; use the sizing table that follows.

### `postgresql.conf`

```conf
# --- Network and connections -------------------------------------------------
listen_addresses = '10.0.0.11'        # site A private database address (same address used in Section B); replace it with this host's actual private IP
port = 5432                           # standard PostgreSQL port; keep private
max_connections = 100                 # hard ceiling; reserve 20 for operations, see the pool budget below
password_encryption = scram-sha-256   # do not allow md5 password hashes
# ssl = on                            # enable only after server.crt/server.key exist; PostgreSQL will not start without them

# --- Memory ------------------------------------------------------------------
shared_buffers = 2GB                  # about 14% of the 14 GiB reference machine; PostgreSQL's own cache
effective_cache_size = 6GB            # planner estimate of OS cache plus shared_buffers; not an allocation
work_mem = 16MB                       # per sort/hash operation; multiply by concurrent operations when sizing
maintenance_work_mem = 512MB          # per maintenance operation such as VACUUM or CREATE INDEX
huge_pages = try                      # use huge pages when the OS provides them

# --- WAL and durability ------------------------------------------------------
wal_level = replica                   # required for archive recovery and for adding a standby later
synchronous_commit = on               # wait for the local WAL flush; this is not a remote wait
synchronous_standby_names = ''        # no standby in this mode
max_wal_senders = 10                  # room to add a standby later without restarting the primary
max_replication_slots = 10            # room for future standby slots
wal_keep_size = 1GB                   # retain WAL for a short standby outage; not a substitute for archiving
wal_log_hints = on                    # enables pg_rewind if a former primary is reused
wal_compression = on                  # reduce WAL volume at some CPU cost
max_wal_size = 8GB                    # allow checkpoints to absorb write bursts
min_wal_size = 2GB                    # keep enough WAL to avoid constant file creation
checkpoint_timeout = 15min            # longer intervals reduce checkpoint I/O spikes
checkpoint_completion_target = 0.9    # spread checkpoint writes across the interval

# --- Archiving and PITR ------------------------------------------------------
archive_mode = on                     # required for point-in-time recovery
archive_command = 'test ! -f /srv/pgarchive/%f && cp %p /srv/pgarchive/%f'  # copy each WAL segment once; replace with your off-site archive command
archive_timeout = 60                  # archive a partial segment after 60 seconds of low activity

# --- Planner and I/O ---------------------------------------------------------
random_page_cost = 1.1                # NVMe random reads are close to sequential reads
effective_io_concurrency = 200        # NVMe can service many concurrent I/O requests
jit = off                             # avoid JIT compile overhead for short orchestration queries

# --- Logging -----------------------------------------------------------------
log_min_duration_statement = 500      # log statements slower than 500 ms
log_checkpoints = on                  # record checkpoint activity for I/O diagnosis
log_lock_waits = on                   # record lock waits longer than deadlock_timeout
log_temp_files = 0                    # log every temporary file
log_autovacuum_min_duration = 0       # log all autovacuum activity
log_timezone = 'UTC'                  # keep logs comparable across sites
timezone = 'UTC'                      # store and display timestamps in UTC
idle_in_transaction_session_timeout = '5min'  # stop abandoned transactions from holding resources
tcp_keepalives_idle = 60              # detect dead clients on long-lived connections
```

After editing, validate and reload:

```bash
sudo -u postgres /usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main -C shared_buffers
sudo systemctl reload postgresql
sudo -u postgres psql -c "SHOW shared_buffers; SHOW synchronous_standby_names; SHOW archive_mode;"
```

`postgres -C shared_buffers` reads `postgresql.conf`, rejects syntax errors and unknown parameters, and prints the effective `shared_buffers` value. It exits without starting a server. It is a configuration-parse check, not a full validation of every value. After it succeeds, `systemctl reload` applies reloadable settings; postmaster-context settings such as `shared_buffers`, `max_connections`, `wal_level`, `max_wal_senders`, `max_replication_slots`, `wal_log_hints`, `archive_mode`, and `ssl` need a restart. Plan the restart for a maintenance window.

### Sizing by RAM

`max_connections` stays at `100` in every row. Raise it only after redoing the connection budget below.

| RAM | `shared_buffers` | `effective_cache_size` | `work_mem` | `maintenance_work_mem` |
| --- | --- | --- | --- | --- |
| 4 GiB | `1GB` | `3GB` | `4MB` | `256MB` |
| 8 GiB | `2GB` | `5GB` | `8MB` | `512MB` |
| **14 GiB (this guide)** | **`2GB`** | **`6GB`** | **`16MB`** | **`512MB`** |
| 16 GiB | `4GB` | `10GB` | `16MB` | `1GB` |
| 32 GiB | `8GB` | `20GB` | `32MB` | `2GB` |

`work_mem` is per operation, not per connection. A single complex query can use several multiples of it. Watch `log_temp_files` and raise it only when temporary files are common.

### Connection budget and pgbouncer

`max_connections = 100` is the database ceiling. Reserve **20 connections for operations**: migrations, `pg_dump`, monitoring, replication, and an operator shell. That leaves **80 connections for the application**.

Each API or worker process can open at most:

```text
DB_POOL_SIZE + DB_MAX_OVERFLOW = 5 + 10 = 15
```

Budget the total across every process:

| API processes | Worker processes | Maximum app connections | Fits without pgbouncer? |
| --- | --- | --- | --- |
| 2 | 2 | 4 × 15 = 60 | Yes |
| 4 | 2 | 6 × 15 = 90 | No — exceeds 80 |
| 4 | 4 | 8 × 15 = 120 | No |

If the expected total exceeds **80**, put **pgbouncer** in front of PostgreSQL. Use transaction pooling and lower each application pool so that `pgbouncer` stays inside the 80-connection budget. The application's critical sections use transaction-scoped advisory locks, which are compatible with transaction pooling; still run the full test suite against the pooler in staging before production because prepared statements and session state must also be compatible.

### Disaster recovery in this mode

There is no standby. The only DR is:

1. **PITR** from a base backup plus archived WAL.
2. **An off-site copy** of both the base backup and the WAL archive.
3. **A VM image** for fast whole-machine replacement, as described in [Backup and restore](#backup-and-restore-all-modes).

A VM image is not a substitute for PITR. Test a restore every quarter.

To upgrade to Async DR later: keep the primary running, create a replication role and slot, take a base backup to the new host, and start it as a standby. Do not reinitialize the existing primary.

---

## Section B — Async DR (upgrade path)

### Topology

Use this section when the single-node setup is no longer enough and you need a standby for availability or a smaller RPO. It is an upgrade of Section A, not a replacement for its backup rules.

Two sites, each with its own PostgreSQL 16 instance. Site A runs the application and the primary; site B runs a warm standby and no application until failover.

```text
site A (10.0.0.11)                         site B (10.0.0.12)
nginx -> frontend -> api -> worker          PostgreSQL standby
                    |                              ^
                    +--> PostgreSQL primary -------+
                         streaming replication
                         (asynchronous)

db-primary.internal  ->  site A primary
```

- **2 databases**, one per site.
- **Active-passive**: only site A serves traffic.
- **Streaming replication**, asynchronous.
- **RPO**: same region or availability zone under 1 second; cross-region 1–5 seconds; sustained write bursts can be larger, and there is no hard upper bound.
- **No automatic failover.** Promotion is a human decision after fencing.

### Primary configuration

Add these to the primary's `postgresql.conf`; the rest of the common values from Section A still apply.

```conf
wal_level = replica                    # stream all changes needed by a standby
max_wal_senders = 10                   # allow the standby and operational tools to connect
max_replication_slots = 10             # one physical slot per standby plus headroom
wal_keep_size = 1GB                    # short-term WAL retention while a standby is disconnected
wal_log_hints = on                     # required for pg_rewind of a diverged former primary
archive_mode = on                      # PITR is still required in DR mode
archive_command = 'test ! -f /srv/pgarchive/%f && cp %p /srv/pgarchive/%f'
synchronous_commit = on                # local flush only in async mode
synchronous_standby_names = ''         # async: do not wait for the standby
max_slot_wal_keep_size = 10GB          # cap WAL retained by an inactive slot; alert before this is reached
```

Create a dedicated replication role. Use a placeholder password and keep the real value in the secret manager or a `pgpass` file:

```sql
CREATE ROLE replicator WITH REPLICATION LOGIN PASSWORD '<REPLICATION_PASSWORD>';
```

Allow the standby to connect for replication in `pg_hba.conf`:

```conf
# TYPE   DATABASE      USER          ADDRESS         METHOD
host     replication   replicator    10.0.0.12/32    scram-sha-256
# Add the second standby only when you use one:
host     replication   replicator    10.0.0.13/32    scram-sha-256
```

Reload PostgreSQL after editing `pg_hba.conf`:

```bash
sudo systemctl reload postgresql
```

Create one physical slot per standby **before** the base backup. Pass `true` as `immediately_reserve` so PostgreSQL records a `restart_lsn` at creation and starts retaining WAL right away:

```sql
SELECT pg_create_physical_replication_slot('standby_b', true);
```

PostgreSQL 16 defaults `immediately_reserve` to `false`, which leaves `restart_lsn` as `NULL` until the first standby connects; WAL written in that interval is not protected by the slot.

A slot is not free: if the standby is down, WAL accumulates until `max_slot_wal_keep_size` is reached. Monitor it and rebuild the standby if the slot is invalidated.

### Base backup and standby setup

On site B, stop PostgreSQL and take a base backup directly from the primary. Only run this on a standby host whose data directory you intend to replace; never on the primary:

```bash
sudo systemctl stop postgresql
sudo rm -rf /var/lib/postgresql/16/main/*
sudo -u postgres pg_basebackup \
  -d "host=10.0.0.11 port=5432 user=replicator application_name=standby_b" \
  -D /var/lib/postgresql/16/main \
  -Fp -Xs -P -R -S standby_b
```

`-R` writes `standby.signal` and a `primary_conninfo` that copies the connection settings, including `application_name`; without the explicit `application_name`, libpq defaults it to `walreceiver`. `-S` sets `primary_slot_name`. After the backup, confirm that `postgresql.auto.conf` contains `application_name=standby_b`. The explicit block below is the authoritative value and is required when you use a `passfile`. `postgresql.auto.conf` is read after `postgresql.conf`, so leaving a different generated copy in place would make it win.

```conf
# /var/lib/postgresql/16/main/postgresql.auto.conf on the standby
hot_standby = on                       # allow read-only queries while the standby is in recovery
primary_conninfo = 'host=10.0.0.11 port=5432 user=replicator application_name=standby_b passfile=/var/lib/postgresql/.pgpass'
primary_slot_name = 'standby_b'        # must match the slot created on the primary
recovery_target_timeline = 'latest'    # follow a promotion to a new timeline
restore_command = 'cp /srv/pgarchive/%f %p'  # fetch archived WAL when streaming cannot supply it
```

Keep the password out of `postgresql.conf` and out of shell history. Create `/var/lib/postgresql/.pgpass` with owner `postgres`, mode `0600`:

```text
10.0.0.11:5432:replication:replicator:<REPLICATION_PASSWORD>
```

Start the standby and verify it is in recovery:

```bash
sudo systemctl start postgresql
sudo -u postgres psql -c "SELECT pg_is_in_recovery();"   # t
```

On the primary:

```sql
SELECT application_name, state, sync_state, replay_lag
FROM pg_stat_replication;
```

Expected: `application_name = standby_b`, `state = streaming`, `sync_state = async`.

### Monitoring replication

On the primary, measure both byte lag and time lag:

```sql
SELECT application_name,
       state,
       sync_state,
       pg_wal_lsn_diff(pg_current_wal_lsn(), sent_lsn)   AS send_lag_bytes,
       pg_wal_lsn_diff(pg_current_wal_lsn(), write_lsn)  AS write_lag_bytes,
       pg_wal_lsn_diff(pg_current_wal_lsn(), flush_lsn)  AS flush_lag_bytes,
       pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS replay_lag_bytes,
       write_lag, flush_lag, replay_lag
FROM pg_stat_replication;
```

On the standby:

```sql
SELECT pg_is_in_recovery(),
       pg_last_wal_receive_lsn(),
       pg_last_wal_replay_lsn(),
       now() - pg_last_xact_replay_timestamp() AS replay_delay;
```

Compare the standby's `pg_last_wal_replay_lsn()` with the primary's `pg_current_wal_lsn()`. The byte delta is the amount of WAL the standby still has to replay.

Suggested alert thresholds; tune them to your measured baseline:

| Signal | Warning | Page |
| --- | --- | --- |
| `replay_lag` in the same region | > 5 seconds for 2 minutes | > 30 seconds, or growing steadily |
| `replay_lag` cross-region | > 30 seconds for 5 minutes | > 120 seconds |
| Replay byte delta | > 64 MiB and growing for 5 minutes | > 512 MiB, or the slot's retained WAL is near `max_slot_wal_keep_size` |
| Slot retained WAL | > 5 GiB | > 8 GiB (the cap is 10 GiB) |
| `pg_stat_archiver.failed_count` | Any new failure | Repeated failures, or `last_failed_wal` not advancing |
| Standby `pg_is_in_recovery()` | Unexpected `false` | Page immediately — the standby may have promoted itself or been misconfigured |

Also monitor disk space on `pg_wal` and on the archive target. A replication slot plus a broken archive command is the usual way a primary fills its disk.

### When the standby dies

In async mode, **writes continue**. That is the main reason to choose async. The primary stops sending WAL to the standby, the slot retains WAL, and the RPO grows until the standby returns.

Required response:

1. Alert that replication has stopped and record the time.
2. Check the standby host, PostgreSQL logs, network, and `pg_stat_replication`.
3. Watch slot retained WAL and archive health; free space is now the primary risk.
4. Restore the standby, or rebuild it from a fresh base backup if it cannot catch up.
5. Do not drop the slot unless you accept losing the standby; if the slot is invalidated, a fresh base backup is required.

### Planned switchover

The full command sequence is Runbook R1. The semantics are:

1. **Stop writes first.** Stop the API and worker, or put the app in maintenance. Do not keep writing while you wait for the standby to catch up — the target moves and the standby never reaches it.
2. Record the primary's current LSN and switch the WAL segment so the last records are archived.
3. Wait until the standby's `pg_last_wal_replay_lsn()` is at least the recorded primary LSN. This is the "replay lag = 0" checkpoint.
4. **Fence the old primary** with STONITH, power control, or network isolation. A clean `pg_ctl stop` alone is not enough if the host could restart and accept writes.
5. Promote the standby and verify `pg_is_in_recovery()` is `false`.
6. Repoint `db-primary.internal` at site B.
7. Deploy the same release to site B if it is not already there. Start one `api` process so `init_db` applies any migration, wait for `/health`, then start the remaining API processes, workers, and frontend.
8. Rebuild the old primary as a standby (Runbook R3) and verify the replication direction and lag.
9. Update monitoring, backup jobs, and the on-call notes to the new primary.

### Unplanned failover

1. Declare an incident and confirm the primary is unreachable from more than one vantage point: the app, monitoring, and an independent witness.
2. **Fence before promoting.** Use STONITH or a quorum decision that isolates the old primary. If you cannot fence, do not promote; a longer outage is safer than split-brain.
3. Promote the standby and verify it is no longer in recovery.
4. Repoint DNS and start one API, then the remaining API and worker processes.
5. Accept the data loss: the last transactions committed on the old primary but not replicated are gone.
6. Rebuild the old primary as a standby. Never start it as a primary again.

**Accepted risk:** a run that the old primary marked `success` may disappear, and the worker may already have executed its side effects. Re-running the task can duplicate an HTTP call, email, SQL statement, or SSH command. Mitigation is an operator-level idempotency key; it is **not part of Phase 1** and is not a reason to delay failover.

**Fencing is mandatory.** STONITH or a quorum witness is required. Without fencing, two nodes can both accept writes, both execute workers, and duplicate side effects. This guide does not include an automatic failover orchestrator; promotion is an operator action.

---

## Section C — Sync DR (advanced)

### What changes from Async DR

Use this only after Async DR is running and commit latency has been measured. It is the highest-complexity option and is not the starting point.

Only one primary setting changes; `synchronous_commit` is already `on` in Section B and stays `on`:

```conf
synchronous_standby_names = 'standby_b'       # the named standby must acknowledge
```

Everything else — the replication role, `pg_hba.conf`, slot creation, `pg_basebackup`, the standby's `primary_conninfo`, `primary_slot_name`, `hot_standby`, `restore_command`, monitoring, planned switchover, unplanned failover, and fencing — is exactly as in **Section B**. Do not copy those steps into a second procedure; use the Section B steps and apply the differences below.

### One standby: availability is coupled

With a single standby, `synchronous_standby_names = 'standby_b'` means every commit waits for that standby to flush. If the standby dies, **writes block**. They do not silently continue.

`standby_b` here is the standby's `application_name`, not the slot name or the hostname. Section B sets it in the `pg_basebackup` connection string and keeps it in `primary_conninfo`; if those names differ, `sync_state` stays `async` and every commit waits forever.

- Alert immediately when `pg_stat_replication` is empty, when `sync_state` is not `sync`, or when `SyncRep` waits appear.
- Do not silently set `synchronous_standby_names = ''` to "fix" the outage. Degrading to async is a durability decision: open an incident, record who made the change and why, alert, and set a reminder to restore sync.
- If the standby cannot be recovered quickly, the planned options are: restore the standby, or deliberately accept async with the incident record and a named owner. There is no automatic downgrade.

### Two standbys: `ANY 1`

With a third database, two standbys can provide both RPO 0 and write availability:

```conf
synchronous_standby_names = 'ANY 1 (standby_b, standby_c)'
```

- At least one named standby must acknowledge each commit.
- If one standby dies, the other continues to satisfy the sync requirement and writes keep flowing.
- The cost is a **third database** and a third copy of the data.
- Both standbys must use distinct `application_name` values in `primary_conninfo`, and each needs its own slot and `pg_hba` line.

`ANY 1` is still synchronous: the RPO for committed transactions is 0 as long as one named standby is connected.

### Commit latency

Sync adds at least **one network round trip** per commit, plus the standby's local flush. Cross-region deployments must measure this before enabling sync:

- Measure write p50 and p95 latency with async, then with sync, at representative load.
- Measure the network RTT between sites.
- Do not enable sync for the first time during a peak period.
- If the added latency is unacceptable, keep async or use `ANY 1` with a nearby second standby.

`remote_apply` is stricter than `on`: it also waits for replay, so a reader on the standby sees the commit. It adds another round trip and is not required for RPO 0. Use it only if read-after-write on the standby is a product requirement.

### Before switching to sync

Confirm the standby is actually connected before you set the name:

```sql
SELECT application_name, state, sync_state, replay_lag
FROM pg_stat_replication;
```

Require `state = streaming`, a small `replay_lag`, and the intended `application_name`. If you set a name that is not connected, every write waits until it appears.

Then follow [Switching between async and sync at runtime](#switching-between-async-and-sync-at-runtime).

### Sync verification differences

- `SHOW synchronous_standby_names;` must show the intended name or `ANY 1 (...)`.
- `pg_stat_replication.sync_state` must be `sync` for the named standby (or `quorum` for an `ANY` configuration).
- Stopping the only standby must block writes and raise an alert. Test this in staging, never as a surprise in production.
- A test transaction committed before failover must exist on the promoted standby. That is the RPO 0 check.

---

## Switching between async and sync at runtime

You can change durability without changing code, restarting PostgreSQL, or running a migration. `synchronous_standby_names` is reloadable; `synchronous_commit` is already `on` in Section B and stays `on`.

### Async to sync, one standby

```sql
ALTER SYSTEM SET synchronous_standby_names = 'standby_b';
SELECT pg_reload_conf();
```

### Async to sync, two standbys

```sql
ALTER SYSTEM SET synchronous_standby_names = 'ANY 1 (standby_b, standby_c)';
SELECT pg_reload_conf();
```

### Sync back to async

```sql
ALTER SYSTEM SET synchronous_standby_names = '';
SELECT pg_reload_conf();
```

### Verify the change

```sql
SHOW synchronous_standby_names;
SHOW synchronous_commit;

SELECT application_name, state, sync_state, replay_lag
FROM pg_stat_replication;
```

`sync_state` should be `sync` for the named standby, or `quorum` for an `ANY` configuration. If it stays `potential` or `async`, the standby is not connected or the name does not match its `application_name`.

### Safety rules

- **Confirm the standby is connected before setting its name.** Setting a name with no matching standby makes every commit wait.
- **Reverting to async is a durability change.** It must be recorded in the incident or change ticket, alerted, and owned. It must not be a silent workaround.
- **Runtime switch does not create a standby.** The standby must already exist, stream, and be caught up.
- **Watch commit latency** after the change. A sudden jump means the standby or the network is not keeping up.
- **Do not use `ALTER SYSTEM` as a substitute for fencing.** If the old primary is still alive, changing sync settings does not prevent split-brain.

---

## Backup and restore (all modes)

Every mode uses the same three layers. None is sufficient alone.

| Layer | What it protects | Typical RPO | Typical RTO |
| --- | --- | --- | --- |
| WAL archive + base backup (PITR) | Database corruption, bad migration, accidental delete, site loss with no standby | Minutes (archive interval) | Tens of minutes to hours |
| Daily logical dump (`pg_dump`) | Single table or row, fast selective restore | Up to 24 hours | Minutes for a small dump |
| VM image | Whole-machine replacement, OS corruption, fast same-spec rebuild | Last image; crash-consistent unless quiesced | Minutes |

### PITR

PITR requires `archive_mode = on`, a working `archive_command`, and a base backup. The settings are in Section A and Section B.

- Send WAL to **off-site object storage** or a storage gateway reachable from both sites. A local directory on the primary is not an off-site copy. In the examples, `/srv/pgarchive` is a mounted archive gateway, not a directory that exists only on the primary.
- Keep at least **14 days** of WAL and **4 weekly** base backups; adjust to the retention policy.
- Verify archiving continuously:

```sql
SELECT archived_count, failed_count, last_archived_wal,
       last_archived_time, last_failed_wal, last_failed_time
FROM pg_stat_archiver;
```

A base backup:

```bash
sudo -u postgres pg_basebackup \
  -h 10.0.0.11 -p 5432 -U replicator \
  -D /srv/backups/base/$(date +%F) \
  -Fp -Xs -P
```

Restore to a **separate** instance, never over the production data directory:

1. Install PostgreSQL 16 and stop it.
2. Restore the base backup into an empty `PGDATA` and set ownership to `postgres`.
3. Add a `recovery.signal` file.
4. Configure recovery in `postgresql.conf`:

```conf
restore_command = 'cp /srv/pgarchive/%f %p'
recovery_target_time = '2026-01-01 00:00:00+00'
recovery_target_action = 'promote'
```

5. Start PostgreSQL and watch the log for `redo done` or `recovery stopping before ...`.
6. Verify the recovered database with read-only queries, then decide whether to promote it or export the needed rows.

For a full-site restore, use the same procedure on the DR host, then point `db-primary.internal` at it only after verification.

### Logical backup

Run `pg_dump` daily and keep at least **30 days**, with one copy off-site:

```bash
sudo -u postgres pg_dump -Fc -h 10.0.0.11 -U postgres \
  -d orchestrator \
  -f /srv/backups/logical/orchestrator-$(date +%F).dump
```

Restore to a scratch database first:

```bash
sudo -u postgres createdb -h 10.0.0.11 -U postgres orchestrator_restore
sudo -u postgres pg_restore -h 10.0.0.11 -U postgres \
  -d orchestrator_restore /srv/backups/logical/orchestrator-2026-01-01.dump
```

A logical dump is for selective recovery, not for PITR. It cannot replay to an arbitrary second.

### VM image backup

A VM image is the **whole-machine recovery layer**. Use it to bring back a machine of the same specification quickly, including the OS, PostgreSQL binaries, configuration, and data volume.

It **does not replace PITR**:

- An image taken while PostgreSQL is running is only **crash-consistent**. It is equivalent to pulling the power at that moment.
- For a consistent image, either **quiesce** first (stop writes or stop PostgreSQL), or wrap the snapshot with PostgreSQL's own backup API:

```sql
-- Run both calls in the same session; take the VM snapshot between them.
SELECT pg_backup_start('image-backup', fast => true);
-- take the VM snapshot now
SELECT pg_backup_stop();
```

- In async mode, an image restored from the standby may be **behind** the primary. Do not promote it blindly; resync it from the primary or rebuild it as a standby.
- Keep at least one image **off-site**.
- Run a **restore drill every quarter**: boot the image in an isolated network, start PostgreSQL, run `pg_isready`, and verify a known table and the latest run row.

### Restore decision table

| Incident | First choice | Why / caveat |
| --- | --- | --- |
| One table or a few rows deleted | PITR to a separate instance just before the delete, then export the rows; or the latest logical dump if the loss is older than the dump interval | Never replay PITR over production |
| Whole machine lost | VM image on a same-spec machine, then PITR forward to the last archived WAL | The image is crash-consistent; PITR closes the gap |
| Site lost | Promote the standby (Async or Sync); with no standby, restore base + WAL on the DR host | Async may lose the last unreplicated transactions |
| Logical corruption (bad `DELETE` or `UPDATE`) | PITR to a separate instance before the bad transaction; verify, then export or switch over | Identify the transaction time first; do not replay over production |
| Disk full or data-file corruption | Restore base + WAL to a new volume; use the VM image if the whole host is affected | Never delete files under `pg_wal` by hand |

---

## Runbooks

The commands use the repository's compose file for the application tier. If the three roles run under systemd, substitute the equivalent `systemctl stop|start` commands. PostgreSQL commands assume the Debian/Ubuntu layout: service `postgresql`, data directory `/var/lib/postgresql/16/main`. On Debian/Ubuntu, add `/usr/lib/postgresql/16/bin` to the `postgres` user's `PATH`, or prefix the PostgreSQL binaries in the commands below.

### R1 — Planned switchover (site A to site B)

**Preflight**

```bash
# Replication is streaming and caught up.
psql -h db-primary.internal -U postgres -c \
  "SELECT application_name, state, sync_state, replay_lag FROM pg_stat_replication;"

# Archive is healthy.
psql -h db-primary.internal -U postgres -c \
  "SELECT archived_count, failed_count, last_failed_wal FROM pg_stat_archiver;"

# DNS TTL is low enough for the switch window.
dig +short db-primary.internal
```

**Steps**

1. Enter maintenance and stop writes:

```bash
docker compose stop api worker
```

2. Record the target LSN and archive the current segment:

```bash
PRIMARY_LSN=$(psql -h db-primary.internal -U postgres -Atc "SELECT pg_current_wal_lsn();")
psql -h db-primary.internal -U postgres -c "SELECT pg_switch_wal();"
```

3. On site B, wait until replay reaches the target. This is why writes were stopped first:

```bash
watch -n 1 "psql -h 10.0.0.12 -U postgres -Atc \
  \"SELECT pg_last_wal_replay_lsn() >= '$PRIMARY_LSN'::pg_lsn;\""
# wait for: t
```

4. Fence the old primary with STONITH, power control, or network isolation. Keep it offline for the rest of the switchover. Fence only after the standby has replayed the recorded LSN, so fencing cannot cut off WAL that the standby still needs.

5. Promote:

```bash
sudo -u postgres pg_ctl promote -D /var/lib/postgresql/16/main
# or: psql -h 10.0.0.12 -U postgres -c "SELECT pg_promote(wait => true);"
psql -h 10.0.0.12 -U postgres -Atc "SELECT pg_is_in_recovery();"   # f
```

6. Repoint `db-primary.internal` to `10.0.0.12` and verify:

```bash
dig +short db-primary.internal
```

7. Start one API so `init_db` runs, then the rest:

```bash
docker compose up -d api
curl -fsS http://127.0.0.1:8765/health
docker compose up -d worker frontend
```

8. Rebuild the old primary as a standby with R3. Do not start it as a primary.

9. Update monitoring, backup jobs, and on-call notes to the new primary.

**Checkpoints**

- [ ] Standby replay LSN reached the recorded target.
- [ ] `pg_is_in_recovery()` is `false` on the new primary.
- [ ] `pg_controldata` shows a new timeline.
- [ ] `/health` returns `{"status":"ok"}`.
- [ ] A worker claims and completes a test run.
- [ ] Old primary is fenced and later rebuilt as a standby.
- [ ] Replication is streaming in the new direction with lag near zero.

### R2 — Unplanned failover

1. Declare an incident and confirm the primary is unreachable from the app, monitoring, and an independent witness.
2. **Fence before promoting.** Use STONITH or quorum isolation. If fencing is unavailable, do not promote.
3. Promote the standby:

```bash
sudo -u postgres pg_ctl promote -D /var/lib/postgresql/16/main
psql -h 10.0.0.12 -U postgres -Atc "SELECT pg_is_in_recovery();"   # f
```

4. Repoint DNS and start the app:

```bash
docker compose up -d api
curl -fsS http://127.0.0.1:8765/health
docker compose up -d worker frontend
```

5. Assess data loss and duplicate side effects. The last unreplicated commits are gone. A run that looked `success` may need to be re-run, and its external side effects may repeat. This is an accepted risk until operator idempotency keys exist.
6. Rebuild the old primary as a standby with R3. Never reattach it as a primary.
7. After recovery, reconcile run and audit counts, check for duplicate emails or SQL statements, and notify the affected task owners.

**Checkpoints**

- [ ] Fencing decision recorded with a timestamp and operator name.
- [ ] New primary reports `pg_is_in_recovery() = false`.
- [ ] `/health` and login work through nginx.
- [ ] A worker claims a test run.
- [ ] Duplicate side-effect review completed.
- [ ] Old primary is offline until rebuilt.

### R3 — Rebuild a standby (`pg_rewind` or `pg_basebackup`)

Use `pg_rewind` when the old primary diverged but is otherwise healthy, and `pg_basebackup` when rewind fails, the timeline history is complex, or you want a guaranteed clean copy.

First create the standby's slot on the **new** primary so the rebuilt standby can stream. Pass `true` so the slot reserves WAL immediately:

```sql
SELECT pg_create_physical_replication_slot('standby_a', true);
```

Use a name that matches the site being rebuilt (`standby_a` when rebuilding site A, `standby_b` when rebuilding site B).

**Option A: `pg_rewind`**

```bash
sudo systemctl stop postgresql
sudo -u postgres pg_rewind \
  --target-pgdata=/var/lib/postgresql/16/main \
  --source-server="host=10.0.0.12 port=5432 user=postgres dbname=postgres"
```

Use a maintenance superuser for the source connection; a replication-only role may not have enough privileges. Then ensure `standby.signal` exists, set `primary_conninfo` to the new primary with `application_name=standby_a` and `primary_slot_name = 'standby_a'`, and start PostgreSQL. `pg_rewind` requires `wal_log_hints = on` or data checksums.

**Option B: fresh base backup**

```bash
sudo systemctl stop postgresql
sudo rm -rf /var/lib/postgresql/16/main/*
sudo -u postgres pg_basebackup \
  -d "host=10.0.0.12 port=5432 user=replicator application_name=standby_a" \
  -D /var/lib/postgresql/16/main \
  -Fp -Xs -P -R -S standby_a
sudo systemctl start postgresql
```

**Checkpoints**

- [ ] `pg_is_in_recovery()` is `true`.
- [ ] `pg_stat_replication` on the new primary shows the standby as `streaming`.
- [ ] Replay lag returns to the normal threshold.
- [ ] The old primary stays fenced until the rebuild completes.

### R4 — Switch back to the original site

Use R1 in the reverse direction. Before starting:

- The original site's PostgreSQL has been rebuilt as a standby (R3) and is caught up.
- DNS TTL is low.
- The same preflight checks pass for the new direction.
- The application release on both sites is the same.

After switching back, rebuild the other site as a standby and verify replication direction and lag. Do not run two primaries during the transition.

### R5 — Deploy rollback

1. Stop the worker first so it stops claiming new runs, then stop the API.
2. Deploy the previous immutable image tag with the same environment and volumes.
3. Start one API, wait for `/health`, then start the remaining API and worker processes and the frontend.
4. `init_db` migrations are idempotent, but they are **not purely additive** in this repository: some releases include `DROP COLUMN`. Do not assume that an older application image tolerates a newer schema. If a release contained a destructive or otherwise incompatible migration, **do not roll back in place**: restore the pre-deploy base backup plus WAL to a separate instance, verify it, then repoint the app.
5. Check replication is still streaming and lag is normal after the rollback.

**Checkpoints**

- [ ] `/health` returns 200.
- [ ] Login works through nginx.
- [ ] A debug or test run reaches `success` and a worker claims it.
- [ ] Replication lag is unchanged.
- [ ] The previous image digest is recorded in the change ticket.

---

## Verification checklist

Run the common checks in every mode, then the checks for the mode you deployed.

### Common

- [ ] `GET /health` returns `{"status":"ok"}`.
- [ ] Login succeeds through nginx at `/api/auth/login`.
- [ ] A published task can be triggered and reaches `success`.
- [ ] A worker claims the run and writes an attempt log under `LOG_DIR`.
- [ ] The API and worker read the same `CREDENTIAL_KEY`; a stored connection password decrypts after a restart.
- [ ] `pg_basebackup` + WAL restore to a scratch instance succeeds.
- [ ] `pg_dump` restores to a scratch database.
- [ ] Ports `5432`, `8765`, and `43123` are not reachable from the public internet.
- [ ] Monitoring alerts fire during a controlled test.

### Single node

- [ ] `SHOW synchronous_standby_names;` is empty.
- [ ] `SHOW synchronous_commit;` is `on`.
- [ ] `pg_stat_archiver.failed_count` is not increasing.
- [ ] A PITR restore drill has been completed in the last quarter.
- [ ] A VM image restore drill has been completed and the restored machine reaches `/health` plus a successful test run.
- [ ] `max_connections` has at least 20 free connections at peak.

### Async DR

- [ ] `pg_stat_replication` shows `state = streaming` and `sync_state = async`.
- [ ] Replay lag stays under the agreed threshold for 15 minutes under representative load.
- [ ] Stopping the standby does **not** stop writes; an alert fires; restarting it catches up.
- [ ] Fencing has been tested in a lab or drill.
- [ ] A planned switchover drill completes with the R1 checkpoints.
- [ ] An unplanned failover drill completes with the R2 checkpoints.
- [ ] After promotion, a worker claims a run on the new primary.
- [ ] Old primary rebuild with R3 succeeds and streams in the new direction.

### Sync DR

- [ ] `SHOW synchronous_standby_names;` is `standby_b` or `ANY 1 (standby_b, standby_c)`.
- [ ] `pg_stat_replication.sync_state` is `sync` (or `quorum`).
- [ ] Stopping the only standby blocks writes; an alert fires within one minute; restarting it unblocks writes.
- [ ] Commit p95 latency is measured before and after enabling sync and is within budget.
- [ ] A test transaction committed before failover exists on the promoted standby.
- [ ] Any change back to async has a ticket, an alert, and a named owner; there is no silent degradation.
- [ ] With `ANY 1`, stopping one standby leaves writes available and the other standby `sync` or `quorum`.

---

## Troubleshooting

### Replication lag is large

**Check**

```sql
-- Primary
SELECT application_name, state, sync_state,
       pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS replay_lag_bytes,
       write_lag, flush_lag, replay_lag
FROM pg_stat_replication;

SELECT slot_name, active,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal
FROM pg_replication_slots;
```

**Likely causes**

- Network throughput or packet loss between sites.
- The standby cannot replay fast enough (single-threaded recovery, slow disk, long transactions).
- A checkpoint or a large `VACUUM` on the primary.
- The standby is doing heavy read queries and competing for I/O.

**Fix**

- Fix the network or move the standby closer.
- Increase `max_wal_size` and `checkpoint_timeout` to reduce checkpoint spikes.
- Keep long transactions short; they delay replay visibility.
- Add I/O capacity on the standby.
- If the slot has retained a large amount of WAL and the standby cannot catch up, rebuild it from a fresh base backup.

### `archive_command` fails

**Check**

```sql
SELECT archived_count, failed_count, last_archived_wal,
       last_failed_wal, last_failed_time
FROM pg_stat_archiver;
```

Test the command as the `postgres` user, not as root:

```bash
sudo -u postgres test -w /srv/pgarchive && echo writable
sudo -u postgres touch /srv/pgarchive/.probe && rm /srv/pgarchive/.probe
```

**Likely causes**

- The archive mount is missing, read-only, or full.
- The `postgres` user cannot write the directory.
- The archive credentials expired.
- The command returns non-zero for a file that already exists.

**Fix**

- Restore the mount and permissions.
- Correct the command and test it manually.
- Do not delete `.ready` files or `pg_wal` segments by hand. PostgreSQL retries failed archives; once the command works, force the next segment with `SELECT pg_switch_wal();`.
- If `pg_wal` is filling the disk, fix archiving first, then consider a carefully reviewed cleanup.

### The standby will not start

**Check**

```bash
sudo -u postgres test -f /var/lib/postgresql/16/main/standby.signal && echo standby-signal-ok
sudo -u postgres cat /var/lib/postgresql/16/main/postgresql.auto.conf
sudo -u postgres ls -l /var/lib/postgresql/.pgpass
sudo journalctl -u postgresql -n 100 --no-pager
```

**Likely causes**

- `standby.signal` is missing.
- `primary_conninfo` has the wrong host, user, or `application_name`.
- `.pgpass` has the wrong owner or mode (must be `0600`, owned by `postgres`).
- `pg_hba.conf` on the primary does not allow the replication connection.
- The slot does not exist, or the timeline is wrong.
- The data directory ownership is wrong after a restore.

**Fix**

- Create `standby.signal` and correct `primary_conninfo`.
- Fix `.pgpass` ownership and mode.
- Add the replication line to `pg_hba.conf` and reload the primary.
- Create the slot, or rebuild with `pg_basebackup`.
- Set `recovery_target_timeline = 'latest'` and verify `restore_command` can fetch the requested WAL.

### Writes are stuck in sync mode

**Check**

```sql
SELECT pid, state, wait_event_type, wait_event, query
FROM pg_stat_activity
WHERE wait_event_type = 'SyncRep';

SELECT application_name, state, sync_state, replay_lag
FROM pg_stat_replication;
```

**Likely causes**

- The named standby is down or disconnected.
- `application_name` in `primary_conninfo` does not match `synchronous_standby_names`.
- The standby is connected but cannot flush or replay fast enough.
- The network is dropping the acknowledgement.

**Fix**

- Restore the standby and confirm `state = streaming`.
- Correct the name mismatch.
- If the standby cannot be restored quickly, make a deliberate, recorded degradation to async with an incident ticket and an alert. Never do it silently.
- Do not repeatedly toggle the setting; each change adds risk and obscures the audit trail.

### Disk is full

**Check**

```bash
df -h
sudo du -sh /var/lib/postgresql/16/main/pg_wal
sudo du -sh /srv/pgarchive 2>/dev/null
```

```sql
SELECT slot_name, active,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal
FROM pg_replication_slots;

SELECT archived_count, failed_count, last_failed_wal
FROM pg_stat_archiver;
```

**Likely causes**

- `archive_command` is failing, so WAL cannot leave `pg_wal`.
- An inactive replication slot is retaining WAL.
- Attempt logs or PostgreSQL logs are growing without rotation.
- A large temporary file or a runaway query.

**Fix**

- Repair archiving first.
- Rebuild or remove an invalid slot only after deciding the standby can be recreated.
- Set `max_slot_wal_keep_size` below the volume size and alert before it is reached.
- Rotate logs and clean old attempt logs through the application's retention settings.
- **Never** delete files under `pg_wal` manually; that can make the cluster unrecoverable.

### Port conflict

**Check**

```bash
sudo ss -ltnp | grep -E ':(5432|8765|43123)\b'
```

**Likely causes**

- A host-installed PostgreSQL is already listening on `5432` while a container also tries to publish it.
- A previous application container is still running.
- Another service uses `8765` or `43123`.

**Fix**

- Stop the unused service, or change the published host port and the matching `DATABASE_URL` / `API_BASE_URL`.
- Keep the database port private; do not expose it publicly to avoid a conflict.
- Restart the affected role and re-run the health check.

---

## Air-gapped / Offline Ubuntu deployment

Use `docker-compose.prod.yml` when deploying prebuilt images to production or an Ubuntu host with no internet access. Unlike `docker-compose.yml`, it contains no `build:` blocks, enables `restart: unless-stopped`, `init: true`, and `json-file` log rotation (`10m` × `5`) on every service, shares one backend image between `api` and `worker`, and fails fast if `SECRET_KEY`, `LOCAL_ADMIN_PASSWORD`, or both `POSTGRES_PASSWORD` and `DATABASE_URL` are missing. For an external PostgreSQL 16 server, pair it with `docker-compose.prod.external-db.yml` (see Step 3 below).

All healthchecks in `docker-compose.prod.yml` use only standard Compose v2 keys (`test`, `interval`, `timeout`, `retries`, `start_period`) so older Compose v2 releases on Ubuntu 22.04 parse the file cleanly.

### 1. Pre-install Docker on the offline Ubuntu host

On an internet-connected Ubuntu machine matching the target Ubuntu release (22.04 or 24.04) and CPU architecture (`amd64`), download the official Docker Engine, CLI, containerd, and Compose plugin `.deb` packages (`docker-ce`, `docker-ce-cli`, `containerd.io`, `docker-buildx-plugin`, `docker-compose-plugin`) and their dependencies, transfer them offline, and install them with:

```bash
sudo dpkg -i ./docker-debs/*.deb
sudo systemctl enable --now docker
docker --version && docker compose version
```

### 2. Build and bundle images on the online host

Always build for the target host architecture (typically `linux/amd64`) and use explicit version tags so upgrades and rollbacks remain deterministic. Do **not** add `# syntax=docker/dockerfile:1` to the Dockerfiles; omitting it avoids outbound BuildKit frontend pulls during offline builds.

```bash
RELEASE_TAG="2027.01.02"

docker build --platform linux/amd64 -t "taskops-backend:${RELEASE_TAG}" ./backend
docker build --platform linux/amd64 -t "taskops-frontend:${RELEASE_TAG}" ./frontend
docker pull --platform linux/amd64 postgres:16.16-bookworm

mkdir -p ./offline-bundle
docker save \
  "taskops-backend:${RELEASE_TAG}" \
  "taskops-frontend:${RELEASE_TAG}" \
  postgres:16.16-bookworm \
  | gzip -c > "./offline-bundle/taskops-images-${RELEASE_TAG}.tar.gz"

sha256sum "./offline-bundle/taskops-images-${RELEASE_TAG}.tar.gz" \
  > "./offline-bundle/taskops-images-${RELEASE_TAG}.tar.gz.sha256"
```

Include `docker-compose.prod.yml`, `docker-compose.prod.external-db.yml` (if connecting to an external PostgreSQL server), `.env.example`, `docs/nginx.example.conf`, and any required `./python-scripts` or `./plugins` directories in the transfer bundle.

> **PostgreSQL image OS / collation warning:** `docker-compose.prod.yml` defaults to `postgres:16.16-bookworm` (Debian 12 glibc). For a **brand-new** offline server with an empty database volume, you may set `POSTGRES_IMAGE=postgres:16.16-alpine` to shrink the database image by roughly 213 MB (musl libc). **Never** switch an existing `postgres-data` volume between Debian 12 (`bookworm`), Debian 13 (`trixie` — the current floating `postgres:16` tag), and Alpine (`musl`). Different glibc/musl collation versions can silently corrupt indexes; migrate across OS families only with a logical `pg_dump` / `pg_restore`.

### 3. Load images and start on the offline host

Set `RELEASE_TAG` to match the bundle exported in Step 2, verify the archive checksum, import the images, create a restricted `.env` file, and start the stack without attempting any build or registry pull:

```bash
cd /opt/taskops
RELEASE_TAG="2027.01.02"
sha256sum -c "./offline-bundle/taskops-images-${RELEASE_TAG}.tar.gz.sha256"
docker load -i "./offline-bundle/taskops-images-${RELEASE_TAG}.tar.gz"

cp .env.example .env
chmod 600 .env
```

Edit `.env` to set all required production keys (`POSTGRES_PASSWORD`, `SECRET_KEY`, `LOCAL_ADMIN_PASSWORD`, `TASKOPS_BACKEND_IMAGE`, `TASKOPS_FRONTEND_IMAGE`, and `POSTGRES_IMAGE`):

```dotenv
ENVIRONMENT=production
POSTGRES_IMAGE=postgres:16.16-bookworm
TASKOPS_BACKEND_IMAGE=taskops-backend:2027.01.02
TASKOPS_FRONTEND_IMAGE=taskops-frontend:2027.01.02
POSTGRES_USER=orchestrator
POSTGRES_PASSWORD=<strong-random-db-password>
POSTGRES_DB=orchestrator
SECRET_KEY=<at-least-32-random-characters>
CREDENTIAL_KEY=<optional-fernet-key-from-secret-manager>
LOCAL_ADMIN_USERNAME=admin
LOCAL_ADMIN_PASSWORD=<strong-initial-admin-password>
# Allow internal API/webhook targets reachable from the private network:
HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS=0
HTTP_OPERATOR_ALLOWED_HOSTS=internal-api.corp.local,10.0.0.0/8
```

Generate strong values with `openssl rand -hex 32` (for `SECRET_KEY` and passwords).

Start and verify health:

```bash
docker compose -f docker-compose.prod.yml up -d --no-build --pull=never
docker compose -f docker-compose.prod.yml ps
curl -fsS http://127.0.0.1:8765/health
curl -fsS http://127.0.0.1:43123/login > /dev/null && echo "frontend ok"
```

All four services (`postgres`, `api`, `worker`, `frontend`) should report `healthy`.

**External PostgreSQL mode:** when `api` and `worker` connect to an external DBA-managed PostgreSQL 16 instance, set `DATABASE_URL` in `.env` (plus `SECRET_KEY`, `LOCAL_ADMIN_PASSWORD`, `TASKOPS_BACKEND_IMAGE`, and `TASKOPS_FRONTEND_IMAGE`; `POSTGRES_PASSWORD` and `POSTGRES_IMAGE` are not required) and add `docker-compose.prod.external-db.yml` so the bundled `postgres` container is not started (requires Docker Compose v2.24+ for `!override`/`!reset`):

```bash
docker compose -f docker-compose.prod.yml -f docker-compose.prod.external-db.yml up -d --no-build --pull=never
docker compose -f docker-compose.prod.yml -f docker-compose.prod.external-db.yml ps
```

In external PostgreSQL mode, the three application services (`api`, `worker`, `frontend`) should report `healthy`.

### 4. Oracle 11g Instant Client mount (optional)

`python-oracledb` uses Thin mode by default (Oracle 12.1+). For legacy Oracle 11g databases, place the Linux x86-64 Oracle Instant Client binaries in `/opt/taskops/instantclient` on the offline host, uncomment the read-only bind mount under `x-backend-volumes` in `docker-compose.prod.yml`:

```yaml
- ./instantclient:/opt/oracle/instantclient:ro
```

and set `ORACLE_CLIENT_LIB_DIR=/opt/oracle/instantclient` (and optionally `ORACLE_CLIENT_CONFIG_DIR`) in `.env`. The backend image already includes `libaio1`.

### 5. Adding extra Python packages

The runtime image strips `pip`, `setuptools`, and `wheel` for a smaller attack surface and offline reproducibility. If custom scripts in `./python-scripts` or plugins in `./plugins` require extra packages, install them on the **online** build host into a derived image or update `backend/requirements-runtime.txt` and regenerate the lockfile:

```bash
bash backend/scripts/lock-runtime-deps.sh
```

Then rebuild, re-export, and transfer the new `taskops-backend:<new-tag>` image.

### 6. External Nginx and internal TLS certificates

`docker-compose.prod.yml` intentionally binds only `127.0.0.1:8765` and `127.0.0.1:43123` and ships no Nginx container. Deploy Nginx separately using `docs/nginx.example.conf`, install your internal CA-issued TLS certificate and private key on the Nginx host, restrict `GET /metrics` to your monitoring subnet, and set `PUBLIC_BASE_URL` in `.env` to the HTTPS URL users open.

### 7. Upgrade and rollback

1. Take a PostgreSQL backup (`pg_dump -Fc`) and record the previous `TASKOPS_BACKEND_IMAGE` and `TASKOPS_FRONTEND_IMAGE` tags.
2. Transfer and verify the new `.tar.gz` and `.sha256` files, then run `docker load -i ...`.
3. Update `TASKOPS_BACKEND_IMAGE` and `TASKOPS_FRONTEND_IMAGE` in `.env`.
4. Run `docker compose -f docker-compose.prod.yml up -d --no-build --pull=never` and verify all four services report `healthy`.
5. To roll back (when no incompatible schema change occurred), restore the previous image tags in `.env` and re-run `docker compose -f docker-compose.prod.yml up -d --no-build --pull=never`. If a database migration must be reverted, restore from the pre-upgrade backup before starting the older images.

---

## Non-goals

This guide intentionally does not cover:

- Automatic failover orchestration, leader election, or a self-healing cluster manager.
- Active-active or multi-primary writes.
- A SQLite metadata database. PostgreSQL 16 is the only supported database.
- Celery, Redis, a Kubernetes executor, or another queue implementation.
- Packaging nginx into the application compose file.
- Operator-level idempotency keys. Their absence is the documented accepted risk for async failover and for re-running a run whose success record was lost.
