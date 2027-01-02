# TaskOps

**English** | [繁體中文](README.zh-Hant.md)

Skeleton for a JDBC task orchestration platform. It has a FastAPI process, a separate worker process, and a Next.js shell.

The worker handles `bash`, `python`, `python_branch`, `python_sensor`, `sql_execute`, `sql_check`, `sql_branch`, `sql_export`, `file_import`, `file_compress`, `http`, `http_sensor`, `sftp`, `sftp_sensor`, `sql_sensor`, `external_task_sensor`, `send_email`, `ssh`, and `timedelta`; `short_circuit` runs inline in xcom/template mode (its sql mode is executable), `trigger_task` runs on the inline node-mode control lane, and `start`, `branch`, and `empty` are inline control nodes. Reschedule waits and sensors release their worker slot between pokes. Login accepts the local emergency admin, local user accounts, and LDAP users who are on the LDAP allowlist, pre-provisioned in a Team or ACL, or already an active LDAP identity; authorization uses `user_identities.is_global_admin` and Teams plus Folder/Task ACLs.

PostgreSQL 16 is the database. There is no Celery.

## Layout

- `backend/` — FastAPI, SQLAlchemy models, worker loop
- `frontend/` — Next.js, Ant Design, React Flow placeholder
- `docker-compose.yml` — Docker Desktop one-command stack. No nginx container
- `docker-compose.prod.yml` — prebuilt-image stack for production and air-gapped offline hosts (see [Air-gapped / Offline Ubuntu deployment](docs/deployment.md#air-gapped--offline-ubuntu-deployment))
- `docker-compose.live-sql.yml`. Test-only MySQL 8.4 and PostgreSQL 16. `docker compose up` does not start it.
- `examples/demo-db/` — optional `--profile demo-db` sandbox PostgreSQL seed SQL and importable SQL operators demo task JSON
- `docs/nginx.example.conf` — optional reverse-proxy example, not used by the apps
- `docs/attempt-log-standard.md` — attempt-log line format and operator messages (source of truth)
- `docs/custom-operators.md` — custom operator plugins: manifest, SDK, mount, and admin reload

## Docker Desktop

Install [Docker Desktop](https://www.docker.com/products/docker-desktop/). Copy the example environment file, set a password for the local admin, then start the stack from the repo root. It is not necessary to read the application code first.

```bash
cp .env.example .env
# Edit .env and set LOCAL_ADMIN_PASSWORD (and SECRET_KEY) to your own values.
docker compose up --build
```

Open [http://127.0.0.1:43123](http://127.0.0.1:43123) in a browser and sign in at `/login` with `LOCAL_ADMIN_USERNAME` (default `admin`) and the password you set. Compose refuses to start while `LOCAL_ADMIN_PASSWORD` is empty: a new database with no local admin and no LDAP has no way to sign in. The API is at [http://127.0.0.1:8765/health](http://127.0.0.1:8765/health); its expected body is `{"status":"ok"}`.

`api` and `worker` share one `DATABASE_URL` (PostgreSQL 16) and one log directory. The database lives on the `postgres-data` named volume, `credential.key` lives on the `app-data` named volume, and attempt logs live on `attempt-logs`. When `CREDENTIAL_KEY` is empty, the api generates the key on its first boot into the data volume, and the worker shares it. The compose stack has no nginx container. `docs/nginx.example.conf` remains only an optional example; compose does not start it.

### Task operator isolation

`bash`, `python`, `python_branch`, `timedelta`, and `ssh` nodes run in a dedicated unprivileged `taskrunner` account (uid 10001), not as the api or worker process. `OPERATOR_RUN_AS_USER` selects that account and the compose stack defaults to `taskrunner`. The operator gets the account's uid, its primary gid, and no supplementary groups, so it cannot read the root-owned `/app/data/credential.key` (created atomically with mode `0600`) or the api/worker `/proc/<pid>/environ`, which holds `DATABASE_URL`, `SECRET_KEY`, and `CREDENTIAL_KEY`. Each run's work directory is handed to the operator account before the child starts; the mounted `PYTHON_SCRIPTS_DIR` stays read-only. Leave `OPERATOR_RUN_AS_USER` empty for local development outside Docker.

## Production PostgreSQL

For production and air-gapped Ubuntu deployments using prebuilt images (restart policy, log rotation, pinned runtime dependencies, and offline packaging), use `docker-compose.prod.yml` and follow [Air-gapped / Offline Ubuntu deployment](docs/deployment.md#air-gapped--offline-ubuntu-deployment).

The app database is PostgreSQL 16, set by `DATABASE_URL`, for example `postgresql+psycopg://orchestrator:change-me@db:5432/orchestrator`. On startup `init_db` creates the schema and applies idempotent column and index migrations in place, so an existing database is upgraded without a reset. Alembic owns the schema; the revision chain runs from `0001_baseline` through `0012_simplify_acls` (`0010_service_account_role_id` binds API clients to RBAC roles, `0011_mark_success_metadata` records manual Mark Success actors and times, and `0012_simplify_acls` makes Folder and Task ACLs allow-only with one role per subject). Every API and Next.js response carries the baseline HTTP security headers `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: strict-origin-when-cross-origin`, including unhandled 500 responses; integer path parameters and id fields are bounded to PostgreSQL INT4 (`1..2147483647`), and `0`, negative, or out-of-range values are rejected with 422; the scheduled session-retention sweep also deletes expired service tokens and stale login-failure counters. A transaction-scoped advisory lock serialises the critical sections (claim, trigger, heartbeat, clear, design lock, retention, schedule). The pool uses `DB_POOL_SIZE` (default 5), `DB_MAX_OVERFLOW` (10), `DB_POOL_TIMEOUT` (30 seconds), and `DB_POOL_RECYCLE_SECONDS` (1800).

Stop and keep the database and logs:

```bash
docker compose down
```

Remove the PostgreSQL, app-data, and log volumes as well:

```bash
docker compose down -v
```

To change a port or a key, edit the `.env` file you created above. The published host ports are optional: `API_HOST_PORT` (default `8765`) and `FRONTEND_HOST_PORT` (default `43123`) override the `127.0.0.1` ports when the defaults collide with a reserved range, such as the Windows Hyper-V/WinNAT dynamic range under WSL2. Containers keep listening on `8765` and `43123`, and `.env` files without these variables keep the old defaults. Under `docker compose`, the browser always calls the frontend's same-origin `/api/*` BFF (`frontend/lib/api.ts`), and the frontend container forwards those requests to the API at `API_BASE_URL=http://api:8765`, so changing `API_HOST_PORT` only moves the host port published for non-browser API clients and does not require rebuilding the frontend image for browser use. `NEXT_PUBLIC_API_BASE_URL` is baked into the frontend image at build time and is only a server-side BFF fallback when `API_BASE_URL` is unset; the browser never calls the API directly, and under Compose `API_BASE_URL` takes precedence, so changing it only affects a standalone BFF without `API_BASE_URL` and requires rebuilding the frontend image with `docker compose up --build`. `CORS_ORIGINS` only applies to separate browser clients that call the published API port directly; the UI's same-origin `/api/*` BFF does not need CORS.

## Live MySQL and PostgreSQL

The app database is PostgreSQL 16. MySQL and PostgreSQL in this section are optional servers for a real connectivity test and `sql_execute`. Oracle is out of scope for this smoke. CI starts MySQL 8.4 and PostgreSQL 16 from `docker-compose.live-sql.yml`; the `backend-postgres` job runs the whole suite against PostgreSQL with `TEST_POSTGRES_URL` and `LIVE_SQL=1`. `docker compose up --build` does not start those servers.

From the repo root:

```bash
docker compose -f docker-compose.live-sql.yml up -d --wait
```

Stop them without removing data:

```bash
docker compose -f docker-compose.live-sql.yml stop
```

Defaults are in `docker-compose.live-sql.yml`. These passwords are only for that test compose.

| | MySQL | PostgreSQL |
| --- | --- | --- |
| Host from pytest or a host-side API and worker | `127.0.0.1` | `127.0.0.1` |
| Host from the api and worker containers | `mysql` | `postgres` |
| Port | 3306 | 5432 |
| Database | `orchestrator` | `orchestrator` |
| User | `orchestrator` | `orchestrator` |
| Password | `live-sql-secret` | `live-sql-secret` |

On the Connections page, choose MySQL or PostgreSQL, then save the URL, username, and password. The connectivity test runs in the API process. `sql_execute` runs in the worker. Use a host both of those processes can open.

Host-side API and worker:

```text
jdbc:mysql://127.0.0.1:3306/orchestrator
jdbc:postgresql://127.0.0.1:5432/orchestrator
```

API and worker inside Compose:

```text
jdbc:mysql://mysql:3306/orchestrator
jdbc:postgresql://postgres:5432/orchestrator
```

Create the data source, run Test, then publish a task with one `sql_execute` node, `data_source` set to that name and `sql` set to `SELECT 1`, and trigger it. The attempt succeeds.

`LIVE_SQL_MYSQL_HOST`, `LIVE_SQL_MYSQL_PORT`, `LIVE_SQL_MYSQL_DATABASE`, `LIVE_SQL_MYSQL_USER`, and `LIVE_SQL_MYSQL_PASSWORD` override the MySQL target for pytest. `LIVE_SQL_POSTGRES_HOST`, `LIVE_SQL_POSTGRES_PORT`, `LIVE_SQL_POSTGRES_DATABASE`, `LIVE_SQL_POSTGRES_USER`, and `LIVE_SQL_POSTGRES_PASSWORD` do the same for PostgreSQL. Compose reads the port, database, user, and password variables. It does not read the host variables: containers always use the service names above.

Install the test dependencies with `pip install -r requirements.txt` (or the `requirements-dev.txt` alias); it includes the runtime requirements from `requirements-runtime.txt` plus pytest and its plugins, while the Docker image installs only `requirements-runtime.txt`.

From `backend/` with the virtualenv active:

```bash
pytest
pytest -m live_sql
LIVE_SQL=1 pytest -m live_sql
LIVE_SQL=0 pytest
```

`pytest` requires `TEST_POSTGRES_URL` and runs the whole suite against PostgreSQL 16, together with the mocked MySQL, PostgreSQL, and Oracle driver tests. Tests marked `live_sql` open real PyMySQL and psycopg connections. With `LIVE_SQL` unset, they skip when nothing accepts TCP on the configured ports. `LIVE_SQL=1` fails those tests instead of skipping when a server is down. CI sets `LIVE_SQL=1` after starting the test compose, so a database that does not come up fails the job. `LIVE_SQL=0` skips them even when a server is listening. A listening port is exercised for real: those tests do not mock `connect`.

## Optional Demo DB Sandbox

Default `docker compose up` does not start any sandbox database. To try all six Database operators (`sql_execute`, `sql_check`, `sql_branch`, `sql_export`, `file_import`, `sql_sensor`) without touching TaskOps's metadata database, start the opt-in `demo-db` profile:

```bash
docker compose --profile demo-db up -d
```

1. In **Connections → Data Sources**, create a PostgreSQL connection named **`demo-postgres`**:
   - Compose JDBC URL: `jdbc:postgresql://demo-db:5432/taskops_demo` (host-side: `jdbc:postgresql://127.0.0.1:5433/taskops_demo`)
   - Username / Password: `demo_user` / `demo_pass`
   - SQL connections connect directly without any private-network override (`HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS` applies only to HTTP operators).
2. In **Tasks → Import JSON**, import `examples/demo-db/sql-operators-demo.taskops.json`, publish, and trigger a run.
3. See [`examples/demo-db/README.md`](examples/demo-db/README.md) for table details, overrides, and cleanup.

## API

From `backend/`:

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
uvicorn app.main:app --host 0.0.0.0 --port 8765
```

Health check:

```bash
curl -s http://127.0.0.1:8765/health
```

Expected body: `{"status":"ok"}`.

`DATABASE_URL` must be a PostgreSQL URL. Copying `.env.example` is optional; the defaults match that file.

## Operational metrics

`GET /metrics` exposes Prometheus text exposition format 0.0.4 (`text/plain; version=0.0.4; charset=utf-8`) for operational monitoring. It is never unauthenticated:

- When `METRICS_AUTH_TOKEN` is non-empty, setting it adds a static credential: `Authorization: Bearer <token>` with that exact value is accepted (constant-time comparison). It does not disable the fallback below.
- Any other bearer token, including every token when `METRICS_AUTH_TOKEN` is unset, is checked as a normal session or service-account token. A Global Admin session or an authorized service account gets `200`; a missing or invalid token gets `401`, and an authenticated non-admin user gets `403`.

Metrics: `taskops_db_up`, `taskops_workers_online` (fresh `worker_heartbeats` within `WORKER_STALE_TIMEOUT_SECONDS`), `taskops_runs_active{status="queued|running"}`, `taskops_runs_total{status="success|failed|cancelled"}`, and `taskops_attempts_rescheduled`. Run metrics count formal runs only and exclude debug, try, and dry runs; `taskops_attempts_rescheduled` also excludes read-only historical attempts. `/metrics` is not in the public `/api-docs` default whitelist.

Example Prometheus scrape configuration (prefer `credentials_file` in production so the token is not stored in `prometheus.yml`):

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

`docs/nginx.example.conf` routes `/metrics` to the API only for allowlisted internal scrape IPs and denies every other client; the bearer token is still required:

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

Replace `10.0.0.0/8` with the real Prometheus scrape subnet(s). See [docs/deployment.md](docs/deployment.md) for the full monitoring setup. The compose stack does not bundle Prometheus or Grafana.

## Worker

In another shell, from `backend/` with the same virtualenv active:

```bash
python -m app.worker
```

The default poll interval is 2 seconds (`WORKER_POLL_INTERVAL_SECONDS`), the concrete value inside the architecture lock of 1–2 seconds. A loop error still waits `WORKER_RETRY_SECONDS` (default 5). Heartbeat refresh stays at 5 seconds, shorter than the 60 second stale timeout.

With node mode enabled, the poll submits executable nodes into a persistent `WORKER_NODE_SLOTS` pool and returns without waiting for them, so schedules, stale recovery, and new runs keep moving while a long node runs. `SIGTERM`/`SIGINT` stops new claims, gives in-flight node slots `WORKER_SHUTDOWN_GRACE_SECONDS` (default 10) to finish, then exits; a node that outlives the grace window keeps its lease until the stale sweep or the next worker recovers it.

Each poll claims at most one `queued` run and moves that run and its current attempts to `running`. It then handles `bash`, `python`, `python_branch`, `python_sensor`, `sql_execute`, `sql_check`, `sql_branch`, `sql_export`, `file_import`, `file_compress`, `http`, `http_sensor`, `sftp`, `sftp_sensor`, `sql_sensor`, `external_task_sensor`, `send_email`, `ssh`, and `timedelta` attempts in topological order; `short_circuit` in xcom/template mode, `trigger_task` on the node-mode control lane, and `start`, `branch`, and `empty` are evaluated inline (sql-mode `short_circuit` is executable). It finishes the run as `success` or `failed`. A branch node runs only the outgoing edge labeled `true` or `false` that matches its comparison. On failure it logs and retries. Stop it with Ctrl+C.

That claim is the worker job-claim lock. It is not the API `concurrency` lock: the worker does not return 409 and does not write `trigger_rejected`. Claim stores `worker_id` and `heartbeat_at`. While the run executes, the worker refreshes `heartbeat_at`. On API startup and each poll, a `running` run whose heartbeat is missing or older than `WORKER_STALE_TIMEOUT_SECONDS` is marked `failed` with `cause=stale_heartbeat`. There is no automatic requeue: a node that already succeeded is not run again. `WORKER_STALE_REQUEUE` is ignored; old `.env` files that still set it keep loading. Use Clear to choose the nodes to retry. The queue stays in PostgreSQL. There is no Celery or Redis.

An empty graph cannot be published, and a run whose graph has no nodes fails instead of staying `running`. A node with `"operator": "start"` succeeds immediately and runs first when it has no upstream. Any successful node that prints a valid `XCOM {...}` JSON object line automatically stores its keys in `attempt_xcom`. A direct downstream node reads one key with `{{ xcom.<node_id>.<key> }}` inside `command`, `code`, or `sql`. See [XCom](#xcom).

Cancel while a node is running is best-effort via `CancelWatch`: it SIGTERMs the bash, python, ssh, or timedelta process group, and interrupts a running `sql_execute`. MySQL, PostgreSQL, and Oracle use a driver statement timeout and `cancel()` when the connection provides it.

Claim once, execute, and exit:

```bash
python -m app.worker --once
```

## Node-level concurrency and retries

Node-level concurrency is on by default (`NODE_LEVEL_CONCURRENCY=1`): new formal and scheduled runs use node mode, where independent nodes of one DAG run in separate process groups, bounded by `NODE_MAX_PARALLEL_PER_RUN` (default 4), `WORKER_NODE_SLOTS` (default 4), and the global `NODE_MAX_PARALLEL_GLOBAL` (default 16). Set `NODE_LEVEL_CONCURRENCY=0` to switch new runs back to the sequential executor; debug, try-run, and dry-run always use the sequential path. The slot pool lives across polls; a busy slot no longer blocks the schedule tick, recovery, or another run's claim. Control nodes (`start`, `branch`, `empty`), `trigger_task`, and `short_circuit` in xcom/template mode are evaluated inline and never take a slot; `short_circuit` in sql mode is an executable node. Cancel and timeout kill the whole process group; fail-fast fails the run and cancels its running siblings.

`GET /runs/{id}` adds `node_mode`, `node_max_parallel`, `running_nodes`, `ready_nodes`, and `control_nodes`. Each attempt adds `node_class`, `retry_index`, `ready`, `selected_edge`, `failure_cause`, and `lease_expires_at`; `lease_owner` stays internal. The run-detail header shows `Running N / M` for executable nodes, a control node shows a `Control` badge, a queued node that is ready shows `Ready`, and a cancel in progress shows `Stopping N running nodes`. Failure causes render as `Timed out` or `Cancelled` without adding a new status.

A node may set `config.max_retries` (capped at 5); `NODE_DEFAULT_MAX_RETRIES` is the fallback, default 0. Only a transient executable failure is retried. Timeout, cancel, stale lease, template or graph validation errors, and a refused operator are not retried. A retry creates a new attempt row with the same `attempt_number`, `retry_index + 1`, its own log file, and stays compatible with XCom and readiness. `config.retry_delay_seconds` (0–86400, default `NODE_DEFAULT_RETRY_DELAY_SECONDS=0`) keeps retries immediate at 0; with a positive delay in node mode, the next attempt is created as `rescheduled` with `reschedule_at` and `sensor_state` kind `retry_backoff`, holding no worker slot until `wake_due_reschedules()` puts it back in `queued`. `config.retry_exponential_backoff` (default false) doubles the wait after each failed attempt, capped by `NODE_RETRY_MAX_DELAY_SECONDS` (default 3600, range 1–86400). Cancel immediately cancels a retry-waiting attempt. The sequential executor sleeps cancel-aware for the same delay, but `NODE_LEVEL_CONCURRENCY=0` sequential mode does not render the node-mode retry-backoff reschedule banner; debug/try-run previews skip it. When retries are exhausted the run fails fast.

Rollout and rollback are covered in `docs/deployment.md` under "Node-level concurrency rollout". `NODE_LEVEL_CONCURRENCY=0` is the emergency switch back to the sequential executor; the caps can be raised gradually.

## Retention

Three kinds of data can be cleaned, and only for finished runs (`success`, `failed`, `cancelled`): `attempt_xcom` rows, attempt log files under `logs/{dag_id}/{run_id}/{attempt_id}.log`, and, when opted in, whole run history. Queued and running runs are never touched. Each cutoff is its own setting in days, and `0` keeps that side forever:

- `ATTEMPT_XCOM_RETENTION_DAYS` for stored XCom rows (default 30)
- `ATTEMPT_LOG_RETENTION_DAYS` for attempt log files (default 30)
- `RUN_HISTORY_RETENTION_DAYS` for finished runs with their attempts, XCom rows, dependency rows, input files, schedule fires, log directories, and run artifact directories (default `0`, keeps run history forever)

The worker sweeps once at startup and at most once an hour after that. Run one sweep by hand and exit:

```bash
python -m app.worker --sweep-retention
```

Row deletes go in short batches so one sweep does not hold the write lock on a full table: about 500 XCom rows and 200 runs with their child rows. The sweep is idempotent: a second sweep with the same cutoff finds nothing. A sweep that removes only empty directories writes no audit row; one that removes rows, log files, or runs writes a single `retention_sweep` audit with every cutoff and count. Empty directories are pruned only below the log root and only when the run they belong to has finished: a queued or running run's empty directory, and one whose run id cannot be read or has no run row, stays, as do dag-level directories and the root itself. Run and attempt history are kept by default; audits are never cleaned by this sweep and stay governed by their own purge policy.

When `RUN_HISTORY_RETENTION_DAYS=N` (`N > 0`), the sweep selects finished runs whose `finished_at` is older than `N` days, in batches of 200. For each selected run it deletes the dependent `connection_slots`, `attempt_xcom`, `run_node_deps`, `run_input_files`, and `schedule_fires` rows, then the run's `attempts`, then the `runs` row, and finally removes the run's directory under `LOG_DIR` with any attempt log files left in it, plus the run's artifact directory under `OPERATOR_WORKDIR_ROOT/files/{dag_id}/{run_id}`. Runs that are queued or running, recent, or missing `finished_at` are never selected. Unpublished debug/try-run snapshot versions left with no run reference and no active task pointer are deleted in the same transaction. The sweep result and the `retention_sweep` audit detail both include `deleted_runs`, `deleted_dag_versions`, `run_dirs_removed`, and `run_history_cutoff`. Run artifact folders of retained runs stay available from the run page's Artifacts tab (`GET /runs/{id}/artifacts`, requires `task.download_artifacts`); the worker's run-directory sweep only removes orphaned folders whose run row no longer exists and invalid symlinks.

After XCom rows expire, a Clear that re-runs only downstream nodes fails on `xcom missing: <node>.<key>`, as it did for a run that never stored values. After a log file expires, the run page still lists the attempt, but its log opens empty.

## Frontend

From `frontend/`:

```bash
npm install
cp .env.example .env.local
npm run dev
```

The dev server listens on [http://127.0.0.1:43123](http://127.0.0.1:43123). `/` renders the Dashboard; `/api-docs` is public, while other console routes require a session.

`frontend/next.config.ts` allows the `127.0.0.1` dev origin. Without that, Next.js blocks hot reload for that host and the page stays on the server-rendered shell. Add any other hostname in use to `allowedDevOrigins`.

| Path | Page |
| --- | --- |
| `/login` | Local admin, local user, or LDAP login |
| `/` | Dashboard with range filters, KPIs, charts, and task summaries |
| `/tasks` | Task workspace with the collapsible Tasks explorer and task detail |
| `/tasks/[id]` | Task workspace for one task |
| `/tasks/[id]/design` | Standalone React Flow designer |
| `/runs` | Runs and Node Runs lists with bounded time filters |
| `/runs/[id]` | Run detail with attempts, DAG snapshot, logs, XCom, and artifacts |
| `/connections` | Data sources, hosts, HTTP connections, and SMTP connections |
| `/variables` | Centralized task, team, and global variables |
| `/operator-guide` | In-app Operator Guide for all 23 built-in operators plus `start` |
| `/api-docs` | Public Integration API reference and Global Admin full schema |
| `/audit` | Audit Log view; Global Admins are redirected to Admin → Audit Log |
| `/admin` | Admin tabs: Users, Teams, Roles, Folders, Appearance, API Clients, API Docs, Plugins, Audit Log, System Health |

## Run slice

State changes go through `transition_run`. A run and its attempts share the run status except the attempt-only `rescheduled` and `skipped` states.

```text
queued → running → success | failed | cancelled
queued → cancelled
```

Success and failure are only reachable from `running`. Cancel is allowed only from `queued` or `running`, and that request sets the run to `cancelled`. The run status set is `queued`, `running`, `success`, `failed`, and `cancelled`; attempts add `rescheduled` and node-level `skipped`. A run whose nodes are all `success` or `skipped` settles `success`, and a real Cancel still marks nodes `cancelled`. `cancelling`, `cancel_requested`, `try_cancel`, and `cancel_failed` are not statuses. Cancel from `queued` releases a concurrency slot the worker has not claimed. Cancel from `running` is the same direct transition. `CancelWatch` notices the run is no longer `running` and stops in-flight work on a best-effort basis: SIGTERM to the operator process group for bash, python, ssh, and timedelta, and `cancel()` on the SQL connection for `sql_execute` when the driver provides it. The run-detail Cancel button is shown only while the status is `queued` or `running`. Its loading spinner tracks that HTTP request.

### Mark Success and skipped attempts

`POST /runs/{id}/mark-success` (`Mark Run Success`) is run-only: it marks only the top-level run row as `success` and records `marked_success_by` / `marked_success_at`. Every node attempt keeps its real status, timing, and mark metadata; no operator runs and no downstream node is queued. `POST /runs/{id}/nodes/{node_id}/mark-success` (`Mark Node Success`) marks one node attempt and re-evaluates the run only when every node is now `success` or `skipped`; it never dispatches downstream nodes either. Both endpoints require `task.mark_success`, accept only finished formal runs (`queued` or `running` returns 409; debug, try-run, and dry-run are refused), and write one `mark_success` audit row. Manually marked success is shown across the console with an amber `Manual` badge (run detail, run lists, task history, Node Runs, DAG canvas, and dashboard). Dashboard responses expose `marked_succeeded`, the Total runs KPI hint reads `X succeeded · Y marked` when any succeeded run was manually marked, and task summaries add `· N marked`.

Node-level `skipped` is an attempt-only status (runs never take it): branch exclusions, trigger-rule skips, `soft_fail` sensor timeouts, and `TaskSkipException` settle as `skipped`, and a skipped node is not a failure or an alert. Python, Python Branch, and Python Sensor scripts can `from taskops import TaskSkipException` and raise it to skip the node with 0 retries; the attempt log records `skipped: <reason>`, and a `None` or blank reason logs the default `skipped: skipped by operator` (never `skipped: None`).

`concurrency` on a task is the maximum number of simultaneous formal runs. New tasks default to `1`. `POST /dags/{id}/trigger` takes a transaction-scoped PostgreSQL advisory lock. When queued or running formal runs already reach that limit, the handler commits an append-only audit row `trigger_rejected` (`reason` is `concurrency`) and responds `409`:

```json
{
  "detail": {
    "message": "concurrency conflict",
    "holder": {"run_id": 1, "status": "queued", "triggered_by": "admin"}
  }
}
```

Debug, try-run, and dry-run do not count toward `concurrency`. `PATCH /dags/{id}` with `{"concurrency": N}` changes the limit (`N >= 1`). Databases that still have `single_run` migrate both `true` and `false` to `concurrency = 1`.

Access follows the unified model: LDAP users must be permitted by the LDAP allowlist (denied otherwise), global admins are identified by `user_identities.is_global_admin`, and all non-admin resource access is granted through Teams plus Folder and Task ACLs (default deny when no ACL grants access). `LOCAL_ADMIN_USERNAME` is the single local emergency admin. Task permissions are managed through 15 atomic capabilities and 4 built-in system roles (`Viewer`, `Runner`, `Operator`, `Editor`); API clients bind to any role row (`Runner` by default) and only act on tasks explicitly granted to them. LDAP group role mappings are no longer used.

Business audit writes stay insert-only. ORM events and PostgreSQL triggers reject `UPDATE` and `DELETE`. An admin can `DELETE /audits/{id}` or `POST /audits/purge` with `{"before": "<iso timestamp>"}`. That path sets `audit_purge_guard.flag` for the statement, then clears it. Other roles receive 403. The Audit Log defaults to `Last 7 days`, offers `Last 24 hours`, `Last 7 days`, `Last 30 days`, and `Custom` (no `All`), and enforces a 90-day cap in both the UI and the API; `GET /audits/facets` is admin-only and uses the same bounded time window as `GET /audits`.

## List pages

`GET /runs`, `GET /audits`, `GET /dags/{id}/runs`, `GET /dags/{id}/debug-runs`, and `GET /dags/{id}/dry-runs` return one page. The query parameters are the same on each route:

| Param | Meaning |
| --- | --- |
| `limit` | Page size. Default `50`. Minimum `1`. Maximum `200`. Any other value is HTTP 422. |
| `offset` | Matching rows to skip before this page. Default `0`. Minimum `0`. |

The body is `items`, `total`, `limit`, `offset`, and `has_more`. `items` keeps the same fields as before. `total` counts every row that matches the caller's filters, including rows on other pages. `has_more` is true when `offset + len(items)` is less than `total`. An `offset` past the end returns `items: []` with that `total` and `has_more: false`.

Runs are newest first (`id` descending). Audits are newest first (`id` descending). A non-admin audit page contains only that user's rows, and `total` counts those rows. List payloads do not include `worker_id`, `heartbeat_at`, or `requeue_count`.

On these list routes `offset` is a row skip. `GET /runs/{id}/attempts/{attempt_id}/log` still uses `offset` as a byte index into one log file.

`GET /audits` and `GET /audits/facets` accept `from` and `to` time bounds. Omitting both defaults to the last 7 days instead of scanning the whole table; a `from`-only preset is accepted when its lookback is at most 90 days, explicit windows allow an exact 90-day span, and `to`-only, reversed, or over-90-day windows return 422. The Audit Log UI keeps the selected preset or custom range in the URL and blocks custom ranges over 90 days.

Validation contract: positive integer resource ids in path parameters and integer id query parameters (`folder_id`, `version_id`, `dag_version_id`) use the PostgreSQL INT4 range `1 .. 2,147,483,647` (the `offset` query parameter allows `0 .. 2,147,483,647`); a path id of `0`, a negative value, or a value above `2,147,483,647` returns HTTP 422. The `started_from` / `started_to` range on `GET /runs`, `GET /node-runs`, and `POST /node-runs/batch-clear`, and the `from` / `to` range on `GET /audits` and `GET /audits/facets`, return HTTP 422 for a `to`-only or reversed window, a span over 90 days, or an extreme timezone offset that overflows the UTC conversion; omitted bounds keep their documented defaults.

Clear does not read `pass_output_to_downstream` and does not run operators. A successful node's XCom values are automatically written to the `attempt_xcom` table for that run. Clear keeps the rows of nodes it does not re-plan, so a downstream-only retry still reads `{{ xcom.<upstream>.<key> }}` from the upstream attempt that succeeded. Rows of a re-planned node are deleted before it runs again, so a new publish replaces the old values and a dropped key does not linger.

Clear is refused while status is `queued` or `running`. The dialog defaults to cascading downstream, and that choice can be turned off. The confirm text must be exactly `I understand there is no automatic rollback, and I confirm.`

`POST /runs/{id}/clear` keeps the same `run_id`. It marks every current attempt read-only, appends new `queued` attempts, and reopens the run to `queued` so the worker claim lock can take it. `transition_run` still cannot move a terminal status back to `queued`. Old attempts keep the status they had; ORM events and a PostgreSQL trigger reject later updates. The audit action is `clear`. A refused clear commits `clear_rejected` and leaves the run unchanged.

The cascade walks `nodes[].id` and edge `source` / `target` on that run's dag version. With the switch on (the default), the start node and every topological descendant are re-attempted. The switch off re-attempts only the start. Omit `node_id` and the start is every root. A cycle, a missing endpoint, or a graph with nodes but no root rejects the whole clear.

## Exercise

From `backend/` with the virtualenv active:

```bash
pytest
python scripts/exercise_concurrency.py
python scripts/exercise_clear.py
python scripts/exercise_operators.py
```

`exercise_concurrency.py` prints the happy path and the 409 conflict against an isolated PostgreSQL schema. The exercise scripts use the PostgreSQL server from `docker-compose.live-sql.yml` by default; set `EXERCISE_DATABASE_URL` to point them elsewhere. `exercise_clear.py` prints a cascaded clear, a confirm-text refusal, a queued refusal, and a cycle that rejects the whole clear. `exercise_operators.py` prints a bash then sql_execute success, a bash failure that cancels the downstream node, a python then ssh success, a timedelta wait that lets the downstream node run, and a cancel that interrupts a timedelta before the downstream node runs.

Against a live API on port 8765, log in first. Set `LOCAL_ADMIN_PASSWORD` before the first boot so the API hashes one local admin. A later change to that variable does not reset the hash. With an empty database the first dag and run are id 1:

```bash
curl -s -X POST http://127.0.0.1:8765/auth/login \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"change-me"}' | tee /tmp/login.json

TOKEN=$(python -c 'import json; print(json.load(open("/tmp/login.json"))["token"])')

curl -s -X POST http://127.0.0.1:8765/dags \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"name":"demo","concurrency":1}'

curl -s -X POST http://127.0.0.1:8765/dags/1/versions \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"definition":{"nodes":[{"id":"n","operator":"bash","config":{"command":"echo hello"}}],"edges":[]}}'

curl -s -X POST http://127.0.0.1:8765/dags/1/trigger \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{}'

curl -s -o /tmp/conflict.json -w '%{http_code}\n' \
  -X POST http://127.0.0.1:8765/dags/1/trigger \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{}'
```

The second trigger prints `409`. `/tmp/conflict.json` has the holder. `POST /dags/1/versions` with `{"nodes":[],"edges":[]}` returns `400` and `empty graph cannot be published`. A task with no published version returns `400` and `This task is unpublished. You can only edit, debug, and dry-run it.` from `POST /dags/{id}/trigger`. Then:

```bash
python -m app.worker --once
curl -s http://127.0.0.1:8765/audits \
  -H "authorization: Bearer $TOKEN"
```

The worker runs the bash node and moves run 1 to `success`. A later trigger is accepted. `GET /audits` includes `trigger_rejected` from the conflict. Ordinary audit writes remain append-only and have no update or delete route; only a Global Admin can delete a row by id or purge by cutoff through the controlled admin paths.

`POST /dags/{id}/debug` with a definition queues a debug run and does not publish that definition. Debug runs are omitted from `GET /runs` and `GET /dags/{id}/runs`. `GET /dags/{id}/debug-runs` lists them.

`POST /dags/{id}/versions` publishes a new version (`MAX(version) + 1` across all version rows for the task, including unpublished debug, dry-run, and try-run snapshots) and accepts `set_active` (default `true`). With `set_active: true`, or when the task has no active version yet, the new version becomes active; the first published version always becomes active even with `set_active: false`. With `set_active: false` and an existing active version, the active version stays unchanged. The response is `{id, dag_id, version, is_active}`. `GET /dags/{id}` includes `next_version`, the real number the next publish will take. `POST /dags/{id}/versions/{version_id}/activate` switches the active version to any published, non-archived, non-empty version (switching and rollback) without taking the Design lease, requires `task.publish` on the task, returns the version payload with `is_active: true`, and writes an audit row with action `version_activated` (`resource_type: "dag"`, detail `dag_id`, `dag_version_id`, `version`, `previous_active_version_id`). An archived version is rejected with HTTP 400 `version is archived`, an unpublished snapshot with HTTP 400 `This version is not published and cannot be run formally. You can debug or dry-run it.`, and an empty graph with HTTP 400 `empty graph cannot be activated`. Service accounts are refused with HTTP 403 `forbidden`. `POST /dags/{id}/trigger`, `POST /dags/{id}/debug`, `POST /dags/{id}/try-run`, and `POST /dags/{id}/dry-run` accept `dag_version_id`. Omit it (or send no `definition`) and the call uses the active published version; only when no usable active version exists (a legacy row with `active_version_id` unset, or a stale, archived, or empty pointer) does it fall back to the newest published non-archived non-empty version. An explicit `dag_version_id` that is archived is rejected with HTTP 400 `version is archived`; an unpublished snapshot is rejected for formal triggers with HTTP 400 `This version is not published and cannot be run formally. You can debug or dry-run it.` A debug, dry-run, or try-run that sends `definition` without `dag_version_id` stores an unpublished snapshot at the next version number and does not publish it. `GET /dags/{id}/versions` lists published versions newest first, including archived rows, with `is_active` marking the active one (service-account responses omit `definition`). Archived versions stay visible but cannot be selected for a run or activation. `POST /dags/{id}/versions/{version_id}/archive` marks a published, non-active version archived and leaves the row and its runs in place. Archiving the active version is rejected with HTTP 400 and detail `The active version cannot be archived.` A second archive of the same id stays archived; there is no unarchive, and an unpublished snapshot is rejected with HTTP 400 `This version is not published and cannot be run formally. You can debug or dry-run it.` Runs already stored for that version stay on `GET /runs`, `GET /dags/{id}/runs`, `GET /dags/{id}/debug-runs`, `GET /dags/{id}/dry-runs`, and `GET /runs/{id}`. A debug call that sends `dag_version_id` runs that version and does not insert another version. When both `definition` and `dag_version_id` are sent, the version id is the one that runs. Runners, operators, viewers, custom roles without `task.select_version`, and service accounts are locked to the active version: `GET /dags/{id}` reports `can_select_version: false`, and `POST /dags/{id}/trigger` with any other `dag_version_id` returns HTTP 403 `Only admins and editors can run a non-active version.` Global admins, legacy developers, and roles with effective `task.select_version` on the task (`can_select_version: true`) may trigger any published non-archived version. Service accounts must send `dag_version_id` explicitly on `POST /dags/{id}/trigger` (omitting it returns HTTP 400 `dag_version_id is required`), may send only the active version id, and receive HTTP 403 `forbidden` from `POST /dags/{id}/versions/{version_id}/activate`.

`POST /dags/{id}/try-run` queues a debug run of one operator node. The body is `{"node_id":"n"}` plus either `definition` (the canvas) or `dag_version_id`. The start node is refused (`start node cannot be try-run`). The run is unpublished, listed by `GET /dags/{id}/debug-runs`, and does not count toward `concurrency`. `try_node_id` on the run is that node.

Clear that finished run, cascading downstream by default:

```bash
curl -s -X POST http://127.0.0.1:8765/runs/1/clear \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"confirm_text":"I understand there is no automatic rollback, and I confirm.","cascade":true}'
```

The response keeps run id 1 and moves it back to `queued`. A version that has nodes re-attempts those nodes in topological order; `{"cascade":false}` re-attempts only the roots. A version whose edges cycle responds `400` with `downstream_traversal_failed`, writes `clear_rejected`, and does not change the run.

## Capability-Based RBAC (15 Atomic Permissions)

TaskOps enforces task-level access using 15 atomic permissions grouped into two tabs in **Admin → Roles**:

- **Tasks (7)**: `task.view` (View tasks & runs), `task.trigger` (Run task), `task.select_version` (Choose run version), `task.edit` (Edit design & settings), `task.publish` (Publish & manage versions), `task.delete` (Delete task), `task.manage_access` (Manage task access)
- **Runs (8)**: `task.view_dag` (View run DAG), `task.view_node_runs` (View node runs), `task.view_logs` (View technical logs), `task.view_xcom` (View XCom outputs), `task.download_artifacts` (Download artifacts), `task.cancel` (Cancel runs), `task.clear` (Clear & rerun nodes), `task.mark_success` (Mark runs / nodes success)

`task.view_dag` controls run graph visibility, while `task.view_node_runs` independently controls Node Runs access. Human callers without `task.view_dag` receive run payloads with the DAG definition stripped and node-level attempts removed, and get merged neutral run-output logs and artifact listings without node attribution. On the Runs page the **Node Runs** tab and tab strip are hidden entirely without `task.view_node_runs` (direct `?tab=node-runs` links fall back to Task Runs), `GET /node-runs` lists only tasks where the caller holds `task.view_node_runs` (an empty list when none are permitted), and naming an unauthorized `dag_id` returns `403`. Both permissions are off by default for `Viewer` and `Runner` and on by default for `Operator` and `Editor`.

Built-in system roles (4) and their default permissions:

- **Viewer**: `task.view`, `task.download_artifacts`
- **Runner**: `task.view`, `task.download_artifacts`, `task.trigger`
- **Operator**: `task.view`, `task.view_dag`, `task.view_node_runs`, `task.download_artifacts`, `task.view_xcom`, `task.view_logs`, `task.trigger`, `task.cancel`, `task.clear`, `task.mark_success`
- **Editor**: all Operator permissions plus `task.select_version`, `task.edit`, `task.publish`

API clients (Admin → API Clients) bind each client to an independent role row through `role_id`; `Runner` is the default when `role_id` is omitted. A client inherits that role's live permissions only on tasks explicitly granted to it, and changing the role takes effect on the next request. `GET /roles` includes `in_use` and `usage_counts` (`tasks`, `folders`, `service_accounts`). In Admin → Roles, the `In use` count opens a read-only `Role usage` dialog and each row's action menu offers `View usage`; `GET /roles/{id}/usage` returns the bound tasks, folders, and API clients, and deleting a role still in use returns `409` naming the bound API clients.

Global Admins can edit the permission checkboxes on the 4 built-in system roles via `PATCH /roles/{id}` (renaming returns `409` `system role name cannot be changed`; deletion remains `409` `system role is protected`). When a system role differs from its default set, `GET /roles` reports `is_customized: true` alongside `default_permissions`, and the UI displays a **Customized** badge and a **Reset** action calling `POST /roles/{id}/reset` (audited as `role_reset`). `ensure_system_roles` runs one-time idempotent upgrades gated by `system_settings` key `rbac_atomic_permissions_version` (current value `4`): v1→v2 backfills the legacy 8-permission roles and custom roles, v2→v3 adds `task.view_dag` to `Operator` and `Editor` and backfills custom roles that already hold `task.clear`, `task.mark_success`, `task.edit`, or `task.view_logs`, and v3→v4 adds `task.view_node_runs` to `Operator` and `Editor` and backfills custom roles that already hold `task.view_dag`, `task.clear`, `task.mark_success`, `task.edit`, or `task.view_logs`. After the marker reaches v4, restarts and `GET /roles` calls never overwrite admin customizations. Alembic `0010_service_account_role_id` migrates the legacy `Service Account` system role: accounts move to `Runner` when the role was pristine, a customized `Service Account` role becomes a normal custom role, and fresh databases seed only the four human system roles.

Admin uses one unified single-layer tab layout (Users, Teams, Roles, Folders, Appearance, API Clients, API Docs, Plugins, Audit Log, System Health), and `+ Add user` opens one modal with an LDAP / Local switch. The task workspace's Tasks explorer provides searchable, collapsible folder and task navigation with refresh and the New menu.

## Operators

A node looks like this:

```json
{
  "id": "load",
  "operator": "sql_execute",
  "pass_output_to_downstream": false,
  "config": {"data_source": "warehouse", "sql": "SELECT 1"}
}
```

`bash` config is `{"command": "echo hello"}`. Optional `env`, `timeout_seconds`, and `keep_working_directory` apply to bash. A timeout above `OPERATOR_TIMEOUT_MAX_SECONDS` runs with that maximum. bash and python run with only `PATH`, `HOME`, `LANG`, `LC_ALL`, `TMPDIR`, `TZ`, `USER`, and the node `env`, under `OPERATOR_RLIMIT_AS_BYTES`, `OPERATOR_RLIMIT_NOFILE`, and `OPERATOR_RLIMIT_FSIZE_BYTES`, plus a CPU limit from the node timeout. A process over one of those limits fails with `resource limit exceeded`. Operators also receive `RLIMIT_NPROC` (`OPERATOR_MAX_PROCS`, default 256, `0` disables) to bound a fork bomb inside one task; the default applies only when operators drop to their own `OPERATOR_RUN_AS_USER` account, and an explicit non-default value is always honored. Without `keep_working_directory`, the process runs in a temporary folder under `OPERATOR_WORKDIR_ROOT` that is deleted when the attempt ends. With it, the folder is `{root}/{task id}/{node id}` and is kept. A saved `cwd` is ignored. This is not a filesystem jail: an absolute path outside the root still works. `sql_execute` also accepts `timeout_seconds`. The data source is created with `POST /data-sources`. The password is encrypted with `CREDENTIAL_KEY` before it is stored. The API never returns it. Only the backend decrypts it, and only while opening the connection. Operators do not read the ciphertext or a plaintext password.

`sql_execute` opens MySQL, PostgreSQL, or Oracle. A real MySQL or PostgreSQL `SELECT 1` against the optional Compose servers is described in [Live MySQL and PostgreSQL](#live-mysql-and-postgresql). CI starts those servers from `docker-compose.live-sql.yml` and runs pytest with `LIVE_SQL=1`. Oracle is out of scope for that smoke. The data source `driver` selects the client: MySQL (PyMySQL), PostgreSQL (psycopg), and Oracle (python-oracledb, Thin mode by default; optional Thick mode for Oracle 11g via `ORACLE_CLIENT_LIB_DIR`). An empty driver is inferred from the JDBC subprotocol. The URL subprotocol must match the selected driver. `jdbc:postgres:` is accepted for PostgreSQL. Examples: `jdbc:mysql://host:3306/database`, `jdbc:postgresql://host:5432/database`, `jdbc:oracle:thin:@//host:1521/service`, and `jdbc:oracle:thin:@host:1521:ORCL`. An unsupported driver or subprotocol fails the attempt and the connectivity test with a clear English error. A mismatch is rejected with HTTP 422 when the driver is saved. `POST /data-sources` rejects a URL that is not `jdbc:<subprotocol>:<subname>`. `POST /data-sources/{id}/test` and `POST /hosts/{id}/test` check connectivity for developer and admin. The body is `{"ok": true}` or `{"ok": false, "error": "..."}` and does not include a password or private key. `DELETE /data-sources/{id}` and `DELETE /hosts/{id}` remove a connection when no non-archived task version still names it. A version names a data source through any `data_source` config field and a host through any `host` config field, on any operator, including a nested field. An unpublished debug snapshot is not archived, so it still blocks delete. Archived versions do not. If a version names the connection, the response is HTTP 409 and `detail.tasks` lists each referencing task `id` and `name`. The row stays.

`sql_execute` also accepts three optional advanced fields. `fetch_mode` is `none` (default), `scalar` (first column of the last result set), or `first_row` (that row as a JSON object); a selected value is published as XCom (`scalar` or `first_row`) and obeys the normal size and safety limits, while an empty result logs why nothing was published and still succeeds. `allow_multi_statement` is `false` by default; when true every scanned statement runs in order in one transaction and any error rolls the whole batch back. `autocommit` is `false` by default; when true the connection is switched to autocommit before the first statement for DDL such as `VACUUM` or `CREATE INDEX CONCURRENTLY`, then restored before the connection closes. `allow_multi_statement` and `autocommit` are mutually exclusive: autocommit commits each statement, so the one-transaction rollback guarantee cannot hold. Enabling both is refused. Dry-run keeps the single-statement guard unless `allow_multi_statement` is true.

`sql_check` config is `{"data_source": "warehouse", "sql": "SELECT count(*) > 0 AS ok FROM orders", "check_mode": "truthy"}`. The query must be one read-only result statement: write keywords and `SELECT INTO` are refused. `truthy` (default) requires a first row whose values are all truthy; `row_exists` requires at least one row. A failed check ends the node with no retry. The first row is always logged; on success and with output enabled the node publishes `passed`, `check_mode`, and `first_row` (JSON) as XCom.

`sql_branch` config is `{"data_source": "warehouse", "sql": "SELECT ready FROM flags", "mode": "boolean"}`. In `boolean` mode it needs a first row, parses the first column as an Airflow-style boolean (`1/true/t/yes/y/on` or `0/false/f/no/n/off`), and follows the outgoing edge labeled `true` or `false`; an empty result or unparseable value fails without retry. In `node_id` mode every first-column string must name a direct downstream node; duplicates keep their first position, no rows skips every child, and an unknown id fails without retry.

`empty` is a control node with no config. It succeeds inline, takes no connection seat, timeout, retry, or XCom output, and may appear more than once on the canvas. Use it as a branch join or a terminal anchor together with `trigger_rule`.

`python` config is inline by default: `{"mode": "inline", "code": "print(1)"}`. Set `{"mode": "file", "script": "etl/daily_sync.py", "args": ["--date", "{{ var.run_date }}"]}` to run a mounted script instead. The script path must stay relative to `PYTHON_SCRIPTS_DIR` (default `/scripts`); absolute paths, `..`, non-`.py` files, missing files, and symlinks that resolve outside the root are refused before the interpreter starts. The Docker stack mounts `PYTHON_SCRIPTS_HOST_DIR` (default `./python-scripts`) read-only there. Inline source runs in a separate isolated interpreter (`python -I`) from stdin; a script runs as its own process with the script directory importable. Both receive direct-parent XCom JSON as `TASKOPS_XCOM_JSON` and direct downstream ids as `TASKOPS_DOWNSTREAM_IDS`. Optional `env`, `timeout_seconds`, and `keep_working_directory` apply as for bash. Cancel kills the process group.

`python_branch` is an executable Python node that selects direct downstream nodes instead of following `true`/`false` labels. It accepts the same `mode`, `script`, `args`, `env`, `timeout_seconds`, and `keep_working_directory` fields. Its code prints one `BRANCH` marker: `BRANCH "load_users"` selects one child, `BRANCH ["load_a", "load_b"]` selects several in parallel, and `BRANCH []` skips every child. Each id must be a direct downstream node; an unknown or non-direct id, invalid JSON, or a missing marker fails the node. The decision is stored on the attempt as `selected_nodes`; unselected downstream nodes become `skipped`, while a normal `XCOM` line still publishes values to the selected children. Python, Python Branch, and Python Sensor scripts may also `from taskops import TaskSkipException` and raise it to skip the node without retry (0 retries), logging the reason as `skipped: <reason>`; a `None` or blank reason logs the default `skipped: skipped by operator` (never `skipped: None`).

`ssh` config is `{"host": "edge", "command": "echo hi"}`. `host` is a host name or id from `POST /hosts`. The password and private key are encrypted with `CREDENTIAL_KEY` before they are stored. The API never returns them. Only the backend decrypts them, and only while starting ssh. When both are stored, the private key is used. The ssh operator does not read the host row or the plaintext. Optional `timeout_seconds` applies. Cancel kills the ssh process group.

`POST` and `PATCH` for `/data-sources` and `/hosts` accept `extra`, a JSON object. Fixed fields stay as they are. `extra` does not replace them. Omit it, or send null on PATCH, and the connection behaves as before. Invalid JSON, a non-object, and a wired key of the wrong type are rejected with 422. Unknown keys are stored and returned. Do not put passwords or private keys in `extra`; the API returns the object. The Connections page edits the common keys and the raw JSON together.

Wired keys are read when a worker or connectivity test opens the connection. Other keys are only persisted.

| Key | MySQL | PostgreSQL | Oracle | SSH |
| --- | --- | --- | --- | --- |
| `connect_timeout` | PyMySQL `connect_timeout`. Default 30. | psycopg `connect_timeout`. Default 30. Values below 2 seconds are raised to 2 by the driver. | python-oracledb `tcp_connect_timeout`. Default 30. | `ssh -o ConnectTimeout`. If absent, `timeout` is used. If both are absent, a test waits 5 seconds and a task run leaves ConnectTimeout unset. |
| `timeout` | Same as `connect_timeout` when that key is absent. | Same as `connect_timeout` when that key is absent. | Same as `connect_timeout` when that key is absent. | Same as `connect_timeout` when that key is absent. |
| `ssl` | Boolean. `true` requires TLS and does not verify a certificate. `false` disables TLS. Absent leaves preferred mode. Certificate paths are stored only. | Boolean. `true` sets `sslmode=require`. `false` sets `sslmode=disable`. Absent leaves the driver default. | Boolean. `true` passes a default TLS context in Thin mode or sets `protocol="tcps"` in Thick mode (never `ssl_context`). `false` and absent use plain TCP. Wallet paths in `extra` are stored only (use `ORACLE_CLIENT_CONFIG_DIR` for Thick-mode wallets). | Boolean. Default and `true` keep `StrictHostKeyChecking=accept-new`. `false` sets `StrictHostKeyChecking=no`. SSH has no TLS. |
| `proxy_jump` | Stored only. | Stored only. | Stored only. | OpenSSH jump host (`host`, `user@host`, or `host:port`) passed as `ssh -J`. Absent means a direct connection. |
| `proxy` | Stored only. | Stored only. | Stored only. python-oracledb has `https_proxy`, and this free-form string is not passed through. | Used as the jump host only when it is a host string and `proxy_jump` is absent. Any other shape is stored and not applied. |

Each Data Source and each Host has **Max concurrency** (`max_concurrency`), an integer of at least 1. Leave it empty to use the platform default (`CONNECTION_MAX_CONCURRENCY_DEFAULT`, 10). A `sql_execute` node takes one seat on its Data Source. An `ssh` node with a non-blank command takes one seat on its Host. Seats count across every run kind that really opens a connection: formal, debug, and try-run. Dry-runs, connectivity tests, and queued runs take no seat.

When every seat is taken, the node waits with no timeout. Run detail and the Design canvas show **Waiting for connection** on the node, plus `Connection "warehouse" is busy (10/10), waiting for a free slot…`. `GET /runs/{id}` carries the same sentence in `attempts[].connection_wait.message`, and the attempt log records it. Other nodes in the run whose upstream is finished keep running. Waiting nodes are served oldest first. A debug request whose node starts waiting replies with the run still `running`, and the canvas keeps polling.

JDBC query parameters on the URL are stored as part of the URL and are not applied as driver options. A non-boolean `ssl` value is stored and not applied. MySQL sets `max_execution_time`, PostgreSQL sets `statement_timeout`, and Oracle sets `call_timeout` when `sql_execute` runs. PyMySQL has no connection `cancel()`, so cancelling an in-flight MySQL statement depends on that session limit.

`timedelta` config is `{"seconds": 1}`. `seconds` is a number greater than or equal to zero. The worker sleeps for that long in its own process group, then marks the attempt success. Optional `timeout_seconds` applies: a wait longer than the timeout is killed and the attempt fails. Cancel kills the process group and does not let the rest of the wait finish. A missing, negative, or non-numeric `seconds` fails the attempt.

`branch` config is `{"left_node": "up", "left_field": "row_count", "op": "==", "right": 0}`. `left_node` is a direct upstream node. `left_field` is one key that node published, such as `row_count`, `ok`, or `status`. `op` is one of `==`, `!=`, `>`, `>=`, `<`, `<=`. `right` is a JSON number, string, or boolean. The node has two outgoing edges labeled `true` and `false`. The comparison picks the edge that runs. A missing field, null, or a type mismatch fails the node and does not follow the false edge. JSON `true` and `false` are the only booleans. `1` and `"true"` are not true. Publish and debug refuse a branch that does not have those two labels.

The worker writes `logs/{dag_id}/{run_id}/{attempt_id}.log` for each executed attempt. Line format, levels, and operator messages are defined only in [docs/attempt-log-standard.md](docs/attempt-log-standard.md).

Before a line is written, `LogMasker` replaces registered secrets — connection passwords, private-key lines, sensitive inputs, and secret centralized Variables — with `***`. Secrets shorter than 4 characters (`_REDACT_MIN = 4`) are masked only when they are the whole trimmed line; an occurrence embedded in a longer line is not redacted.

`GET /runs/{id}/attempts/{attempt_id}/log?offset=0` continue-reads that file. `offset` is a byte index, not a line index. The JSON body is `content`, `next_offset`, and `eof`. `content` is the UTF-8 text of that slice. `next_offset` is the next byte index. `eof` is true when `next_offset` is at the current end of the file. A slice that is not at the end stops on a UTF-8 character boundary. The run detail log dialog polls `next_offset` and appends, so it does not re-read the prefix. While the attempt is still queued or running, the dialog keeps polling after `eof` in case the file grows. The dialog parses those same lines: a prefixed line shows the timestamp, a level chip, and the message; a line without the prefix shows the message only.

`GET /runs/{id}/attempts/{attempt_id}/log?download=true` returns the file as written (`text/plain`) and ignores `offset`. The download is the same text the dialog parses, not a second rendering.

Trigger still records one run-level attempt. The worker appends one attempt per node when the graph has nodes and the run does not already have node attempts (Clear does that itself).

### Oracle 11g (Thick Mode)

`python-oracledb` runs in **Thin mode** by default (Oracle Database 12.1+). Legacy **Oracle 11g** servers return `DPY-3010` in Thin mode and require **Thick mode** using Oracle Instant Client. TaskOps does not commit or bake proprietary Oracle binaries into Git or the Docker image; `backend/Dockerfile` includes only the Debian runtime dependency `libaio1`.

1. Download **Oracle Instant Client Basic Light** for Linux matching the container architecture (`x86_64` or `arm64`).
2. Mount the extracted directory read-only to `/opt/oracle/instantclient` on **both** `api` and `worker` in `docker-compose.yml`:
   ```yaml
   volumes:
     - ./instantclient:/opt/oracle/instantclient:ro
   ```
3. Set `ORACLE_CLIENT_LIB_DIR=/opt/oracle/instantclient` (and optionally `ORACLE_CLIENT_CONFIG_DIR` for `sqlnet.ora` / `tnsnames.ora` / wallets) in `.env`, then restart `api` and `worker`.

Admins can confirm whether `Thin` or `Thick` mode is active in **Admin → System Health** and on the Dashboard **System health** card.

## Login

`GET /health` stays public. Other API routes require `Authorization: Bearer <token>`. The UI never holds the token in JavaScript: the Next.js BFF at `/api/*` forwards requests, and login sets an HttpOnly `session` cookie (`SameSite=Lax`, `Path=/`, `Secure` on HTTPS). The cookie mirrors the backend's 12-hour absolute session TTL with `Max-Age` and `Expires`, so the browser drops it at the same time the backend rejects it. Anonymous visits go to `/login`, and the BFF returns 401 without the cookie. State-changing BFF requests require a same-origin `Origin` when the browser sends one; requests without an `Origin` header (CLI and other non-browser clients) are allowed and rely on `SameSite=Lax` to scope the cookie. Browsers send `Origin` on state-changing requests, so the two checks cover CSRF in a browser. The BFF target comes from `API_BASE_URL` (default `http://127.0.0.1:8765`; compose uses `http://api:8765`), and logout or a backend 401 clears the cookie. Authenticated BFF responses and login/logout send `Cache-Control: private, no-store` and `Vary: Cookie`.

Local admin: set `LOCAL_ADMIN_PASSWORD` (and `SECRET_KEY`) and start the API. The first boot hashes one row. Sign in at `/login` with `LOCAL_ADMIN_USERNAME`. A wrong password stays on that page. `POST /auth/logout` then `GET /dags` returns 401. There is no route to create a second local admin.

Local users: accounts created by an admin in **Admin → Users** can also sign in at `/login` with their username and password.

LDAP: set `LDAP_URL`. The API imports `ldap3` only then. Bind uses `LDAP_USER_DN_TEMPLATE` (`{username}` and `{base}`). Group mapping (`RoleMapping` / `POST /role-mappings`) has been removed; access is managed through Teams and ACLs, and Global Admin status is controlled by `user_identities.is_global_admin` in **Admin → Users**. An LDAP user can sign in if their username is on the login allowlist (**Admin → Users** or `POST /login-whitelist` with `{"username": "alice"}`), pre-provisioned in a Team or ACL, or already an active LDAP identity in `user_identities`. Allowlist matching is exact and case-sensitive, and the server does not trim. The local admin (`LOCAL_ADMIN_USERNAME`) is never checked against the allowlist. Removing a username from the allowlist does not block an already active LDAP identity; disable the account in **Admin → Users** to block sign-in. An open session expires `SESSION_ABSOLUTE_TTL_HOURS` after login (default 12) or after `SESSION_IDLE_TIMEOUT_MINUTES` without a request (default 60), whichever comes first; logout revokes it immediately. A rejected token returns 401 with `session expired`, `session idle timeout`, or `session revoked`, and the message never contains the token. `last_used_at` updates at most once a minute. Sessions stored before the lifetime columns existed are rejected, so an upgrade requires signing in again. Invalid sessions are deleted after `SESSION_PURGE_GRACE_DAYS` (default 7; 0 deletes at the next sweep); the API sweeps at startup and at most once every 24 hours per process. Tests use a directory double (`set_directory`) instead of a live server.

`triggered_by` on a trigger is the logged-in username. A client-supplied actor is ignored.

## Custom operators

`TASKOPS_PLUGINS_DIR` adds Python operators without rebuilding the image. The
Admin → Plugins page lists loaded files, isolated load errors, and offers a
reload that refreshes the Design palette immediately. The manifest, parameter
types, `taskops` SDK, branch plugins, and `_shared/` helpers are documented in
[docs/custom-operators.md](docs/custom-operators.md).

## XCom

Any successful node that prints a valid `XCOM {...}` line automatically stores its keys in `attempt_xcom` for downstream nodes and the Run Detail **XCom Output** tab. Legacy `pass_output_to_downstream` fields in older `.taskops.json` exports remain accepted on import for backward compatibility, with no database migration required.

Print one JSON object per line, prefixed with `XCOM `:

```bash
echo 'XCOM {"token":"secret-token-zz","n":3}'
```

Keys match `[A-Za-z_][A-Za-z0-9_]*`. Values are strings, booleans, or numbers. Template substitution stores them as strings. The branch operator reads the original JSON type of the same value. Objects and arrays are rejected. At most 32 keys, and each value is at most 4096 characters. Later lines override the same key. The attempt log line `xcom pushed token,n` lists key names only. Other stdout stays in that attempt log and is not parsed as XCom.

A direct child (an edge from that node) can read a key in `command`, `code`, or `sql`:

```text
echo {{ xcom.up.token }}
```

`up` is the upstream node id. The worker substitutes the value before the operator starts, so the rendered field is what bash, python, or sql_execute runs. The value is not copied into `env` or stdin. A missing key fails that attempt with `xcom missing: <node>.<key>`. A node that is not a direct parent fails with `xcom upstream is not a direct parent: <id>`. Invalid JSON fails with `xcom json is invalid: <reason> (col <n>)`.

Published values are stored per run, node, and key in `attempt_xcom`, so they survive the execution. A Clear that re-runs only downstream nodes reads the stored values of the upstream nodes it did not touch. A node that Clear re-runs has its old rows deleted before the new attempt starts; its next publish replaces them, and a key it no longer publishes is gone instead of being kept from the previous attempt. A run created before this table existed has no rows, so a missing key fails as before.

The run page reads these rows through `GET /runs/{id}/xcom` (requires `task.view_xcom`; Global Admins always allowed) and does not parse the log file. Each attempt reports only the rows it published, with the original JSON type of each value; an attempt with no rows — the placeholder attempt a trigger creates, a legacy run, or one cleaned by retention — reports `{"status": "ok", "values": {}}`. A stored value that is not finite JSON keeps the behavior the log parser had: that attempt reports `{"status": "invalid", "reason": "xcom value is not finite: <key>"}`. Retention of these rows is [Retention](#retention).

## Nginx

`docs/nginx.example.conf` shows a reverse proxy in front of port 43123 (the Next.js app and its BFF) and port 8765 (the API). Browser-facing `/api/*` goes to the frontend, including `/api/auth/login` and `/api/auth/logout`; only `/health`, allowlisted internal `/metrics` scrapes, and the BFF's server-side calls go to the API. Keep the API upstream on the internal network instead of exposing it as `/api/*`.

`POST /api/auth/login` has two rate limits. The example proxy applies `limit_req` to it (10 requests per minute, burst 5) as defence in depth. The API itself stores failures in the `login_failures` table so every worker shares them: `LOGIN_FAILURE_LIMIT` failed logins (default 5) in a `LOGIN_FAILURE_WINDOW_MINUTES` window (default 15 minutes) for one username or one client IP make the next attempt return 429 with `Retry-After`, and a successful login clears that username's counter. Both values must be integers of at least 1; the API refuses to start on anything else. Changing the window applies the new length to existing counter rows immediately, so no migration is needed. The proxy sets `X-Real-IP` from `$remote_addr` and the BFF forwards that value to the API, so each browser gets its own IP bucket. Without a proxy value the BFF falls back to the peer address, but do not expose `next start` directly: it cannot tell a forged `X-Real-IP` from a proxy-set one.
