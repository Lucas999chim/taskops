# TaskOps — release checklist

**English** | [繁體中文](release-checklist.zh-Hant.md)

Repo: https://github.com/Lucas999chim/taskops · `main` · public
Status: release verification for the current platform, aligned with `main@19cba2bf` on 2027-01-01. Every step below is executable against the running stack from section A.
Decisions (agreed by Lucas): roles are the four system roles `Viewer`, `Runner`, `Operator`, and `Editor` plus the local emergency admin; Clear is allowed **only** when the run is not `running`/`queued`; the dialog **defaults to cascading downstream but can be turned off**; the confirmation text is "I understand there is no automatic rollback, and I confirm."
API and UI copy is English; commands assume the stack from section A is running and `$TOKEN` is a bearer token from a Global Admin login (see README Exercise).

---

## A. Starting the stack (shared by every UC)

### A1. API

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env    # optional
uvicorn app.main:app --host 0.0.0.0 --port 8765
```

In another terminal:

```bash
curl -s http://127.0.0.1:8765/health
```

| Step | Action | Expected |
|---|---|---|
| A1.1 | Run the install and start commands above | The process keeps running |
| A1.2 | curl the health endpoint at `http://127.0.0.1:8765/health` | The body is exactly `{"status":"ok"}` |
| A1.3 | Check the PostgreSQL connection and `backend/data/` | The configured PostgreSQL 16 database answers a simple query; `credential.key` exists or `backend/data/` is writable |

### A2. Worker

```bash
cd backend
source .venv/bin/activate
python -m app.worker
```

| Step | Action | Expected |
|---|---|---|
| A2.1 | Start the worker | The log contains `worker starting (poll=2.0s, retry=5.0s, node slots=4)` (the interval and slots follow env) |
| A2.2 | Wait one round (empty queue) | `no queued run to claim` appears |
| A2.3 | Ctrl+C | `worker stopped`, clean exit |

### A3. Frontend

```bash
cd frontend
npm install
cp .env.example .env.local
npm run dev
```

| Step | Action | Expected |
|---|---|---|
| A3.1 | Open http://127.0.0.1:43123/ | Redirects to `/tasks` |
| A3.2 | Inspect `.env.local` | `API_BASE_URL=http://127.0.0.1:8765` and `SESSION_ABSOLUTE_TTL_HOURS=12` |

---

## B. Repository structure and shared checks

| # | Action | Expected |
|---|---|---|
| B1 | Confirm the directories | The root has `backend/` `frontend/` `docs/` `.github/workflows/ci.yml` `docker-compose.yml` `docker-compose.live-sql.yml` `README.md` |
| B2 | `ls backend/app/models/` | Contains `dag.py` `dag_version.py` `run.py` `attempt.py` `variable.py` `access.py` `audit.py` `data_source.py` `host.py` `http_connection.py` `smtp_connection.py` `user_identity.py` |
| B3 | `ls "frontend/app/(console)/"` and `ls frontend/app/` | Console routes include `page.tsx` `tasks` `runs` `connections` `variables` `operator-guide` `audit` `admin`; `frontend/app/` also has `login` and `api-docs` |
| B4 | Constant self-check (in `backend/` + venv) | See the command below |

```bash
cd backend && source .venv/bin/activate
python - <<'PY'
from app.models import (
    CLEAR_CONFIRM_TEXT, OPERATORS, DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM,
    LOG_PATH_TEMPLATE, RunStatus,
)
from app.services.access import ATOMIC_PERMISSIONS, SYSTEM_ROLES
from app.config import get_settings
s = get_settings()
assert CLEAR_CONFIRM_TEXT == "I understand there is no automatic rollback, and I confirm."
assert OPERATORS == (
    "sql_execute", "sql_check", "sql_branch", "ssh", "bash", "timedelta",
    "python", "python_branch", "python_sensor", "branch", "short_circuit",
    "empty", "sql_export", "file_import", "file_compress", "http",
    "http_sensor", "sftp", "sftp_sensor", "sql_sensor",
    "external_task_sensor", "send_email", "trigger_task",
)
assert len(OPERATORS) == 23
assert DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM is False
assert LOG_PATH_TEMPLATE == "logs/{dag_id}/{run_id}/{attempt_id}.log"
assert ATOMIC_PERMISSIONS == (
    "task.view", "task.view_dag", "task.view_node_runs", "task.download_artifacts",
    "task.view_xcom", "task.view_logs", "task.trigger", "task.select_version",
    "task.cancel", "task.clear", "task.mark_success", "task.edit", "task.publish",
    "task.delete", "task.manage_access",
)
assert len(ATOMIC_PERMISSIONS) == 15
assert "task.view_dag" in ATOMIC_PERMISSIONS
assert "task.view_node_runs" in ATOMIC_PERMISSIONS
assert SYSTEM_ROLES == {
    "Viewer": frozenset({"task.view", "task.download_artifacts"}),
    "Runner": frozenset({"task.view", "task.download_artifacts", "task.trigger"}),
    "Operator": frozenset({
        "task.view", "task.view_dag", "task.view_node_runs", "task.download_artifacts",
        "task.view_xcom", "task.view_logs", "task.trigger", "task.cancel",
        "task.clear", "task.mark_success",
    }),
    "Editor": frozenset({
        "task.view", "task.view_dag", "task.view_node_runs", "task.download_artifacts",
        "task.view_xcom", "task.view_logs", "task.trigger", "task.select_version",
        "task.cancel", "task.clear", "task.mark_success", "task.edit", "task.publish",
    }),
}
assert len(SYSTEM_ROLES) == 4
assert {r.value for r in RunStatus} == {"queued", "running", "success", "failed", "cancelled"}
assert s.local_admin_username == "admin"
assert s.api_port == 8765
print("OK", CLEAR_CONFIRM_TEXT, len(OPERATORS), len(ATOMIC_PERMISSIONS), len(SYSTEM_ROLES), s.local_admin_username)
PY
```

Expected: it prints `OK I understand there is no automatic rollback, and I confirm. 23 15 4 admin` with no AssertionError.

---

## C. Executable steps for UC-01 to UC-34

### UC-01 Three-piece startup and health check

Precondition: none.

| # | Action | Expected |
|---|---|---|
| 1 | Start the API per A1 | `/health` = `{"status":"ok"}` |
| 2 | Start the worker per A2 | `no queued run to claim` appears while idle |
| 3 | Start the frontend per A3 | `/login` loads; signing in lands on `/` Dashboard |
| 4 | Sign in and open `/admin`, then the `System Health` tab | The in-page API probe succeeds and shows the `/health` response |
| 5 | Stop the API, then refresh the probe (optional) | The health probe turns into a failure notice; start the API again to recover |

Pass criteria: 1–4 all pass; 5 is optional.

---

### UC-02 Route shell reachable

Precondition: the stack from A1–A3 is running.

| # | Open URL | Expected |
|---|---|---|
| 1 | `/login` while signed out | Username/password login form; wrong credentials stay on the page; a local admin signs in |
| 2 | `/` (Dashboard) after login; any protected URL while signed out | Dashboard loads after login; a protected URL while signed out redirects to `/login` |
| 3 | `/tasks` and `/tasks/{id}` | Task workspace lists visible tasks; creating and opening a task work; `/tasks/{id}/design` opens the standalone designer |
| 4 | `/runs` and `/runs/{id}` | Run list and run detail load with attempts, logs and actions |
| 5 | `/connections` | Tabs for Data sources, Hosts, HTTP connections and SMTP connections |
| 6 | `/variables` | Variables page loads for users with variable read permission; the sidebar entry is hidden without it |
| 7 | `/operator-guide` | In-app guide opens and covers all built-in operators plus `start` |
| 8 | `/api-docs` (also signed out) | Scalar API Reference renders the public Integration subset; a Global Admin can switch to Full API |
| 9 | `/audit` | Admin is redirected to Admin → Audit Log and sees Delete / Purge earlier records; the Audit Log defaults to Last 7 days with no All option and a 90-day cap; non-admin sees no delete or purge entry (see UC-12) |
| 10 | `/admin` | Global Admin sees one unified single-layer tab layout with Users, Teams, Roles, Folders, Appearance, API Clients, API Docs, Plugins, Audit Log, System Health; `+ Add user` opens one modal with an LDAP / Local switch; non-admin navigation hides Admin and admin API calls return 403 |
| 11 | Click sidebar items in order | URL and highlight agree (`AppShell.tsx`); the header shows the Operator Guide link, the environment badge, and `Change password` for local-password accounts |

---

### UC-03 Designer canvas and default pass-output copy

Precondition: signed in with task edit/publish permission.

| # | Action | Expected |
|---|---|---|
| 1 | Create a task and open `/tasks/{id}/design` | React Flow canvas renders; the palette lists the built-in operators from `GET /operators/catalog` |
| 2 | Drag an operator (for example `bash`) from the palette onto the canvas | A node appears with its config inspector; `pass_output_to_downstream` defaults to off/false |
| 3 | Read the in-page pass-output guidance | It says `pass_output_to_downstream` is **false by default** |
| 4 | Save the draft and publish a version | `GET /dags/{id}/versions` returns the version with the saved `definition` |
| 5 | Try to publish an invalid graph (for example a cycle) | Save/publish is refused with the validation error |

---

### UC-04 Roles, local admin and permissions

