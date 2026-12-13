# JDBC Task Orchestrator — Locked Architecture (2026-10-13)

**Status: locked.** The decisions below are fixed; changing one needs an explicit decision from the owner. This document states the locked rules, not implementation notes.

## Overview

An Airflow-like web task orchestrator: LDAP login, graph-configured DAGs, SQL / SSH / Bash / timedelta / Python operators, Run persistence, a concurrency lock, and audit. Users vibe-code; they do not read the app code. Business audit writes are immutable, and only an admin may purge them through a controlled path.

## Goals

- Run tasks defined as a graph in the browser, with per-node configuration.
- Execute SQL, SSH, shell, Python, timedelta, and branch nodes.
- Keep every run and attempt as durable history.
- Limit simultaneous formal runs per task.
- Record an immutable business audit trail.
- Let users stay in vibe-coding mode without reading the source.

## Stack

- Backend: FastAPI (Python) + SQLAlchemy
- Frontend: Next.js + React + Ant Design + React Flow
- Meta DB: PostgreSQL 16
- Worker: DB polling, multiple processes racing for claims (no Celery or Redis; a thin queue interface is reserved)
- Reverse proxy: external nginx (TLS) in front of the Next.js app; the Next.js BFF carries browser `/api/*` calls to the internal API
- Secrets: a Fernet-class key encrypts DataSource / Host credentials (backend metadb only)

The meta database is PostgreSQL 16, through the SQLAlchemy engine and `init_db`. Alembic owns the schema: `alembic/versions/0001_baseline_schema.py` is the baseline revision generated from `Base.metadata`, and `init_db` runs `alembic upgrade head` on a fresh or already-versioned database. A database that predates Alembic (business tables, no `alembic_version`) is adopted in place: `Base.metadata.create_all` adds missing tables, the idempotent inspector-based column and index helpers add missing columns, then Alembic is stamped at head and later revisions apply. No rows are deleted and a second start is a no-op. A transaction-scoped startup advisory lock (`pg_advisory_xact_lock`) serialises concurrent API and worker starts, and a separate lock serialises the critical sections — claim, trigger, heartbeat, clear, design lock, retention, and schedule — preserving single-writer semantics without changing any caller. The append-only and pin guards are PostgreSQL triggers. `auth_sessions` is indexed on `expires_at`, `last_used_at`, and `revoked_at`. The pool uses `DB_POOL_SIZE`, `DB_MAX_OVERFLOW`, `DB_POOL_TIMEOUT`, and `DB_POOL_RECYCLE_SECONDS` (defaults 5, 10, 30 seconds, 1800 seconds).

## Roles & RBAC

- `viewer`: read published tasks, and the Runs / logs / audits of a task where the task ACL grants `task.view`
- `operator`: trigger published tasks, and cancel or clear the Runs of a task where the task ACL grants `task.cancel` / `task.clear`
- `developer`: configure DAGs, DataSources, and Hosts, and publish; Run access still comes from the task ACL and never from Run ownership (formerly `editor`, now unified as `developer`)
- Run permissions are Task-scoped, not Run-scoped: `task.view`, `task.cancel`, and `task.clear` decide every human read, cancel, and clear through the normal ACL layers (global admin, task ACL, folder ACL, default deny). There is no separate per-Run owner check for human callers; a service account stays limited to the Runs it started.
- `admin`: role mapping, cancelling other people's Runs, system configuration; may also delete an audit row by id, or archive/purge audit rows by a cutoff time. No other role may delete or modify.
- Exactly one non-LDAP local emergency admin (password hash stored in the metadb)
- An unmapped user is denied by default (or viewer; confirm with the product at implementation time, defaulting to deny)
- **Login session lifetime**: a bearer session expires `SESSION_ABSOLUTE_TTL_HOURS` after login (default 12) and is also rejected after `SESSION_IDLE_TIMEOUT_MINUTES` without a request (default 60). Both limits are checked on every authenticated request. An expired, idle, or revoked token returns 401 with `session expired`, `session idle timeout`, or `session revoked`, never with the token. `last_used_at` is refreshed at most once a minute. A row written before these columns existed has no lifetime data and is rejected, so upgrading signs old sessions out instead of keeping them forever. Logout and admin-wide revoke are unchanged. A sweep deletes sessions that have been invalid (expired, idle, revoked, or a legacy row with no lifetime data) for longer than `SESSION_PURGE_GRACE_DAYS` (default 7; 0 deletes at the next sweep), in batches of 500. It runs once at startup and at most once every 24 hours per process, and never deletes a still-valid session. Login and service-token responses commit the session row before returning, so a token is visible on every connection immediately; a failed commit is a 500 with no surviving row. Login failures are counted in the `login_failures` table so every worker shares one limit: `LOGIN_FAILURE_LIMIT` failures (default 5) per username or per client IP in a `LOGIN_FAILURE_WINDOW_MINUTES` window (default 15 minutes) return 429 with `Retry-After`; both settings must be integers of at least 1 and invalid values fail at startup; a successful login clears the username counter, and expired rows are deleted lazily; the nginx example adds a proxy-level `limit_req` as defence in depth. The browser never reads the session token: the Next.js BFF sets an HttpOnly, SameSite=Lax `session` cookie, forwards `/api/*` to the API with the bearer token, requires a same-origin `Origin` when a browser sends one (requests without the header rely on SameSite), forwards the proxy-set `X-Real-IP` so per-client login limits stay separate, sends `Cache-Control: private, no-store` and `Vary: Cookie` on authenticated responses, and clears the cookie on logout or a backend 401.