| # | Action | Expected |
|---|---|---|
| 1 | Run the B4 constant self-check | `ATOMIC_PERMISSIONS` has exactly 15 entries including `task.view_dag` and `task.view_node_runs`; `SYSTEM_ROLES` has exactly four system roles (`Viewer`, `Runner`, `Operator`, `Editor`) matching the role matrix |
| 2 | Read `backend/.env.example` | Contains `LOCAL_ADMIN_USERNAME=admin` and `LOCAL_ADMIN_PASSWORD`; the password hashes the single local emergency admin (`user_identities.is_global_admin = true`) on first boot |
| 3 | Open `/admin` as Global Admin | All Admin tabs are present; the four system roles (`Viewer`, `Runner`, `Operator`, `Editor`) are protected in Roles; 15 atomic permissions exist (Tasks 7 / Runs 8, including `task.view_dag` and `task.view_node_runs`); `View node runs` is on by default for `Operator` and `Editor` and off for `Viewer` and `Runner`; API Clients bind to roles and default to `Runner` |
| 4 | Sign in as Viewer / Runner / Operator / Editor in turn | Capabilities match the system role matrix: Viewer cannot trigger a Run; Runner can trigger but cannot cancel, clear, or mark success; Operator can also view the DAG, logs, and XCom; Editor can also edit and publish; non-admin users cannot change `/admin` settings (403); only Global Admin can manage Global variables |
| 5 | Try to create a second local emergency admin through the UI or API | No such entry exists; the local emergency admin stays single |

---

### UC-05 Login, logout and session gate

| # | Action | Expected |
|---|---|---|
| 1 | Open `/login` signed out | Username/password login form with a primary `Login` button |
| 2 | Submit wrong credentials | Stays on `/login` with an error; failures count toward `LOGIN_FAILURE_LIMIT`, then 429 with `Retry-After` |
| 3 | Submit valid credentials | Signs in and lands on `/` Dashboard; the BFF sets the HttpOnly, SameSite=Lax `session` cookie |
| 4 | Visit a protected URL while signed out | Redirects to `/login` |
| 5 | Click log out, then reuse the old bearer token or call a business API without a token | Returns to `/login`; old token gets 401 `session revoked`; unauthenticated business API call gets 401 |
| 6 | Local account: open the header menu → `Change password` | See UC-33 (self-service password change) |

---

### UC-06 Trigger a Run + concurrency 409

`concurrency` is an integer ≥ 1; a new task defaults to `1`. Only formal Runs in `queued` or `running` count. debug, try-run, and dry-run do not take a slot. Precondition: the API is running; `$TOKEN` comes from the login in the README Exercise (shared by UC-14 to UC-17 below).

| # | Action | Expected |
|---|---|---|
| 1 | `POST /dags` with only `{"name":"<unique name>"}` and no `concurrency` | 201. `concurrency` is the integer `1`. `GET /dags` and `GET /dags/{id}` both return `1` |
| 2 | `PATCH /dags/{id}` `{"concurrency":0}`, then `{"concurrency":2}` | `0` returns 422. `2` returns 200 and a later GET returns `2` |
| 3 | Set `concurrency` back to `1`. `POST /dags/{id}/versions` publishes one bash version (`command` is `true`). `POST /dags/{id}/trigger` with body `{}` | 201. `status` is `queued`. An Attempt exists |
| 4 | While that formal Run is still `queued` or `running`, `POST /dags/{id}/trigger` again | **409**. `detail.message` is `concurrency conflict`. `detail.holder` contains `run_id`, `status`, `triggered_by`. The audit has one `trigger_rejected` with `detail.reason` = `concurrency` and `detail.concurrency` = `1` |
| 5 | Set `concurrency` to `2` and trigger formally three times in a row | The first two return 201, the third 409 |
| 6 | Set `concurrency` back to `1`. Cancel the extra formal Runs, leaving one `queued`. Then `POST /dags/{id}/debug` (with a definition), `POST /dags/{id}/try-run` `{"node_id":"n"}`, and `POST /dags/{id}/dry-run` `{}` | All three return 201. One more formal trigger is still 409, and `holder.run_id` is the formal Run, not the debug / try-run / dry-run |
| 7 | `POST /runs/{formal run}/cancel`, then trigger formally again immediately | The cancel response already has status `cancelled`. The new trigger returns 201 |

```bash
# The name must not collide with an existing task.
DAG=$(curl -s -X POST http://127.0.0.1:8765/dags \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"conc-default"}' | python -c 'import json,sys; print(json.load(sys.stdin)["id"])')
curl -s "http://127.0.0.1:8765/dags/$DAG" -H "authorization: Bearer $TOKEN"
# "concurrency": 1

curl -s -o /dev/null -w '%{http_code}\n' -X PATCH "http://127.0.0.1:8765/dags/$DAG" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"concurrency":0}'
# 422

DEF='{"definition":{"nodes":[{"id":"n","operator":"bash","config":{"command":"true"}}],"edges":[]}}'
curl -s -X POST "http://127.0.0.1:8765/dags/$DAG/versions" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "$DEF"
curl -s -X POST "http://127.0.0.1:8765/dags/$DAG/trigger" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}'
curl -s -o /tmp/conflict.json -w '%{http_code}\n' -X POST "http://127.0.0.1:8765/dags/$DAG/trigger" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}'
# 409; the holder in /tmp/conflict.json contains run_id, status, triggered_by
```

---

### UC-07 Run / Attempt state machine

| # | Action | Expected |
|---|---|---|
| 1 | B4: the five `RunStatus` values | `queued running success failed cancelled` |
| 2 | Trigger a bash run and let a worker claim it | Run and Attempt move `queued → running`; `/runs` and `/runs/{id}` show the lifecycle |
| 3 | Let the bash node finish successfully | Run and Attempt → `success` |
| 4 | Run a bash node that exits 1, or cancel per UC-17 | Failure → `failed`; cancel goes only from `queued` or `running` straight to `cancelled` |
| 5 | Run a sensor node whose first poke is not ready (see UC-09) | Attempt becomes `rescheduled` while the Run stays `running`; a later wake moves the Attempt back to `queued` then `running` |
| 6 | On a `queued` run call `POST /runs/{id}/complete` with `{"status":"success"}` | 400 with `detail.message` = `invalid transition`, `current` and `target`; Run and Attempt keep their status |

---

### UC-08 Worker claims queued runs exactly once

| # | Action | Expected |
|---|---|---|
| 1 | Start one `python -m app.worker` | Log contains `worker starting …` and, while idle, `no queued run to claim` |
| 2 | Start a second worker in another terminal | Both connect to the DB and both idle with `no queued run to claim`; neither changes a row |
| 3 | Trigger one formal run with both workers running | Exactly one worker logs `claimed run <id>`; the other does not claim or execute the same run; the run completes once |
| 4 | Read the module header comment of `worker.py` | It states the claim lock is not the API `concurrency` lock: the worker does not return 409 and does not write `trigger_rejected` |
| 5 | Stop both workers with Ctrl+C | Clean shutdown; `worker stopped` is logged |

---

### UC-09 Built-in operator suite and attempt logs

Precondition: API, worker and frontend are running; `$TOKEN` is a Global Admin token.

| # | Action | Expected |
|---|---|---|
| 1 | B4: `OPERATORS` | The locked tuple of 23 ids: `sql_execute` `sql_check` `sql_branch` `ssh` `bash` `timedelta` `python` `python_branch` `python_sensor` `branch` `short_circuit` `empty` `sql_export` `file_import` `file_compress` `http` `http_sensor` `sftp` `sftp_sensor` `sql_sensor` `external_task_sensor` `send_email` `trigger_task`; `start` is a control node, not in `OPERATORS` |
| 2 | Open `/operator-guide`; call `GET /operators/catalog` | The guide covers all 23 built-in operators plus `start` with parameters, examples and rules; the catalog returns the operator contract |
| 3 | Check `LOG_DIR` (default `backend/logs`) and a finished run's log section | Attempt logs live at `logs/{dag_id}/{run_id}/{attempt_id}.log` (`LOG_PATH_TEMPLATE`) |
| 4 | Publish a linear two-node bash graph (`echo a` → `echo b`), trigger and let the worker run it | Topological execution; both Attempts and the Run succeed; both logs land on the template path |
| 5 | `sql_execute` against a test DataSource with valid SQL; then with deliberately wrong SQL or a broken connection | Valid: success; bad: failed; neither the log nor the API response contains a plaintext password |
| 6 | Upstream bash exits 1 with a downstream bash | Downstream does not run to success; the Run fails |
| 7 | Run the `/operator-guide` example for each remaining operator (`python`, `python_branch`, `sql_check`, `sql_branch`, `branch`, `timedelta`, `http`, `sftp`, `sftp_sensor`, `send_email`, `empty`) | Each behaves as documented in `/operator-guide`; no built-in operator is missing from the palette or guide |
| 8 | Reschedule sensors (`sql_sensor`, `external_task_sensor`, `python_sensor`, `http_sensor`): run a sensor whose first poke is not ready and a later poke succeeds | Pending poke parks the Attempt as `rescheduled` (lease and slot released, Run stays `running`); a later poll wakes it and the next poke succeeds; a `soft_fail` timeout ends `skipped`, otherwise `failed`; a secret-derived wake time logs `***` |
| 9 | Cancel a long-running `bash` or `sql_execute` | See UC-17; the response is already `cancelled`, worker best-effort stops the process group or interrupts SQL |
| 10 | `GET` a DataSource / Host / HTTP / SMTP connection list or detail | No plaintext password, private key, or token field is returned |
| 11 | Clear and re-run a node | Old Attempts stay read-only and unchanged; the new Attempt executes and writes a new log |
| 12 | `http_sensor`: save an HTTP connection for a test endpoint and run a task with `response_check_mode: "regex"` and `pattern: "READY-[0-9]+$"`; also try an unsupported pattern such as `(?=READY)` | Pending status, JSON, regex miss, or request timeout parks the Attempt `rescheduled` without a worker slot; a matching response succeeds and writes XCom `status_code`, `body` (max 4096 chars), `matched`; unsupported lookahead/backreference is refused before any request with the linear-time RE2 hint; RE2 `\d`/`\w` shorthands are ASCII and `$` does not match before a trailing newline |
| 13 | `short_circuit`: publish `xcom` and `template` conditions that evaluate true and false, plus `sql` mode against a test Data Source | Inline `xcom`/`template` modes take no process, slot, timeout, or retries; false succeeds with `selected_nodes = []`, skips downstream without failing the run, and `all_done` children still run; true continues; `sql` mode registers the Data Source reference (delete still 409) and false short-circuits on a falsy first row or zero rows; Share output publishes `proceed` |
| 14 | `file_import`: use a full-task Debug graph where bash/SQL Export writes a CSV or XLSX in the shared run folder, then `file_import` loads it into an existing table with both `append` and `truncate_insert`; then run it formally | Debug/try-run preview validates mapping and database constraints in a rolled-back transaction and logs `preview only` with target rows unchanged; formal run inserts parameterized batches in one transaction and publishes `rows_imported`, `target_table`, `source_path`; invalid identifiers, missing mapped headers, files over 64 MiB, or row counts over `max_rows` fail; deleting the Data Source still returns 409 while referenced |
| 15 | `file_compress`: use a full-task Debug graph where bash writes files, then compress `exports/*.csv` to ZIP/GZIP and extract it; include a symlink match, Zip Slip archive, and `overwrite: false` collision | Debug preview writes inside that run's shared folder and Artifacts lists/downloads outputs; formal run publishes `output_path`, `file_count`, `size_bytes`, `files`; a glob match hitting a symlink fails the attempt (not skipped); traversal/symlink/encrypted/duplicate archive members and existing targets with `overwrite: false` are refused; single-node Try-run starts with a fresh empty `run_dir`, so use full-task Debug for files produced upstream |

---

### UC-10 pass_output_to_downstream

When the upstream succeeds and the flag is true, print `XCOM {"key": "value"}` (the value is a string, boolean, or number) and it is written to that run's `attempt_xcom`. A direct downstream node writes `{{ xcom.<node id>.<key> }}` in `command`, `code`, or `sql`. Ordinary stdout does not enter env or stdin. A missing key, a non-direct upstream, invalid JSON, an oversized value, or more than 32 keys fails that attempt, and the log states the reason. Clear keeps the XCom rows of nodes it does not re-run, so a downstream-only retry can still read them; a re-run node has its old rows deleted first, and the new publish replaces the old values.

| # | Action | Expected |
|---|---|---|
| 1 | B4 assertion | `DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM is False` |
| 2 | The designer's node-flag note | States the default is off, and once on, values pass per the key/value scheme above |
| 3 | A two-node edge; the upstream prints `XCOM {"token":"..."}`; the downstream runs `echo {{ xcom.up.token }}`; the flag is false | The downstream log has no such value and contains `xcom missing: up.token` |
| 4 | Same, with the upstream flag true | The downstream reads the key; the upstream log has `xcom pushed token` (that line lists key names only) |
| 5 | The upstream `echo`es ordinary text with the flag true; the downstream runs `cat` or `env` | The downstream log does not contain that text |
| 6 | Two nodes A → B; A succeeds and publishes XCom; Clear selects only B to re-run | Only a new B attempt is appended, A does not re-run; the B log still reads A's `{{ xcom.A.token }}` |
| 7 | Clear A again and cascade downstream; A's second publish has a different key set | A's new values replace the old ones, the old keys are unreadable, and the downstream reads the new values |
| 8 | After step 4, delete A's attempt log file, then open the run detail XCom panel | It still reads A's values: the panel reads `attempt_xcom` and does not parse the log |
| 9 | After a Clear re-run of the same node, the panel lists attempts separately | The old attempt's values are empty `{}`; the new attempt reads the new values; JSON types are preserved (`true` is a boolean, `120` is a number) |
| 10 | Open the XCom panel of a run that never ran, or one older than the `attempt_xcom` table | `{"status": "ok", "values": {}}`, no error |

---

### UC-11 Clear (cascading and confirmation text)

**Agreed rule**: `running` **or** `queued` → Clear is refused; any other status can be cleared; the dialog defaults to checking "cascade downstream" but it can be turned off; the confirmation input must equal `CLEAR_CONFIRM_TEXT`.

| # | Action | Expected |
|---|---|---|
| 1 | B4 | `CLEAR_CONFIRM_TEXT == "I understand there is no automatic rollback, and I confirm."` |
| 2 | On a `running` Run, click Clear or call `POST /runs/{id}/clear` | Refused (`clear_refused_while_queued_or_running`) |
| 3 | On a `queued` Run, click Clear or call `POST /runs/{id}/clear` | **Refused** (`clear_refused_while_queued_or_running`) |
| 4 | On a `success`/`failed`/`cancelled` Run, enter the confirmation text off by one character | Refused (`confirm_text_mismatch`); the confirmation must match exactly |
| 5 | Enter the exact confirmation text with cascade checked (default) | This Run and its downstream are cleared; the same `run_id` is kept; old Attempts stay read-only history; audit records `clear` |
| 6 | Enter the exact confirmation text with cascade **unchecked** | Only this Run is cleared; the downstream is kept |
| 7 | Open the dialog, then click cancel | The data is unchanged |

---

### UC-12 Audit purge (admin only)

Business write paths stay append-only: ordinary writes cannot UPDATE/DELETE. Only an admin can delete by id or archive/purge by cutoff through the controlled API. Non-admins cannot delete or modify. The audit page provides the matching entries.

| # | Action | Expected |
|---|---|---|
| 1 | Non-admin opens `/audit` | A read-only list. No "Delete", no "Purge earlier records" |
| 2 | Non-admin `DELETE /audits/{id}` or `POST /audits/purge` | 403 |
| 3 | admin opens `/audit` | Each row has "Delete"; a cutoff input and "Purge earlier records" are present |
| 4 | admin `DELETE /audits/{id}` (the row exists) | 204. The row disappears from the list. An `audit_purged` row is appended |
| 5 | admin `POST /audits/purge` with body `{"before":"<iso cutoff>"}` | 200, body `{"deleted":n}`. Rows with `created_at` earlier than `before` are purged; rows not earlier than `before` stay |
| 6 | admin deletes a non-existent id | 404 |
| 7 | Anonymous call of the delete or purge above | 401 |
| 8 | Plain SQL `UPDATE audits` / `DELETE FROM audits`, or an ORM update/delete | Still refused (PostgreSQL trigger or `AuditAppendOnlyError`). `audit_purge_guard.flag` is 0 after the statement |
| 9 | Read the comment in `backend/app/models/audit.py` | Business writes forbid UPDATE/DELETE; admin cleanup goes through `app.services.audit_purge` |
| 10 | Open Admin → Audit Log as Global Admin, then call `GET /audits` with no bounds, with an over-90-day range, and call `GET /audits/facets` as a non-admin | The Time range control defaults to `Last 7 days`, offers `Last 24 hours` / `Last 7 days` / `Last 30 days` / `Custom`, has no `All`, and blocks custom ranges over 90 days; `GET /audits` with no bounds returns only the last 7 days, an over-90-day or `to`-only range returns 422, and `/audits/facets` uses the same bounded window and returns 403 for non-admin |

---

### UC-13 Admin console

| # | Action | Expected |
|---|---|---|
| 1 | Global Admin opens `/admin` | One unified single-layer Admin tab layout with Users, Teams, Roles, Folders, Appearance, API Clients, API Docs, Plugins, Audit Log, System Health; `+ Add user` opens one modal with an LDAP / Local switch |
| 2 | Non-admin opens the console | The Admin navigation entry is hidden; direct non-admin calls to `/admin/settings/*` return 403 |
| 3 | Global Admin edits roles/teams/folders/API docs settings | Changes save and audit; Team Admin manages only its own team membership; Roles shows `In use` and `View usage` details for bound tasks, folders, and API clients |
| 4 | Try to create a second local emergency admin | Not possible; the local account remains the single `LOCAL_ADMIN_USERNAME` identity |
| 5 | Open Admin → Branding with the default icon; request `GET /system/env` signed out and `GET`/`HEAD /system/brand-icon` | The Branding tab shows `Brand Icon`, `Default TO mark active`, and disabled `Reset to default`; `/system/env` includes `"brand_icon_version": null`; `/system/brand-icon` returns 404 |
| 6 | In Admin → Branding choose a valid PNG/WebP/JPEG/ICO up to 512 KB and click `Upload` | `PUT /admin/settings/brand-icon` returns 200 with `has_custom_icon: true`, a 12-hex `version`, `content_type`, and `updated_at`; UI shows `Custom icon active`; sidebar, `/login`, and versioned favicon use the custom icon; `GET /system/env` returns the same `brand_icon_version`; public `GET`/`HEAD /system/brand-icon?v=<version>` returns the bytes with `X-Content-Type-Options: nosniff` and `Cache-Control: public, max-age=300`; audit `brand_icon_updated` records only metadata |
| 7 | Try an SVG/HTML/non-raster file, a forged raster with markup, and a file over 512 KB; try upload/reset as a non-admin and signed out | Invalid content returns 400; oversized returns 413 (and is blocked in the browser); non-admin gets 403 and anonymous gets 401; the stored custom icon and `brand_icon_version` stay unchanged |
| 8 | Click `Reset to default` (or `DELETE /admin/settings/brand-icon`) | 200 `{has_custom_icon: false, version: null}`; UI returns to `Default TO mark active`; sidebar, `/login`, and favicon restore the default `TO` mark; `/system/env` returns `brand_icon_version: null`; `/system/brand-icon` GET/HEAD return 404; audit `brand_icon_reset` is appended; resetting again stays 200 with the default state and appends another `brand_icon_reset` audit |