## Core objects

- **Dag / DagVersion**: a published version is the immutable current version; older versions stay read-only executable unless archived. Archived versions are still listed in `GET /dags/{id}/versions` and in the design page's version table, greyed out and marked Archived. They are read-only and cannot be the target of a formal trigger, debug, try-run, or dry-run. Runs already recorded against them stay viewable. Archiving the latest published version returns 400, `The latest version cannot be archived.` There is no unarchive. An unpublished task or version cannot be formally triggered; its copy allows debug and dry-run. A dry-run checks only the graph, configuration, and connections; it does not execute operators and does not enter formal history.
- **Run**: `queued → running → success | failed | cancelled` (terminal states are immutable)
- **Attempt**: `queued → running → success | failed | cancelled` (the same RunStatus set as Run; Clear marks replaced attempts read-only)
- **concurrency**: the maximum number of simultaneous formal Runs, an integer ≥ 1, default 1. On trigger, the transaction checks formal Runs in `queued` or `running`; at the limit the handler returns 409 plus a holder (`run_id`, `status`, `triggered_by`) and writes a `trigger_rejected` audit. An old `single_run` migrates to `concurrency = 1` whether it was true or false. debug, try-run, and dry-run do not count.
- **cancel**: allowed only from `queued` or `running`, in one step to terminal `cancelled`. A caller holding `task.cancel` on the task, or a global admin. The only status values are `queued`, `running`, `success`, `failed`, and `cancelled`; `cancelling`, `cancel_requested`, `try_cancel`, and `cancel_failed` are not statuses. `CancelWatch` then stops in-flight work on a best-effort basis: SIGTERM the operator process group (bash, python, ssh, timedelta) and `cancel()` the SQL connection for `sql_execute` when the driver provides it. The run-detail Cancel button is offered only while the run is `queued` or `running`; its spinner tracks that HTTP request.
- **Data source / host deletion**: if any non-archived task version still references the connection through any `data_source` or `host` config key (including nested keys, on any operator), the delete returns 409 and `detail.tasks` lists the referencing task `id` and `name`. An unpublished debug snapshot is not archived, so it still blocks deletion. Archived versions do not block.
- **Audit**: business write paths stay append-only; ordinary writes cannot UPDATE or DELETE. Only an admin may delete one row by id (`DELETE /audits/{id}`) or purge by cutoff (`POST /audits/purge`, where `before` is the cutoff and earlier rows are deleted). Non-admins get 403. The audit page provides the corresponding entries. ORM events and PostgreSQL triggers still reject ordinary modification; the controlled path sets `audit_purge_guard.flag` to 1 for the current statement only, then back to 0.

## Operators