---

### UC-14 Unpublished copy and dry-run

A formal trigger cannot run an unpublished task or version. debug and dry-run can, and they do not publish that definition. A dry-run only checks the graph, configuration, and connections; it does not execute operators. Precondition: the `$TOKEN` from UC-06.

| # | Action | Expected |
|---|---|---|
| 1 | Create a task without publishing a version. `POST /dags/{id}/trigger` with body `{}` | 400. `detail` is exactly `This task is unpublished. You can only edit, debug, and dry-run it.` |
| 2 | `POST /dags/{id}/debug` where the definition's bash writes a marker file | 201. `debug` is true, `dry_run` is false. `GET /dags/{id}/versions` does not contain that `dag_version_id` (an unpublished snapshot). `GET /dags/{id}/debug-runs` contains the run; `GET /runs` does not |
| 3 | Create another task. `POST /dags/{id}/dry-run` where the definition's bash writes `/tmp/dry-marker` | 201. `dry_run` is true, `debug` is true. `GET /dags/{id}/dry-runs` contains the id; `GET /runs`, `GET /dags/{id}/runs`, and `GET /dags/{id}/debug-runs` do not |
| 4 | Cancel the other `queued` Runs first (including the debug run from step 2). Leave only this dry-run in the queue, then run `python -m app.worker --once` in `backend/` | The Run is `success`. The log contains `dry-run: bash checked; not executed`. `/tmp/dry-marker` does not exist. The log has no plaintext password |
| 5 | `POST /dags/{id}/trigger` with `dag_version_id` set to the unpublished snapshot from the previous step | 400. `detail` is exactly `This version is not published and cannot be run formally. You can debug or dry-run it.` |
| 6 | `POST /dags/{id}/dry-run` with a definition that has only start and no operators | 400. `detail` is `empty graph`. `GET /dags/{id}/dry-runs` gains no row |
| 7 | Open `/tasks`, inspect the unpublished task, then open its design page | The row carries the English tag `Unpublished`. The Run button is disabled with the hover text `Not published yet. You can only edit, debug, and dry-run it.` The design page subtitle is `No version has been published yet. You can debug or dry-run the current canvas.` The note states that a dry-run only checks the graph, configuration, and connections and does not execute operators |

```bash
DAG=$(curl -s -X POST http://127.0.0.1:8765/dags \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"unpub-copy"}' | python -c 'import json,sys; print(json.load(sys.stdin)["id"])')
curl -s -o /tmp/unpub.json -w '%{http_code}\n' -X POST "http://127.0.0.1:8765/dags/$DAG/trigger" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}'
# 400; detail is This task is unpublished. You can only edit, debug, and dry-run it.

DRY=$(curl -s -X POST "http://127.0.0.1:8765/dags/$DAG/dry-run" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"definition":{"nodes":[{"id":"n","operator":"bash","config":{"command":"echo hi > /tmp/dry-marker"}}],"edges":[]}}')
# dry_run true, debug true. Then in backend/: python -m app.worker --once
# The log contains dry-run: bash checked; not executed; /tmp/dry-marker does not exist
```

---

### UC-15 Active version and archive protection

Publishing a version defaults to `set_active: true`, which makes the new version active; the first published version always becomes active even with `set_active: false`. `POST /dags/{id}/versions/{version_id}/activate` promotes any published, non-archived, non-empty version. `POST /dags/{id}/versions/{version_id}/archive` archives a published version and the row stays; `GET /dags/{id}/versions` includes archived rows. Archiving the **active** version returns 400 and `detail` is exactly `The active version cannot be archived.` — switch the active version first. There is no unarchive. A legacy `active_version_id = NULL` or stale pointer falls back to the newest published, non-archived, non-empty version. Non-editor runners and service accounts are locked to the active version.

| # | Action | Expected |
|---|---|---|
| 1 | Publish only v1. `POST .../versions/{v1}/archive` | 400. `detail` is exactly `The active version cannot be archived.` `GET /dags/{id}/versions` still has v1 with `archived` false |
| 2 | Publish v2 and v3 with the default `set_active: true`. Archive v3 | The same 400 (v3 is active). All three versions stay listed; v3 is active |
| 3 | Archive v1, then v2 | Both 200 with `archived` true. Archiving v3 is still 400. `GET .../versions` still has v1, v2, v3, with v1 and v2 `archived` true and v3 false |
| 4 | `POST .../versions/{v1}/activate` (archived v1), then `POST .../versions/{v1}/archive` again | Activate archived v1 returns 400 `version is archived`; archiving the already-archived v1 is a no-op 200 and stays archived. `POST .../versions/{v1}/unarchive` is 404; there is no unarchive |
| 5 | Publish v4 with `{"definition": ..., "set_active": false}`; then `POST .../versions/{v4}/activate` | The publish does not change the active pointer (v3 stays active); activate returns 200 with v4 active and writes `version_activated`; v3 can now be archived |
| 6 | `POST /dags/{id}/debug` writes an unpublished snapshot; archive the active version, and archive the snapshot id | Active version still 400 with the active message; the unpublished snapshot is 400 with `This version is not published and cannot be run formally. You can debug or dry-run it.` |
| 7 | As operator/viewer (no `task.edit`/`task.publish`) or a service account, trigger with `dag_version_id` set to a published non-active version | 403 `Only admins and editors can run a non-active version.` Omitting `dag_version_id` runs the active version |
| 8 | Open the design page version table after archiving an old version | The active row is marked active; archived rows stay listed, greyed out and marked `Archived`, with no Archive action and not selectable for debug, dry-run, try, or a formal Run. Existing Runs of that version still open |

```bash
# $DAG has v1 published; $ACTIVE is the current active version id.
curl -s -o /tmp/archive-active.json -w '%{http_code}\n' \
  -X POST "http://127.0.0.1:8765/dags/$DAG/versions/$ACTIVE/archive" \
  -H "authorization: Bearer $TOKEN"
# 400; detail is The active version cannot be archived.
# Switch active first:
curl -s -X POST "http://127.0.0.1:8765/dags/$DAG/versions/$OTHER/activate" \
  -H "authorization: Bearer $TOKEN"
```

---

### UC-16 Reference scan when deleting a connection

`DELETE /data-sources/{id}` and `DELETE /hosts/{id}`. Any `data_source` or `host` key (including nested) on any operator config in a non-archived version counts as a reference. A same-named string merely appearing in `command`, `code`, `sql`, `cwd`, `env`, or `seconds` does not count. A purely numeric string is first resolved as an id; once matched, it is not also treated as a name. An unpublished debug snapshot is not archived, so it still blocks deletion. Archived versions do not block. The 409's `detail.tasks` carries the task `id` and `name`. The response has no password or private key.

| # | Action | Expected |
|---|---|---|
| 1 | Create a data source and a host. Publish a task with only bash `true` (its config has neither key). `DELETE` both | 204 with an empty body. They disappear from the list. Deleting again returns 404 |
| 2 | Publish: `sql_execute`'s `data_source` by name; `python`'s `data_source` by name; `ssh`'s `data_source` by id string. `DELETE` that data source | 409. `detail.message` is `connection is referenced by tasks`. `detail.tasks` contains those tasks' `id` and `name`. The row stays |
| 3 | Publish: bash's `host`, timedelta's nested `options.host`, `sql_execute`'s `host`. `DELETE` that host | 409, and `tasks` lists those tasks |
| 4 | Create another data source. Its only mention is its name inside bash's `command` / `cwd` / `env`, with no `data_source` key | `DELETE` returns 204 |
| 5 | Do not publish; only `POST /dags/{id}/debug` with a definition whose `host` points at that host | Deleting the host is still 409 |
| 6 | Publish a python version whose `data_source` points at it; then publish a bash version that does not reference it. Archive the old version and `DELETE` | 409 before archiving. 204 after archiving |
| 7 | Delete a still-referenced row on the Connections page | English: `Still referenced by tasks, so it cannot be deleted:` followed by `name (id)` |

```bash
SRC=$(curl -s -X POST http://127.0.0.1:8765/data-sources \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"warehouse","jdbc_url":"jdbc:postgresql://127.0.0.1:5432/orchestrator","password":"s3cret-db-pass"}' \
  | python -c 'import json,sys; print(json.load(sys.stdin)["id"])')
# When a version's config.data_source is "warehouse":
curl -s -o /tmp/ref.json -w '%{http_code}\n' -X DELETE "http://127.0.0.1:8765/data-sources/$SRC" \
  -H "authorization: Bearer $TOKEN"
# 409; detail.tasks is [{"id":...,"name":...}]; the body has no s3cret-db-pass
```

---

### UC-17 Cancel: straight to cancelled

cancel is allowed only from `queued` or `running`. This one `POST /runs/{id}/cancel` writes the Run and its writable Attempts to the terminal `cancelled`. There is no `cancelling`, `cancel_requested`, `try_cancel`, or `cancel_failed`. The worker's `CancelWatch` sees the run is no longer `running` and best-effort stops the running operator: SIGTERM to the process group for bash / python / ssh / timedelta; `cancel()` on the SQL connection for `sql_execute` when the driver provides it. The run detail shows Cancel only in those two states, and the button spinner only means this request has not returned yet.

| # | Action | Expected |
|---|---|---|
| 1 | Run B4's `RunStatus` | Only `queued` `running` `success` `failed` `cancelled` |
| 2 | `POST /runs/{id}/cancel` while a formal Run is still `queued` | 200. The response's `status` and the Attempt are already `cancelled`. Triggering the same task again returns 201 |
| 3 | Cancel a `success` or `failed` Run again | 400. `detail.message` is `invalid transition`, `current` is the original status, `target` is `cancelled`. GET keeps the status |
| 4 | Publish bash: `sleep 30; echo ran > /tmp/cancel-marker`. Start a separate `python -m app.worker`. Cancel right after the Attempt becomes `running` | The HTTP response is already `cancelled`. The worker goes idle. The log contains `process group killed`. `/tmp/cancel-marker` does not exist |
| 5 | Create a PostgreSQL data source. `sql_execute` runs a very long recursive query with `timeout_seconds` 30. Cancel after it is `running` | The response is already `cancelled`. The log contains `cancelled sql_execute` |
| 6 | Open `/runs/{id}` | Cancel exists only for `queued` or `running`. The confirmation copy is English: `The run becomes cancelled immediately. Queued work is released. Work already running stops on a best-effort basis.` |

```bash
# $RUN is a formal run that is still queued
curl -s -X POST "http://127.0.0.1:8765/runs/$RUN/cancel" \
  -H "authorization: Bearer $TOKEN"
# "status": "cancelled", and the attempts are cancelled too
```

---

### UC-18 XCom / attempt log / run history retention

Three worker-only sweeps clean only finished runs (`success` / `failed` / `cancelled`); `queued` / `running` are never touched. Each cutoff is in days and `0` keeps that side forever. `ATTEMPT_XCOM_RETENTION_DAYS` (default 30) deletes expired `attempt_xcom` rows in batches of about 500; `ATTEMPT_LOG_RETENTION_DAYS` (default 30) deletes expired attempt log files; `RUN_HISTORY_RETENTION_DAYS` (default `0`, keeps run history forever) deletes finished runs whose `finished_at` is older than the cutoff in batches of 200 with their `connection_slots`, `attempt_xcom`, `run_node_deps`, `run_input_files`, `schedule_fires`, `attempts`, `runs` rows, `LOG_DIR` directory, and run artifact directory under `OPERATOR_WORKDIR_ROOT/files/{dag_id}/{run_id}`. Runs missing `finished_at` are never selected. Unpublished debug/try-run snapshot versions left with no run reference and no active task pointer are deleted with the expired run. The worker sweeps once at startup and at most once an hour after that; `python -m app.worker --sweep-retention` runs one sweep. A sweep writes one `retention_sweep` audit (all three cutoffs and counts, including `deleted_runs`, `deleted_dag_versions`, `run_dirs_removed`, and `run_history_cutoff`) only when it deletes rows, log files, runs, or orphaned snapshots; removing only empty directories writes none. Empty directories are pruned only below the log root and only when they belong to a finished run: a `queued` / `running` run's empty directory is kept, directories whose run id cannot be parsed or has no DB row are kept, and dag-level directories and the root itself are kept. Audits are not cleaned by this sweep; they follow their own purge policy.

Known trade-offs: after XCom rows expire, a downstream-only Clear of an old run fails with `xcom missing`; after a log file expires, the UI still lists the attempt but the old log opens empty.

| # | Action | Expected |
|---|---|---|
| 1 | Set `ATTEMPT_XCOM_RETENTION_DAYS=30` and `ATTEMPT_LOG_RETENTION_DAYS=30` with `RUN_HISTORY_RETENTION_DAYS=0`. Create a finished run and move its XCom rows and log files to 40 days ago; create another run that has recently finished | After the sweep, the old run's rows and files are gone and the new run's are kept; the old run row stays; one `retention_sweep` audit is written with the cutoffs and counts in `detail` |
| 2 | The same expired data, but the run is `queued` or `running` | Rows and files are kept as they are, with no audit |
| 3 | Set all three retention settings to `0` with even older data | Nothing is cleaned (no rows, log files, or runs), no audit |
| 4 | Run the sweep again after step 1 | 0 rows, 0 files, and no new audit |
| 5 | `python -m app.worker --sweep-retention` | Runs one sweep and exits, same effect as above |
| 6 | Empty a finished run's run directory and sweep | That run directory is deleted; the dag-level directory and the root are kept |
| 7 | Manually create an empty run directory for a `queued` / `running` run, then sweep | The directory is kept as it is |
| 8 | Put a non-run directory under the log root (a non-integer run id, or a run missing from the DB), and one outside the root | The DB-missing / unparseable directory is kept, nothing outside the root is touched, and the root is kept |
| 9 | After the old rows are gone, open that run's XCom panel, or Clear only the downstream | The panel values are empty `{}`; Clear reports `xcom missing: <node>.<key>` (the expected trade-off) |
| 10 | Set `RUN_HISTORY_RETENTION_DAYS=30`. Create a finished run with `finished_at` 40 days ago plus its attempts, connection slots, XCom rows, dependency rows, input files, schedule fires, log directory, and run artifact directory; also keep a recent finished run and an old queued/running run | The old finished run, every child row, its log directory, and its artifact directory are deleted; the recent and queued/running runs and their artifacts stay; the result and `retention_sweep` audit record `deleted_runs`, `run_dirs_removed`, and `run_history_cutoff` |
| 11 | With an expired debug/try-run run, also have an orphaned unpublished snapshot with no remaining run reference and no active task pointer, plus a published or active version and a snapshot still referenced by a recent run | Only the orphaned unpublished snapshot is deleted (`deleted_dag_versions`); active/published versions and referenced snapshots stay |

```bash
cd backend
ATTEMPT_XCOM_RETENTION_DAYS=30 ATTEMPT_LOG_RETENTION_DAYS=30 \
  RUN_HISTORY_RETENTION_DAYS=0 python -m app.worker --sweep-retention
```

---

### UC-19 HTTP operator auth scope

A connection with Basic or Bearer auth sends those credentials only to its own base origin. An absolute request URL must keep the base scheme, host, and port (an explicit default port matches the implicit one); a cross-origin absolute URL fails before any request is sent. A connection without auth may still request another host. Redirects are not followed.

| # | Action | Expected |
|---|---|---|
| 1 | An `http` connection with auth; publish a node whose `path` is the base origin as an absolute URL; trigger it | The attempt succeeds and the request carries the configured `Authorization` header |
| 2 | The same connection; `path` is an absolute URL on another origin (a different host or port); trigger it | The attempt fails with `path must stay on the base origin`; no request reaches the other origin, no `Authorization` header is sent, and neither the log nor the error contains the password or token |
| 3 | An `http` connection without auth; `path` is an absolute URL on another origin; trigger it | The attempt succeeds and no `Authorization` header is sent |
| 4 | A relative path (with or without a leading `/`) on any connection | It joins against `base_url` exactly as before |

---

### UC-20 Email HTML sanitization

The `send_email` node's `body_html` is sanitized before it is stored: only p, br, b, strong, i, em, u, ul, ol, li, a[href], blockquote, code, and pre survive, and links keep only http, https, and mailto. Version and draft payloads sanitize again on read, and the editor sanitizes with DOMPurify before rendering, so a row stored before this rule cannot run script.

| # | Action | Expected |
|---|---|---|
| 1 | Publish a `send_email` node whose `body_html` contains `<script>`, `<img onerror>`, `<svg onload>`, `<style>`, `<iframe>`, and a `javascript:` link; then read `GET /dags/{id}/versions` | The returned `body_html` keeps the formatting (p, b, i, br, ul) and contains no script, img, svg, style, iframe, on* attribute, javascript:, data:, or relative link |
| 2 | Save the same HTML as the canvas draft and read it back | The draft payload is sanitized the same way |
| 3 | A `body_html` row written before this rule (insert the unsafe HTML directly) | `GET /dags/{id}/versions` sanitizes it on read; no raw script reaches the client |
| 4 | Open the design page and focus the email body editor | The editor renders the sanitized HTML; no script runs and no event handler remains |

---

### UC-21 Session absolute and idle expiry

A bearer session expires `SESSION_ABSOLUTE_TTL_HOURS` after login (default 12) and is rejected after `SESSION_IDLE_TIMEOUT_MINUTES` without a request (default 60). Both limits are checked on every authenticated request; the 401 names the reason and never contains the token. Activity refreshes `last_used_at` at most once a minute, and a database upgraded from before these columns rejects its old sessions instead of keeping them forever.

| # | Action | Expected |
|---|---|---|
| 1 | Log in and call `GET /auth/me` | 200; `auth_sessions.expires_at` is about 12 hours after `created_at`, and `last_used_at` is set |
| 2 | With `SESSION_IDLE_TIMEOUT_MINUTES=1`, restart the API, log in, then wait over a minute without any authenticated request and call `GET /auth/me` | 401 with `session idle timeout`; the response contains no bearer token |
| 3 | Inside the idle window, make requests about 30 seconds apart | The session stays valid and `last_used_at` updates at most once a minute |
| 4 | Backdate `expires_at` in PostgreSQL and call `GET /auth/me` | 401 with `session expired` |
| 5 | Log out, then reuse the same token | 401 with `session revoked` |
| 6 | Start the API against a database whose `auth_sessions` table predates these columns | Startup adds `expires_at` and `last_used_at` without dropping the table; every old session is rejected with `session expired`, and a legacy row older than the grace period is purged at that start |
| 7 | Create a session that expired or was revoked 8 days ago, restart the API, then read `auth_sessions` | The row is deleted; a session invalid 1 day ago and every valid session stay |
| 8 | Restart the process twice within 24 hours with due rows | Each process start sweeps once; the 24-hour limit applies only inside one running process, so both starts may delete due rows |

---

### UC-22 PostgreSQL 16 production database

The api and worker run on PostgreSQL 16 from the same `DATABASE_URL`, and an existing database is upgraded in place on startup. The critical sections keep single-writer semantics through a transaction-scoped advisory lock.