`sql_execute`, `sql_check`, `sql_branch`, `ssh`, `bash`, `timedelta`, `python`, `python_branch`, `branch`, `empty`, `sql_export`, `http`, `sftp`, `sftp_sensor`, `send_email`. `start`, `branch`, and `empty` are control nodes evaluated inline with no child process, slot, timeout, or XCom output; `empty` may appear more than once and has no config. Python runs inline source in an isolated interpreter by default or a `.py` file mounted read-only under `PYTHON_SCRIPTS_DIR` (strictly relative, no `..`/absolute/symlink escape); `python_branch` runs the same two modes and selects direct downstream node ids with a `BRANCH` marker, storing them as `selected_nodes`. `sql_check` runs one read-only result statement and fails without retry when `truthy` has a false first-row value or `row_exists` returns no row. `sql_branch` runs one read-only result statement: `boolean` mode parses the first column as an Airflow-style boolean and follows the labeled `true`/`false` edge; `node_id` mode selects direct downstream ids like `python_branch`. Cancel is a process-group SIGTERM; `sql_execute` cancel is a driver `cancel()` when the connection provides it. Operators must never read Connection plaintext directly. The branch operator compares a direct upstream node's `pass_output` JSON type against a literal (number / string / bool) and follows only the outgoing edge labeled `true` or `false`. A missing field, null, or a type mismatch is an ERROR for that node and does not follow the false edge. The `http` operator sends Basic or Bearer credentials only to its connection's base origin: with auth present, an absolute request URL must keep the base scheme, host, and port (an explicit default port matches the implicit one), otherwise the attempt is refused with `path must stay on the base origin`. A connection without auth may still request another host. Redirects are never followed. Every outbound request resolves its target first, refuses a private, loopback, link-local, reserved, or otherwise non-global address (including `169.254.169.254`), and then connects to that validated IP itself, with the original Host header and TLS SNI, so a second DNS answer cannot redirect the connection (no rebinding window); `HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS` turns the guard off for a deployment that must call internal hosts, and `HTTP_OPERATOR_ALLOWED_HOSTS` names hosts, IPs, or CIDRs that stay reachable either way. A redirect is returned to the caller, never requested, so no hop is connected to without a fresh check. Operator subprocesses get the existing file, address-space, and CPU limits plus `RLIMIT_NPROC` (`OPERATOR_MAX_PROCS`, default 256, 0 disables), which bounds a fork bomb inside one task. Because `RLIMIT_NPROC` counts every process and thread of the real UID, the default applies only when operators drop to their own `OPERATOR_RUN_AS_USER` account; an explicit value other than the default is always honoured from the environment, `.env`, or a compose file. `sql_execute` accepts exactly one SQL statement unless `allow_multi_statement` is true, in which case every scanned statement runs in one transaction and any error rolls the whole batch back. `autocommit` is false by default and, when true, switches the connection before the first statement for `VACUUM` and `CREATE INDEX CONCURRENTLY`, then restores it before close. `allow_multi_statement` and `autocommit` are mutually exclusive because autocommit commits each statement and would invalidate the one-transaction rollback guarantee; enabling both is refused. `fetch_mode` is `none` by default; `scalar` publishes the last result set's first column and `first_row` publishes that row as JSON under the normal XCom size and safety limits. `sql_check` and `sql_branch` reuse the same read-only statement guard as `sql_export`, including the write-keyword and `SELECT INTO` refusals. The scanner respects single-quoted strings (with `''` escapes and PostgreSQL `E'...'` backslash escapes), double-quoted identifiers, `--` line comments, nested `/* */` block comments, and PostgreSQL `$tag$...$tag$` dollar quoting only at an identifier boundary (so `a$b$c` stays one identifier). A trailing semicolon is allowed, while a second top-level statement, an empty or comment-only body, or an unterminated construct is refused with a reason. MySQL backslash escapes outside `E'...'` are not understood; the scanner accepts the standard doubled-quote form. The same scanner decides the single result statement for `sql_export` (CSV/XLSX); its export guard unwraps leading parentheses, `WITH` CTEs, and `EXPLAIN` options (one option group, then a parenthesised statement is unwrapped) before checking the real keyword, and a bare string literal is an expression rather than a mutation; a CTE whose body starts with a write keyword is rejected even when the outer statement is a SELECT, and a top-level `SELECT ... INTO` (also behind `WITH` or `EXPLAIN`) is refused because PostgreSQL would create a table. The `send_email` node's `body_html` is sanitized with nh3 before it is stored: only p, br, b, strong, i, em, u, ul, ol, li, a[href], blockquote, code, and pre survive, and links keep only http, https, and mailto. Version and draft payloads sanitize again on read, and the editor sanitizes with DOMPurify before rendering, so a row stored before this rule cannot run script.