| # | Action | Expected |
|---|---|---|
| 1 | An empty PostgreSQL 16 database; start the api and worker | The schema is created, login succeeds, and `GET /health` returns ok |
| 2 | An old PostgreSQL schema without session lifetime columns, `runs.inputs`, or the newer slot kinds; start twice | Both starts succeed; columns and indexes are added in place on the first, the second is a no-op, and existing rows stay |
| 3 | Log in on PostgreSQL, call `GET /auth/me`, wait past the idle timeout, call again | The same 401 reasons (`session idle timeout`), never the token |
| 4 | Let sessions stay invalid past `SESSION_PURGE_GRACE_DAYS`, then restart | The same purge deletes them in batches; valid sessions stay |
| 5 | Two workers claim the same queued run at once | Exactly one claims it; the other sees the queue as empty |
| 6 | Raw UPDATE of an append-only audit row or pinned `runs.inputs` on PostgreSQL | Rejected by the PostgreSQL trigger |
| 7 | Run `docker compose -f docker-compose.live-sql.yml up -d --wait`, then backend pytest with `TEST_POSTGRES_URL` | The full suite passes on PostgreSQL 16; no PostgreSQL-only test is skipped |

---

### UC-23 Login token is usable immediately

Login and service-token exchange commit the session row before the response is sent, so a token returned to the caller is visible on any database connection at once. A failed commit returns 500 and leaves no row.

| # | Action | Expected |
|---|---|---|
| 1 | Log in, then immediately call `GET /auth/me` with the new token from another connection | 200 |
| 2 | Repeat login → immediate `GET /auth/me` 20 times on PostgreSQL | All 20 return 200 |
| 3 | Log in with a wrong password | 401 `invalid credentials`; `auth_sessions` gains no row |
| 4 | Exchange a service account client id/secret, then immediately call `GET /auth/permissions` | 200; the service token row is already committed |

---

### UC-24 SQL statement splitting

`sql_execute` accepts exactly one SQL statement. The scanner respects single-quoted strings (with `''` escapes and PostgreSQL `E'...'` backslash escapes), double-quoted identifiers, `--` line comments, nested `/* */` block comments, and PostgreSQL `$tag$...$tag$` dollar quoting at an identifier boundary (`a$b$c` stays an identifier). A trailing semicolon is allowed; a second top-level statement, an empty or comment-only body, or an unterminated quote/comment is refused. `sql_export` (CSV/XLSX) applies the same scanner to its single result statement; its guard unwraps parentheses, `WITH` CTEs, and `EXPLAIN` options (a following parenthesised statement is still unwrapped) before rejecting a mutation, rejects a CTE body that starts with a write keyword, and accepts a bare `'INSERT'` literal as an expression.

| # | Action | Expected |
|---|---|---|
| 1 | Run `SELECT 'a;b' AS v` | Succeeds; the semicolon inside the string is not a separator |
| 2 | Run `SELECT 1 -- a;b` and `SELECT /* a;b */ 1` | Both succeed |
| 3 | Run `SELECT $$a;b$$ AS v` on PostgreSQL | Succeeds |
| 4 | Run `SELECT 1; SELECT 2` | Fails with `sql_execute accepts a single statement`; the second statement does not run |
| 5 | Run `SELECT 1;` | Succeeds; the trailing semicolon is allowed |
| 6 | Run an empty, whitespace-only, or comment-only SQL body | Fails with `sql is required` |
| 7 | Run an unterminated quote, identifier, block comment, or dollar quote | Fails with a reason naming the unterminated construct |

---

### UC-25 Alembic 0001 → 0012 upgrade on PostgreSQL 16

The Alembic chain is `0001_baseline` → `0002_connection_team_scope` → `0003_dag_active_version` → `0004_dag_failure_alerts` → `0005_variables` → `0006_dag_sla_alerts` → `0007_trigger_task_parent` → `0008_dag_enabled_switch` → `0009_users_admin_drop_mappings` → `0010_service_account_role_id` → `0011_mark_success_metadata` → `0012_simplify_acls`; `init_db` runs `alembic upgrade head` at API/worker startup.

| # | Action | Expected |
|---|---|---|
| 1 | On a fresh PostgreSQL 16 database (`DATABASE_URL` pointing at it), from `backend/` with the venv active, run `alembic upgrade 0001_baseline`, insert one baseline row, then run `alembic upgrade head` and `alembic current` | Upgrades apply `0002`–`0012` in order with no error; `alembic current` prints `0012_simplify_acls (head)`; the inserted row survives |
| 2 | Inspect the schema after step 1 | `variables` exists; `data_sources`, `hosts`, `http_connections`, `smtp_connections` have `team_id`; `dags` has `active_version_id`, failure-alert columns, `sla_seconds` with its minimum check, and `is_enabled` boolean not null default true with index `ix_dags_is_enabled`; `service_accounts` has `role_id`; `runs` has `sla_alerted_at`, `parent_run_id`, `trigger_depth`, `marked_success_by`, and `marked_success_at`; `attempts` has `marked_success_by` and `marked_success_at`; `alembic_version.version_num` is `0012_simplify_acls`, and `folder_acls`/`task_acls` have no `effect` column with one-role-per-subject unique constraints |
| 3 | Run `alembic check` on the upgraded database | Exits 0 (`No new upgrade operations detected`) |
| 4 | Start the API and worker against a fresh database without running `alembic` manually | Startup creates the schema at `0012_simplify_acls`; a second start is a no-op and keeps existing rows |

```bash
cd backend && source .venv/bin/activate
export DATABASE_URL='postgresql+psycopg://orchestrator:<password>@127.0.0.1:5432/<fresh_db>'
alembic upgrade 0001_baseline
alembic upgrade head
alembic current
alembic check
```

---

### UC-26 Production fail-fast and HTTPS Secure cookie

Outside `development`/`dev`/`test`/`local`/`ci`, both the API and worker refuse an empty, `< 32`-character, `dev-secret`, or `change-me` `SECRET_KEY`. The Next.js BFF marks the session cookie `Secure` when the request arrives over HTTPS (`X-Forwarded-Proto: https`).

| # | Action | Expected |
|---|---|---|
| 1 | Start the API with `ENVIRONMENT=production SECRET_KEY=dev-secret` (also try a `< 32`-character key and `change-me`) | Process exits non-zero before serving; error names `Refusing to start with an insecure SECRET_KEY for ENVIRONMENT='production'` and asks for at least 32 characters |
| 2 | Run `python -m app.worker --once` (and the normal worker) with `ENVIRONMENT=production SECRET_KEY=dev-secret` | Exits non-zero with the same refusal before touching the database |
| 3 | Start the API and worker with `ENVIRONMENT=production` and a random `SECRET_KEY` of at least 32 characters | Both start; `/health` is `{"status":"ok"}`; `/system/env` returns `PROD` / `red` (plus `brand_icon_version`) unless overridden |
| 4 | Behind the TLS proxy, `POST /api/auth/login` with valid credentials | Response sets the `session` cookie with `HttpOnly`, `SameSite=Lax`, `Secure`, `Path=/`; over plain HTTP directly to Next.js the cookie is not `Secure` |
| 5 | Inspect the `/api/auth/login` response and send a cross-origin `Origin` | Response has `Cache-Control: private, no-store`; a cross-origin `Origin` is rejected with 403 `cross-origin request rejected` |

---

### UC-27 Metrics auth and Scalar `/api-docs` public whitelist

`GET /metrics` is never public; `/api-docs` renders the bundled Scalar API Reference and never exposes more than the configured public whitelist.

| # | Action | Expected |
|---|---|---|
| 1 | Run `curl -i http://127.0.0.1:8765/metrics` without a token | 401 with `WWW-Authenticate: Bearer` |
| 2 | Call `/metrics` with a non-admin session token, then with a Global Admin session token | Non-admin 403; Global Admin 200 with `text/plain; version=0.0.4; charset=utf-8`, exposing `taskops_db_up`, `taskops_workers_online`, `taskops_runs_active`, `taskops_runs_total`, `taskops_attempts_rescheduled` |
| 3 | Set `METRICS_AUTH_TOKEN` to a random value, restart the API, call `/metrics` with `Authorization: Bearer <value>`, a wrong token, and a Global Admin token | Static token 200; wrong token 401; Global Admin still 200; `/metrics` has `Cache-Control: no-store` |
| 4 | Exchange a service-account client id/secret at `POST /auth/token` and call `/metrics` with that bearer token | 200 (service-account fallback works) |
| 5 | Open `/api-docs` signed out | Scalar page renders; badge shows `Integration API (Public · 8 endpoints)`; no external font or telemetry request is made; Try-it-out targets the same-origin BFF |
| 6 | As anonymous or non-admin, request `/openapi.json?scope=full` (API) or `/api/openapi.json?scope=full` (BFF) | 403 `full API documentation requires a global admin session` |
| 7 | Sign in as Global Admin and open `/api-docs` | Full API view is available and selected by default; switching to Integration API shows only the public whitelist |
| 8 | In Admin → API Docs → API Docs Public Visibility select `GET /system/env`, click Save, then read `/api/openapi.json` signed out | The public schema includes `GET /system/env` immediately without a restart; audit has `api_docs_visibility_changed` |
| 9 | Enable an internal admin operation (for example `GET /admin/settings/scheduler`) in the whitelist and call it anonymously | It appears in docs only; the API call still returns 401/403 |
| 10 | Click `Reset to default (8)` | Public schema returns to the 8 default Integration operations; audit has `api_docs_visibility_reset` |

---

### UC-28 Centralized Variables encryption and LogMasker redaction

Precondition: signed in as Global Admin (or Team Admin for team-scoped rows). Task templates resolve `{{ var.<key> }}` in the order Task-local → Team-scoped → Global; secrets are Fernet-encrypted at rest and masked in logs.

| # | Action | Expected |
|---|---|---|
| 1 | Open `/variables`; create Global plain variable `GREETING=global-hello` and Global secret variable `API_TOKEN=super-secret-123` | Both are listed; the secret row shows `Secret` and never its plaintext |
| 2 | Read back `GET /variables` | Plain row returns `value: "global-hello"`, `is_secret: false`; secret row returns `value: null`, `value_masked: "••••••••"`, `has_value: true` |
| 3 | In PostgreSQL inspect `SELECT value FROM variables WHERE key='API_TOKEN'` and the `variable_created` audit detail | Stored value is ciphertext, not `super-secret-123`; audit detail carries key/scope/is_secret and no value |
| 4 | Create a duplicate key, create a secret with an empty value, and use a Team Admin account on another team's variable | Duplicate 409 `variable key already exists`; empty secret 422 `secret variables require a non-empty value`; out-of-scope write 403 |
| 5 | Publish a bash task that prints `{{ var.GREETING }}` and `{{ var.API_TOKEN }}`, with a task-local variable `GREETING=local-hello`; trigger and let the worker run it | Log shows `local-hello ***`; `super-secret-123` never appears in the log, API responses, or audit |
| 6 | Remove the task-local `GREETING`; run as a Global user, then as a member of a team with Team-scoped `GREETING=team-hello` | Global run prints `global-hello ***`; team member run prints `team-hello ***` (Team wins over Global) |
| 7 | In a `python` node call `taskops.variable("GREETING")`, `taskops.variable("API_TOKEN")`, and `taskops.variable("MISSING", default="fallback")`; also call `taskops.variable("MISSING")` without a default | Prints the resolved values with the secret masked as `***`; missing key with a default prints `fallback`; without a default raises `KeyError` and fails the attempt |
| 8 | Short-secret boundary: create secret `PIN=42`; run bash `echo "{{ var.PIN }}"` alone, then `echo "pin={{ var.PIN }}"` | The alone line is masked to `***`; the embedded `pin=42` is not redacted — values shorter than 4 characters (`_REDACT_MIN = 4`) are masked only when they are the whole trimmed line |

```bash
curl -s -X POST http://127.0.0.1:8765/variables \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"key":"API_TOKEN","value":"super-secret-123","is_secret":true,"description":"example"}'
# 201: {"value":null,"is_secret":true,"has_value":true,"value_masked":"••••••••",...}
```

---

### UC-29 Task-level Failure Alerts and Duration SLA Alerts

Configure one SMTP connection and one HTTP connection visible to the actor (test sink). Alert settings are per task via `PUT /dags/{id}/failure-alerts` or the task's Failure Alerts panel. Alerts are formal-only; SLA warnings reuse the same channels and never cancel the run.

| # | Action | Expected |
|---|---|---|
| 1 | Save `alert_on_failure: true` with email and webhook enabled (valid `smtp_connection_id`, `email_to`, `http_connection_id`, optional `webhook_path`); click `Send Test Alert` (`POST /dags/{id}/failure-alerts/test`) | Test succeeds for both channels; email subject starts `[TaskOps Alert] Test alert for Task` and webhook payload has `event: "test_alert"`; no run is created |
| 2 | Save `alert_on_failure: true` with neither channel enabled; call the test endpoint with no channel enabled | 422 `enable email or webhook alerts when failure alerts are enabled`; test with no channel returns 422 `enable email or webhook alerts before sending a test` |
| 3 | Trigger a formal bash run that fails (`exit 1`) with the worker running; also run a debug failure | Formal failure sends one alert per enabled channel and writes `alert_sent`; debug failure sends nothing and writes no alert audit |
| 4 | Set `alert_on_failure: false` and `sla_seconds: 120` with a channel enabled (failure alerts muted, SLA on) | Save succeeds; UI tag shows `SLA only`; a failed formal run sends no failure alert |
| 5 | Trigger a formal run that stays `running` past `sla_seconds` (including an attempt waiting in a `rescheduled` sensor) and wait for the next worker poll | Exactly one SLA warning per channel; audit `sla_alert_sent`; `runs.sla_alerted_at` is set; the run keeps running (not cancelled) and later polls send no second warning |
| 6 | Try `sla_seconds` values 59, `604800`, and `604801`; try setting a threshold with no channel enabled | 59 → 422; `604800` accepted; `604801` → 422; no channel → 422 `enable email or webhook alerts when an SLA warning threshold is set` |
| 7 | Force an unreachable webhook/SMTP target on a failing formal run | Delivery is best-effort and bounded; audit records `alert_failed` (or `sla_alert_failed`); the run status is unchanged |
| 8 | Turn both off (`alert_on_failure: false`, `sla_seconds: null`) and fail a formal run | No failure alert and no SLA alert; UI tag shows `Off` |

---

### UC-30 Global Scheduler Maintenance (`Pause Scheduler` + `skip_missed_on_resume`)

Global Admins control scheduled fires in Admin → System Health → Scheduler Maintenance Mode (`GET/PUT /admin/settings/scheduler`). Manual triggers and in-flight runs are never paused.

| # | Action | Expected |
|---|---|---|
| 1 | As non-admin call `GET` or `PUT /admin/settings/scheduler` | 403 |
| 2 | As Global Admin pause with `{"paused": true, "reason": "DB upgrade"}` (UI `Pause all schedules`) | 200 `paused: true` with `reason`, `paused_by`, `paused_at`; audit `scheduler_paused` with reason; `GET /auth/me` returns `scheduler_paused.paused: true` with reason and `paused_at` |
| 3 | While paused, call `POST /scheduler/tick` for a due enabled schedule and manually trigger a task | Tick returns `{"created_run_ids": []}` and creates no scheduled run; the manual trigger still returns 201; running runs finish normally |
| 4 | Resume with `{"paused": false, "skip_missed_on_resume": true}` (checkbox `Skip missed schedules on resume` checked) | 200 paused false; enabled schedule cursors move to the resume time, pending unclaimed due fire rows before resume are deleted, audit `scheduler_resumed` has `skip_missed_on_resume: true` and `updated_dag_count`; the next tick does not queue windows missed during the pause |
| 5 | Pause again, let a catch-up-enabled schedule pass its window, then resume with `skip_missed_on_resume: false` (checkbox unchecked) | Cursor is not advanced; the next tick queues the missed run according to the schedule's catch-up rules |

---

### UC-31 Task JSON Export / Import and Clone

Export is credential-free; import and clone only bind connections visible in the acting user's Team Scope and never publish.

| # | Action | Expected |
|---|---|---|
| 1 | On `/tasks` open a task's menu → `Export JSON`, or call `GET /dags/{id}/export` (also `?source=draft` and `?source=version&version_id=<id>`) | Downloads `<slug>.taskops.json` with `schema_version: 1`, `task` metadata, `definition`, and connection references; searching the document finds no password, private key, token, or other credential value |
| 2 | Call `POST /dags/import` with the exported document and `{"dry_run": true}` | 200 preview with `published: false`, `schedule_enabled: false`, `nodes_count`/`edges_count`, matched connections, and `warnings.missing_connections`; no task is created |
| 3 | Import as a user who can see Global + Team A connections but not Team B connections, where the export references a Team B-only connection | 201 Draft task; the Team B reference is cleared and listed in `warnings.missing_connections`; Global/Team A references are rebound by `{kind, name}`; no version is published and `schedule_enabled` is false |
| 4 | Click `Import JSON` on `/tasks`: paste the document, preview, then import | Dialog shows the preview and any missing-connection warnings before creating the Draft task; the new task opens with no published version |
| 5 | Open a task's menu → `Clone` (or `POST /dags/{id}/clone` with `{"name": "...", "source": "active"}` and also `"draft"`) | 201 independent Draft; schedule config copied but disabled and `schedule_cursor` cleared; failure-alert/SLA settings copied; connections outside the actor's Team Scope cleared with warnings; source task unchanged; no version published |
| 6 | Inspect audits for the import and clone | `task_imported` / `task_cloned` record connection counts/warnings plus `published: false` and `schedule_enabled: false` |

---

### UC-32 Version Diff and Run Log Search

| # | Action | Expected |
|---|---|---|
| 1 | Open a task workspace → History → `Compare`, choose two published versions (or `Compare with Active` for the saved draft) | `Compare versions` dialog shows node/edge/field changes with a changed-only toggle, added/removed/modified nodes, and line-level text/JSON diffs |
| 2 | Compare identical versions or an unchanged draft | Dialog shows `No differences` |
| 3 | Compare definitions containing a secret-looking field (for example a password/token value) | Values on secret-looking keys display `[redacted]` and never the raw secret |
| 4 | Open a run with multiple node logs; type a keyword in `Search logs` on `/runs/{id}` or task logs | Case-insensitive matches are highlighted across the displayed node logs with a `current / total` count; Enter/Next and Shift+Enter/Prev cycle matches |
| 5 | Click `Errors only`, then `Next error`; press Escape in the search field | Only lines matching `ERROR`, Python traceback, or `failed with exit code` remain; the count reflects errors and `Next error` jumps between them; Escape clears the query |

---

### UC-33 Self-Service Password Change and Environment Badge