## Logging

One file per Attempt: `logs/{dag_id}/{run_id}/{attempt_id}.log`. The UI continues reading by byte offset and can download the file. There is no task-level aggregate log. Line format and operator messages follow `docs/attempt-log-standard.md`.

## Clear & retry

- Clear is refused while the run is `running` or `queued`; any other status can be cleared. The dialog defaults to cascading downstream (the cascade can be unchecked). The confirmation text must be exactly: `I understand there is no automatic rollback, and I confirm.`
- Clear keeps the same `run_id`; old Attempts stay as read-only history; the audit records `clear`.
- `pass_output_to_downstream` defaults to false per node. When the DAG-level or node-level flag is true and the node succeeds, the JSON objects that start with `XCOM ` in that attempt's log are collected into key/value pairs (at most 32 keys; each value at most 4096 characters; only key names are recorded), and written to that run's `attempt_xcom` (unique per run/node/key). A direct downstream node reads one key only in `command`, `code`, or `sql`, with `{{ xcom.<node id>.<key> }}`. Values are persisted with the run: Clear keeps the values of nodes it does not re-run, so a downstream-only retry can still read them; a node that Clear re-runs has its old rows deleted first, its next publish replaces them, and keys it no longer publishes do not linger. `false` publishes nothing (the `XCOM` lines still stay in the log).
- The run page's XCom panel reads `attempt_xcom` through `GET /runs/{id}/xcom`: each attempt returns only the rows of its own `attempt_id`, keeps the original JSON type, and no longer parses the log. No rows returns `{"status": "ok", "values": {}}` (an older run showing empty values is expected); a stored non-finite value returns `invalid` with the reason, matching the old log parser.

## UI IA

`/login`, `/tasks`, `/tasks/:id/design`, `/runs`, `/runs/:id`, `/connections`, `/audit`, `/admin`. The default landing page is `/tasks`; the menu is in English; without permission the menu is not rendered and a deep link returns 403.

## Worker

API and worker are separate processes. Claim does `UPDATE queued → running` plus `worker_id`; heartbeat; a stale running run is always marked `failed` (`cause=stale_heartbeat`), with no automatic requeue — use Clear to pick nodes. Poll interval is 1–2 seconds.

Retention is worker-only: one sweep at startup, then at most once an hour (`--sweep-retention` runs one sweep and exits). Its scope is exactly `attempt_xcom` rows and attempt log files, and only for finished runs (success / failed / cancelled); `ATTEMPT_XCOM_RETENTION_DAYS` and `ATTEMPT_LOG_RETENTION_DAYS` default to 30, with 0 meaning forever. A sweep writes one `retention_sweep` audit only when it deletes rows or log files (never for removing empty directories alone). Empty directories are pruned only below the log root and only when they belong to a finished run; a queued or running run's directory, a run id that cannot be read or has no run row, dag-level directories, and the log root itself are kept.

## Env & deployment

`DATABASE_URL` (`postgresql+psycopg://`), `DB_POOL_SIZE`, `DB_MAX_OVERFLOW`, `DB_POOL_TIMEOUT`, `DB_POOL_RECYCLE_SECONDS`, `SECRET_KEY`, `LDAP_*`, `CREDENTIAL_KEY`, `LOG_DIR`, and the local admin bootstrap switch.

## Initial scaffold scope

1. Monorepo, or separate `backend/` and `frontend/` directories.
2. FastAPI shell with health check and SQLAlchemy model skeletons (User / RoleMapping, Dag, DagVersion, Run, Attempt, DataSource, Host, Audit).
3. Next.js shell with an Ant Design layout and the route placeholders listed above.
4. Worker empty loop and claim skeleton.
5. README: how to start api / worker / frontend, plus `.env.example`.
6. No full LDAP or canvas implementation (follow-up PRs).

## Bot division

- the lead (Chief): architecture and release decisions.
- the implementer (Coder): code and CloudAgent PRs.
- QA: test cases and release checks per the BRD and this lock; does not write production code.