| # | Action | Expected |
|---|---|---|
| 1 | Sign in as a local account (`local` admin or `local_user`), open the header menu → `Change password` | Dialog asks for current, new, and confirm password; client validation requires current, 6–256 characters, new different from current, and confirm matching |
| 2 | Submit a wrong current password repeatedly past `LOGIN_FAILURE_LIMIT` | 400 `Current password is incorrect.`; after the limit, 429 with `Retry-After` and the dialog shows the friendly retry message |
| 3 | Submit a valid change while another session for the same username is active | 200 `{"status":"ok","revoked_other_sessions":n}`; current session stays signed in; the other session is revoked; the old password fails to log in and the new password succeeds; audit `password_changed` records the username and revoked count |
| 4 | Call `POST /auth/change-password` with a service-account token, and with an LDAP session | Service account 403 `Service accounts cannot change passwords here.`; LDAP 403 `Password changes for LDAP accounts must be performed in your identity provider.`; neither account type shows the header Change password action |
| 5 | Set `ENVIRONMENT=uat` on the API (optionally `ENV_BANNER_LABEL=UAT-2`, `ENV_BANNER_TONE=blue`) and restart; call `GET /system/env` signed out and load `/login` | Public response `{environment_label: "UAT", environment_tone: "amber", brand_icon_version: <null or 12-hex custom icon version>}` (label override sanitized, max 24 chars; invalid tone falls back); the badge appears on `/login` and in the console header; the browser title is prefixed `[UAT] ` once per route |
| 6 | Try `ENVIRONMENT=production` → `PROD` red; `staging` → `STAGING` amber; `development` → `DEV` neutral; unknown `qa2` → `QA2` neutral | Each inference matches; `GET /system/env` returns only the resolved sanitized label, tone, and `brand_icon_version` |

### UC-34 Task Master Enable/Disable Switch

Editors and Global Admins toggle a task offline and back online from the task workspace header switch without losing runs, logs, versions, or schedule configuration. Precondition: signed in as Global Admin (or an Editor on the task) and a published task with a saved schedule.

| # | Action | Expected |
|---|---|---|
| 1 | Open a published task with a saved schedule in `/tasks/:id` | Header shows an Enabled switch; clicking it opens the confirmation `Disable this task? Runners won't see it, external API/triggers will be rejected, and schedules will pause.`; confirming sends only `{"is_enabled": false}` to `PATCH /dags/{id}`, keeps saved schedule fields intact, shows a muted `Disabled` badge in the header and Tasks explorer, hides `Next`, and writes `task_disabled` audit; re-enabling sends only `{"is_enabled": true}` and writes `task_enabled` |
| 2 | Open `/tasks`, `/` dashboard, and `GET /dags` as a Runner, Viewer, or Service Account after the task is disabled | The task is absent from all task lists and the dashboard; direct task routes such as `GET /dags/{id}`, `/dags/{id}/versions`, and `/dags/{id}/schedule` return 404 `dag not found` (service accounts 403); `/auth/permissions` omits the task; `/dags` and the dashboard still show it to Editors/Admins with `is_enabled: false` and a `Disabled` badge; historical run-list routes `GET /dags/{id}/runs`, `/dags/{id}/debug-runs`, and `/dags/{id}/dry-runs` remain accessible for holders of `task.view` |
| 3 | As a Runner holding `task.trigger`, a granted Service Account, or through the Integration API, call `POST /dags/{id}/trigger` on the disabled task | 409 with `detail` exactly `Task is disabled.`; a `trigger_rejected` audit has `detail.reason = task_disabled`; `trigger_task` targeted at the disabled task fails cleanly with `Target task is disabled`; no new run is created |
| 4 | As an Editor, open the disabled task and edit, publish, debug, dry-run, and try-run it; open a historical run from `/runs` as a Viewer or Runner | Editing, publishing, debug, dry-run, and try-run still succeed; historical runs stay readable on `/runs`, `/runs/{id}`, and the task run-list routes `/dags/{id}/runs`, `/debug-runs`, and `/dry-runs` for `task.view` holders |
| 5 | Leave a due schedule while disabled and call `POST /scheduler/tick`; then re-enable the task | Disabled ticks create zero runs and zero `schedule_fires`; re-enabling writes `task_enabled`, keeps the saved cron/daily rule, advances `schedule_cursor` to now, deletes pending unclaimed fires, and the next tick after re-enable does not replay missed windows |
| 6 | Export the disabled task, then import it as a new task and clone it | Export `task.is_enabled` is `false`; Import and Clone both create a task with `is_enabled: true`, `published: false`, and `schedule_enabled: false`; the Audit page labels `task_disabled` as `Task disabled` and `task_enabled` as `Task enabled` |
| 7 | Run `alembic upgrade head` from `0007_trigger_task_parent` on PostgreSQL 16 (fresh or with existing rows), then downgrade to `0007` and upgrade again | `dags.is_enabled` exists as boolean not null default true with `ix_dags_is_enabled`; existing tasks stay enabled; downgrade removes only the column/index and keeps rows; re-upgrade restores them |

```bash
curl -s -X PATCH "http://127.0.0.1:8765/dags/$DAG" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"is_enabled": false}'
# 200: is_enabled false, saved schedule fields intact
curl -s -o /tmp/disabled-trigger.json -w '%{http_code}\n' \
  -X POST "http://127.0.0.1:8765/dags/$DAG/trigger" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}'
# 409; detail is Task is disabled.
```

---

## D. Shortest release smoke set (about 20 minutes)

1. A1 → A2 → A3
2. The B4 constant self-check
3. UC-01, the full UC-02 table, UC-03, UC-04, UC-05, UC-06, UC-11, UC-12, UC-13, UC-15
4. Record the result: date / commit SHA / machine / all green or not / failing item numbers
5. Before a Production/UAT release, run the platform checks: UC-09 (23 built-in operators), UC-13 (Admin Branding tab + custom brand icon upload/reset), UC-25 (Alembic 0001 → 0012), UC-26 (production fail-fast + Secure cookie), UC-27 (metrics + `/api-docs`), UC-28 (Variables), UC-29 (Failure/SLA alerts), UC-30 (Pause Scheduler), UC-31 (Task JSON transfer), UC-32 (Version Diff + log search), UC-33 (password change + Environment Badge + `brand_icon_version`), UC-34 (Task Master Enable/Disable Switch)

---

## E. Locked rules and agreed decisions

| Point | Case rule (agreed by Lucas) | Repo-status note |
|---|---|---|
| Roles | The four system roles `Viewer` / `Runner` / `Operator` / `Editor` plus the local emergency admin (15 atomic permissions, including `task.view_dag` and `task.view_node_runs`) | Enforced by the unified model: `user_identities.is_global_admin` + LDAP Allowlist + Teams / Folder & Task ACLs (`role_mappings` dropped in Alembic `0009`) |
| Clear allowed when | **Not** `running` **and not** `queued` | Enforced by `clear_policy.py` |
| Clear cascade | The dialog **defaults to cascading downstream, switchable off** | Default checked, can be unchecked in the UI |
| Clear confirmation text | `I understand there is no automatic rollback, and I confirm.` | `CLEAR_CONFIRM_TEXT` matches |
| Design route | `/tasks/[id]/design` | Matches the repo |
| concurrency | An integer, default `1`. Formal Runs take a slot; debug / try-run / dry-run do not. At the limit: 409 + holder | See UC-06 |
| Active version | Publishing defaults to `set_active: true`; `POST /dags/{id}/versions/{version_id}/activate` switches active; non-editor runners and service accounts are locked to active | See UC-15 |
| Archive | The **active** version returns 400, `The active version cannot be archived.` Switch active first; no unarchive | See UC-15 |
| Unpublished / dry-run | A formal trigger returns 400 and the copy allows edit, debug, dry-run. A dry-run does not execute operators and does not enter formal history | See UC-14 |
| Connection deletion | Any `data_source` / `host` key (including nested, any operator). An unpublished debug snapshot still blocks; archived versions do not | See UC-16 |
| Cancel | Only `queued`\|`running`, and the request goes straight to `cancelled`. `CancelWatch` best-effort stops the process group or interrupts the SQL | See UC-17 |
| API | Session Bearer after login; `/health`, `/system/env`, and the public `/api-docs` subset stay public; `/metrics` is never public | See UC-27; README Exercise |
| Audit | Business writes stay append-only; ordinary writes cannot UPDATE/DELETE. Only an admin can `DELETE /audits/{id}` or `POST /audits/purge` by cutoff. `GET /audits` and `/audits/facets` default to the last 7 days with a 90-day cap; the UI has no `All` preset | Non-admin gets 403. The audit page has the entries. See UC-12 |
| List pages | `GET /runs`, `GET /audits`, `GET /dags/{id}/runs`, `GET /dags/{id}/debug-runs`, and `GET /dags/{id}/dry-runs` take `limit` (default 50, max 200) and `offset` (default 0). The body is `items`, `total`, `limit`, `offset`, `has_more`. Runs and audits are newest id first. | Runs, Audit, and task history show next/prev. `GET /dags` stays a full list. |
| Variables | `{{ var.<key> }}` and `taskops.variable()` resolve Task-local → Team → Global; secrets are Fernet-encrypted and masked by `LogMasker` (`< 4` characters: whole trimmed line only) | See UC-28 |
| Operator docs | Any operator addition or parameter/behaviour change updates `frontend/lib/operatorGuide.ts` (`/operator-guide`) and its tests in the same PR | 23 built-in operators; see UC-09 and ARCHITECTURE-LOCK Operators |
| Alerts | Formal runs only; failure alerts muted + SLA threshold = `SLA only`; `Send Test Alert`; SLA warnings never cancel the run | See UC-29 |
| Scheduler maintenance | `Pause Scheduler` stops scheduled fires only; manual triggers and running runs continue; resume `skip_missed_on_resume: true` skips missed windows | See UC-30 |
| Task master switch | `PATCH /dags/{id}` accepts `is_enabled`; disabled tasks are hidden from non-editors and formal triggers return 409 `Task is disabled.`; historical runs stay readable for `task.view` holders | See UC-34 |
| Brand icon | Global Admin uploads PNG/WebP/JPEG/ICO up to 512 KB or resets in Admin → Branding; `/system/env` exposes the 12-hex `brand_icon_version` | See UC-13 |

*QA · executable release checklist · aligned with `main@19cba2bf` on 2027-01-01*
