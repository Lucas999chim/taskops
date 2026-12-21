# TaskOps — release checklist (scaffold)

**English** | [繁體中文](release-checklist.zh-Hant.md)

Repo: https://github.com/Lucas999chim/taskops · `main` · public
Decisions (agreed by Lucas): the role name is `developer`; Clear is allowed **only** when the run is not `running`/`queued`; the dialog **defaults to cascading downstream but can be turned off**; the confirmation text is "I understand there is no automatic rollback, and I confirm." If the repo still says "only refuse running", that comment/implementation is stale; the cases below follow this decision.  
Markers: `✅ runnable today` | `🚧 run once the business wiring is complete (steps already written)`  
New behaviours (concurrency, unpublished / dry-run, archive, connection deletion, Cancel) use English UI and API copy by default; the rest of this scaffold's steps are unchanged.

---

## A. Starting the stack (shared by every UC)

### A1. API ✅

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

### A2. Worker ✅

```bash
cd backend
source .venv/bin/activate
python -m app.worker
```

| Step | Action | Expected |
|---|---|---|
| A2.1 | Start the worker | The log contains `worker starting (poll=2.0s, retry=5.0s)` (the interval follows env) |
| A2.2 | Wait one round (empty queue) | `no queued run to claim` appears |
| A2.3 | Ctrl+C | `worker stopped`, clean exit |

### A3. Frontend ✅

```bash
cd frontend
npm install
cp .env.example .env.local
npm run dev
```

| Step | Action | Expected |
|---|---|---|
| A3.1 | Open http://127.0.0.1:43123/ | Redirects to `/tasks` |
| A3.2 | Inspect `.env.local` | `NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:8765` |

---

## B. Scaffold structure smoke ✅

| # | Action | Expected |
|---|---|---|
| B1 | Confirm the directories | The root has `backend/` `frontend/` `docs/nginx.example.conf` `README.md` |
| B2 | `ls backend/app/models/` | Contains `run.py` `attempt.py` `dag.py` `dag_version.py` `role_mapping.py` `audit.py` `data_source.py` `host.py` |
| B3 | `ls frontend/app/(console)/` | Contains `tasks` `runs` `connections` `audit` `admin` |
| B4 | Constant self-check (in `backend/` + venv) | See the command below |

```bash
cd backend && source .venv/bin/activate
python - <<'PY'
from app.models import (
    CLEAR_CONFIRM_TEXT, OPERATORS, DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM,
    LOG_PATH_TEMPLATE, RoleName, RunStatus,
)
from app.config import get_settings
s = get_settings()
assert CLEAR_CONFIRM_TEXT == "I understand there is no automatic rollback, and I confirm."
assert OPERATORS == ("sql_execute", "ssh", "bash", "timedelta", "python", "python_branch", "branch", "sql_export", "http", "sftp", "sftp_sensor", "send_email")
assert DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM is False
assert LOG_PATH_TEMPLATE == "logs/{dag_id}/{run_id}/{attempt_id}.log"
assert {r.value for r in RoleName} == {"admin", "developer", "operator", "viewer"}
assert {r.value for r in RunStatus} == {"queued", "running", "success", "failed", "cancelled"}
assert s.local_admin_username == "admin"
assert s.api_port == 8765
print("OK", CLEAR_CONFIRM_TEXT, OPERATORS, s.local_admin_username)
PY
```

Expected: it prints `OK ...` with no AssertionError.

---

## C. Executable steps for UC-01 to UC-18

### UC-01 Three-piece startup and health check ✅

Precondition: none.

| # | Action | Expected |
|---|---|---|
| 1 | Start the API per A1 | `/health` = `{"status":"ok"}` |
| 2 | Start the worker per A2 | `no queued run to claim` appears |
| 3 | Start the frontend per A3 | `/` → `/tasks` |
| 4 | Open http://127.0.0.1:43123/admin in a browser | The in-page API probe succeeds (green/success Alert containing the `/health` response) |
| 5 | Stop the API, then refresh `/admin` | HealthProbe turns into a failure notice (start the API again to recover) |

Pass criteria: 1–4 all pass; 5 is optional.

---

### UC-02 Route shell reachable ✅

Precondition: the frontend is running (the API is optional).

| # | Open URL | Expected |
|---|---|---|
| 1 | `/login` | Title "Login"; username/password form; a note that LDAP + local admin are not wired yet |
| 2 | `/tasks` | Title "Tasks"; a stub saying the scaffold is not ready; the "New task" button is **disabled**; empty table "No tasks"; a link "Open design canvas placeholder" |
| 3 | `/tasks/demo/design` | The title contains `Design · demo`; an operator roster hint; an empty React Flow; a canvas Panel "Canvas placeholder, operators not implemented yet" |
| 4 | `/runs` | Title "Runs"; the state-machine copy; a link "Open run detail placeholder"; empty table "No runs" |
| 5 | `/runs/demo` | Title `Run demo`; the Clear warning; the **Clear button is disabled**; the log path template is shown |
| 6 | `/connections` | Tabs "Data sources" and "Hosts"; both tables empty |
| 7 | `/audit` | See UC-12. admin sees "Delete" and "Purge earlier records"; non-admin sees no delete entry |
| 8 | `/admin` | A four-row role table `admin/developer/operator/viewer`; an API HealthProbe |
| 9 | Click Tasks / Runs / Connections / Audit / Admin in the sidebar in order | The URL and the highlight agree (`AppShell.tsx`) |

Shortcuts: on `/tasks`, "Open design canvas placeholder" → `/tasks/demo/design`; on `/runs`, "Open run detail placeholder" → `/runs/demo`.

---

### UC-03 Designer placeholder and default pass-output copy ✅

| # | Action | Expected |
|---|---|---|
| 1 | Open `/tasks/demo/design` | The canvas renders with no nodes |
| 2 | Try to drag a node from the empty canvas | No node can be dragged (`nodesDraggable=false`) |
| 3 | Read the in-page Alert | It says `pass_output_to_downstream` is **false by default** |
| 4 | Read the PageHeader description | It lists five operators: `sql_execute` `ssh` `bash` `timedelta` `python` |

🚧 Follow-up checks (after wiring): drag each of the five node types from the palette; a new node's field defaults to false; the canvas can be saved to `DagVersion.definition`.

---

### UC-04 Role enum and local admin configuration ✅ / 🚧

**Today (model + UI copy)**

| # | Action | Expected |
|---|---|---|
| 1 | Run the B4 constant self-check | `RoleName` has exactly four values, includes `developer`, and has no `editor` |
| 2 | Open the `/admin` role table | Four rows matching the above; a note that role names are locked and cannot be added |
| 3 | Read `backend/.env.example` | Contains `LOCAL_ADMIN_USERNAME=admin`; **no password field** |
| 4 | Read the stub | The local admin comes from env and is not in the role mapping table |

**🚧 After wiring**

| # | Action | Expected |
|---|---|---|
| 5 | Sign in as viewer / operator / developer / admin in turn | Capabilities match the matrix (see the old outline §UC-04); viewer cannot trigger a Run; only admin can change `/admin` |
| 6 | Try to create a second local emergency admin through the UI | It fails |

---

### UC-05 Login shell ✅ / 🚧

| # | Action | Expected |
|---|---|---|
| 1 | Open `/login` | Username, password, and a primary "Login" button |
| 2 | Fill anything and click "Login" | Top info: login is not wired yet; the main path is LDAP, with one local admin |
| 3 | Click "Back to task list" | Lands on `/tasks` (**no auth gate yet**) |
| 4 | Click "Login" in the header | Lands on `/login` |

🚧 After wiring: correct credentials enter the console; wrong credentials stay on the login page; after logout a direct business API call → 401; an anonymous visit to `/tasks` etc. → redirect to `/login`.

---

### UC-06 Trigger a Run + concurrency 409 ✅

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

### UC-07 Run / Attempt state machine 🚧

Today:

| # | Action | Expected |
|---|---|---|
| 1 | The five `RunStatus` values in B4 | `queued running success failed cancelled` |
| 2 | The copy on `/runs` and `/runs/demo` | The lifecycle matches the above; it states that Attempt and Run stay in sync |

After wiring:

| # | Action | Expected |
|---|---|---|
| 3 | Trigger → the worker claims | `queued → running` |
| 4 | Finish successfully | → `success`; the Attempt matches |
| 5 | Fail, or cancel per UC-17 | A failure is `failed`. cancel goes only from `queued` or `running` straight to `cancelled` |
| 6 | An illegal jump (e.g. `success → running`, or completing a `queued` run as success) | The API returns 400, `detail.message` is `invalid transition`, and both Run and Attempt keep their status |

---

### UC-08 Worker claims ✅ empty loop / 🚧 real claiming

| # | Action | Expected |
|---|---|---|
| 1 | Start one `python -m app.worker` | The loop runs normally, see UC-01 |
| 2 | Start a second worker in another terminal | Both connect to the DB and both print `no queued run to claim`; **neither changes a row** |
| 3 | Read the module header comment of `worker.py` | It states the claim lock is not the API `concurrency` lock: the worker does not return 409 and does not write `trigger_rejected` |

🚧 After wiring: queue one `queued` Attempt; run two workers; only one moves it to `running`; the other process does not double-execute.

---

### UC-09 Five operators + log path ✅ constants / 🚧 execution (this cut first does bash + sql_execute)

The executable Cancel steps are in UC-17. This table keeps only operators and logs.

| # | Action | Expected |
|---|---|---|
| 1 | B4: `OPERATORS` | Contains `branch` |
| 2 | The `/tasks/demo/design` copy | Names the five operators |
| 3 | The `/runs/demo` log section | Shows `logs/{dag_id}/{run_id}/{attempt_id}.log` |
| 4 | `echo $PWD` in backend, inspect `LOG_DIR` | Defaults to `backend/logs` relative (the file may not exist during the scaffold period) |

🚧 **This cut (bash + sql_execute) after wiring**:

| # | Action | Expected |
|---|---|---|
| 5 | A linear two-node graph, both `bash` (e.g. `echo a` → `echo b`), trigger + worker | Executes in topological order; both Attempts success; Run success; both logs land on the template path |
| 6 | `sql_execute` pointing at a test DataSource with valid SQL | Attempt/Run success; the log has no plaintext password |
| 7 | `sql_execute` with deliberately wrong SQL or a broken connection | Attempt/Run failed; neither the log nor the API response has a plaintext secret |
| 8 | Upstream bash fails (exit 1) + a downstream bash | The downstream does not run to success; the Run fails |
| 9 | `ssh` / `python` / `timedelta` | This table does not test the success path. The repo executes them; that is not an "explicit failure" |
| 10 | Cancel a long-running `bash` or `sql_execute` | See UC-17. That request already leaves the run `cancelled`; the worker best-effort stops the process group or interrupts the SQL |
| 11 | `GET` a DataSource/Connection list or detail | **No** plaintext password, no decrypted secret field for the frontend |
| 12 | Re-run after Clear | Old Attempts stay read-only and unchanged; the new Attempt executes and writes a new log |

Out of declaration: LDAP; this table does not treat the `ssh`/`python`/`timedelta` success paths as must-test. Cancel's process group and SQL interrupt are in UC-17.

---

### UC-10 pass_output_to_downstream ✅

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

### UC-11 Clear ✅ copy shell / 🚧 behaviour

**Agreed rule**: `running` **or** `queued` → Clear is refused; any other status can be cleared; the dialog defaults to checking "cascade downstream" but it can be turned off; the confirmation input must equal `CLEAR_CONFIRM_TEXT`.

| # | Action | Expected |
|---|---|---|
| 1 | B4 | `CLEAR_CONFIRM_TEXT == "I understand there is no automatic rollback, and I confirm."` |
| 2 | Open `/runs/demo` | Clear-related hints and a disabled button (the scaffold copy may still mention only running — recorded as copy debt; the implementation must refuse queued) |
| 3 | Inspect the Clear button | **disabled** (scaffold) |

🚧 After wiring (follow the decision, not the old "only running" comment):

| # | Action | Expected |
|---|---|---|
| 4 | Clear a `running` Run | Refused |
| 5 | Clear a `queued` Run | **Refused** (per the decision; if the repo comment is stale, open an issue/PR to fix the comment and the implementation) |
| 6 | Clear a `success`/`failed`/`cancelled` Run with the confirmation text **off by one character** | Refused |
| 7 | The confirmation text is exactly right and cascade stays checked | This Run and its downstream are cleared |
| 8 | The confirmation text is right and cascade is **unchecked** | Only this Run is cleared; the downstream is kept |
| 9 | Open the dialog, then click cancel | The data is still there |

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

---

### UC-13 Admin ✅ shell / 🚧 authorization

| # | Action | Expected |
|---|---|---|
| 1 | `/admin` | Four-role table + local admin note + HealthProbe |
| 2 | The sidebar "Admin" is reachable (no role gate yet) | The page opens |

🚧: non-admin → the frontend hides the entry and the API returns 403; admin / the local `LOCAL_ADMIN_USERNAME` can enter; a second local emergency account cannot be created through the UI.

---

### UC-14 Unpublished copy and dry-run ✅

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

### UC-15 Archiving the latest version ✅

`POST /dags/{id}/versions/{version_id}/archive` archives a published version and the row stays. `GET /dags/{id}/versions` includes archived rows. The latest published, unarchived version returns 400. Archiving the same old id again stays archived. There is no unarchive.

| # | Action | Expected |
|---|---|---|
| 1 | Publish only v1. `POST .../versions/{v1}/archive` | 400. `detail` is exactly `The latest version cannot be archived.` `GET /dags/{id}/versions` still has only v1 with `archived` false |
| 2 | Publish v2 and v3. Archive v3 | The same 400. All three versions are still listed |
| 3 | Archive v1, then v2 | Both 200 with `archived` true. Archiving v3 is still 400. `GET .../versions` still has v1, v2, v3, with v1 and v2 `archived` true and v3 false |
| 4 | `POST .../archive` on the already-archived v1 | 200 and still archived. `POST .../versions/{v1}/unarchive` is 404. There is no unarchive |
| 5 | `POST /dags/{id}/debug` writes an unpublished snapshot; archive the current latest published version; then archive the snapshot id | The latest published version is still 400 with the same latest message. The snapshot is 400 with detail `This version is not published and cannot be run formally. You can debug or dry-run it.` |
| 6 | Open the design page version table | The newest row is the English `Latest` with no Archive. An older row has Archive. The confirmation copy states that archive cannot be undone |
| 7 | After archiving an old version, check the design page version table, the Debug target, and the version menu for a Run on the task page | The archived row is still listed, greyed out and marked `Archived`, with no Archive and not selectable for debug, dry-run, try, or a formal Run. Existing Runs of that version still open |

```bash
# $DAG already has a unique task name. After publishing v1 and v2 in order:
curl -s -o /tmp/archive-latest.json -w '%{http_code}\n' \
  -X POST "http://127.0.0.1:8765/dags/$DAG/versions/$LATEST/archive" \
  -H "authorization: Bearer $TOKEN"
# Only one version exists, or $LATEST is the current highest published version: 400
# The latest version cannot be archived.
```

---

### UC-16 Reference scan when deleting a connection ✅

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

### UC-17 Cancel: straight to cancelled ✅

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

### UC-18 XCom / attempt log / run history retention ✅

Three worker-only sweeps clean only finished runs (`success` / `failed` / `cancelled`); `queued` / `running` are never touched. Each cutoff is in days and `0` keeps that side forever. `ATTEMPT_XCOM_RETENTION_DAYS` (default 30) deletes expired `attempt_xcom` rows in batches of about 500; `ATTEMPT_LOG_RETENTION_DAYS` (default 30) deletes expired attempt log files; `RUN_HISTORY_RETENTION_DAYS` (default `0`, keeps run history forever) deletes finished runs whose `finished_at` is older than the cutoff in batches of 200 with their `connection_slots`, `attempt_xcom`, `run_node_deps`, `run_input_files`, `schedule_fires`, `attempts`, `runs` rows and `LOG_DIR` directory. Runs missing `finished_at` are never selected. Unpublished debug/try-run snapshot versions left with no run reference and no active task pointer are deleted with the expired run. The worker sweeps once at startup and at most once an hour after that; `python -m app.worker --sweep-retention` runs one sweep. A sweep writes one `retention_sweep` audit (all three cutoffs and counts, including `deleted_runs`, `deleted_dag_versions`, and `run_history_cutoff`) only when it deletes rows, log files, runs, or orphaned snapshots; removing only empty directories writes none. Empty directories are pruned only below the log root and only when they belong to a finished run: a `queued` / `running` run's empty directory is kept, directories whose run id cannot be parsed or has no DB row are kept, and dag-level directories and the root itself are kept. Audits are not cleaned by this sweep; they follow their own purge policy.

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
| 10 | Set `RUN_HISTORY_RETENTION_DAYS=30`. Create a finished run with `finished_at` 40 days ago plus its attempts, connection slots, XCom rows, dependency rows, input files, schedule fires, and log directory; also keep a recent finished run and an old queued/running run | The old finished run, every child row, and its log directory are deleted; the recent and queued/running runs stay; the result and `retention_sweep` audit record `deleted_runs` and `run_history_cutoff` |
| 11 | With an expired debug/try-run run, also have an orphaned unpublished snapshot with no remaining run reference and no active task pointer, plus a published or active version and a snapshot still referenced by a recent run | Only the orphaned unpublished snapshot is deleted (`deleted_dag_versions`); active/published versions and referenced snapshots stay |

```bash
cd backend
ATTEMPT_XCOM_RETENTION_DAYS=30 ATTEMPT_LOG_RETENTION_DAYS=30 \
  RUN_HISTORY_RETENTION_DAYS=0 python -m app.worker --sweep-retention
```

---

### UC-19 HTTP operator auth scope ✅

A connection with Basic or Bearer auth sends those credentials only to its own base origin. An absolute request URL must keep the base scheme, host, and port (an explicit default port matches the implicit one); a cross-origin absolute URL fails before any request is sent. A connection without auth may still request another host. Redirects are not followed.

| # | Action | Expected |
|---|---|---|
| 1 | An `http` connection with auth; publish a node whose `path` is the base origin as an absolute URL; trigger it | The attempt succeeds and the request carries the configured `Authorization` header |
| 2 | The same connection; `path` is an absolute URL on another origin (a different host or port); trigger it | The attempt fails with `path must stay on the base origin`; no request reaches the other origin, no `Authorization` header is sent, and neither the log nor the error contains the password or token |
| 3 | An `http` connection without auth; `path` is an absolute URL on another origin; trigger it | The attempt succeeds and no `Authorization` header is sent |
| 4 | A relative path (with or without a leading `/`) on any connection | It joins against `base_url` exactly as before |

---

### UC-20 Email HTML sanitization ✅

The `send_email` node's `body_html` is sanitized before it is stored: only p, br, b, strong, i, em, u, ul, ol, li, a[href], blockquote, code, and pre survive, and links keep only http, https, and mailto. Version and draft payloads sanitize again on read, and the editor sanitizes with DOMPurify before rendering, so a row stored before this rule cannot run script.

| # | Action | Expected |
|---|---|---|
| 1 | Publish a `send_email` node whose `body_html` contains `<script>`, `<img onerror>`, `<svg onload>`, `<style>`, `<iframe>`, and a `javascript:` link; then read `GET /dags/{id}/versions` | The returned `body_html` keeps the formatting (p, b, i, br, ul) and contains no script, img, svg, style, iframe, on* attribute, javascript:, data:, or relative link |
| 2 | Save the same HTML as the canvas draft and read it back | The draft payload is sanitized the same way |
| 3 | A `body_html` row written before this rule (insert the unsafe HTML directly) | `GET /dags/{id}/versions` sanitizes it on read; no raw script reaches the client |
| 4 | Open the design page and focus the email body editor | The editor renders the sanitized HTML; no script runs and no event handler remains |

---

### UC-21 Session absolute and idle expiry ✅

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

### UC-22 PostgreSQL 16 production database ✅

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

### UC-23 Login token is usable immediately ✅

Login and service-token exchange commit the session row before the response is sent, so a token returned to the caller is visible on any database connection at once. A failed commit returns 500 and leaves no row.

| # | Action | Expected |
|---|---|---|
| 1 | Log in, then immediately call `GET /auth/me` with the new token from another connection | 200 |
| 2 | Repeat login → immediate `GET /auth/me` 20 times on PostgreSQL | All 20 return 200 |
| 3 | Log in with a wrong password | 401 `invalid credentials`; `auth_sessions` gains no row |
| 4 | Exchange a service account client id/secret, then immediately call `GET /auth/permissions` | 200; the service token row is already committed |

---

### UC-24 SQL statement splitting ✅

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

## D. Today's shortest passing set (about 15 minutes)

1. A1 → A2 → A3  
2. The B4 constant self-check  
3. UC-01, the full UC-02 table, UC-03, UC-05.1–4, UC-04.1–4, UC-11.1–3, UC-12, UC-13.1  
4. Record the result: date / machine / all green or not / failing item numbers  
5. Note whether the scaffold's Clear copy still mentions only running (copy debt; it does not block today's smoke)  
6. APIs already implemented: UC-06, UC-14, UC-15, UC-16, UC-17 (need `$TOKEN`)

After the business PRs land, continue ticking the 🚧 rows of each UC; the Clear implementation must refuse `queued`.

---

## E. Agreed rules (against the scaffold comments)

| Point | Case rule (agreed by Lucas) | Repo-status note |
|---|---|---|
| Roles | `viewer` / `operator` / `developer` / `admin` + the local emergency admin | Already matches the repo |
| Clear allowed when | **Not** `running` **and not** `queued` | If a comment/UI still says "only refuse running", the coder must change it to refuse `queued` too |
| Clear cascade | The dialog **defaults to cascading downstream, switchable off** | Default checked, can be unchecked in the implementation |
| Clear confirmation text | `I understand there is no automatic rollback, and I confirm.` | The `CLEAR_CONFIRM_TEXT` constant already matches |
| Design route | `/tasks/[id]/design` | Already matches the repo |
| concurrency | An integer, default `1`. Formal Runs take a slot; debug / try-run / dry-run do not. At the limit: 409 + holder | See UC-06 |
| Unpublished / dry-run | A formal trigger returns 400 and the copy allows edit, debug, dry-run. A dry-run does not execute operators and does not enter formal history | See UC-14 |
| Archive | The latest published version returns 400, `The latest version cannot be archived.` No unarchive | See UC-15 |
| Connection deletion | Any `data_source` / `host` key (including nested, any operator). An unpublished debug snapshot still blocks; archived versions do not | See UC-16 |
| Cancel | Only `queued`\|`running`, and the request goes straight to `cancelled`. `CancelWatch` best-effort stops the process group or interrupts the SQL | See UC-17 |
| API | The paths above are implemented; `/health` stays public | Send Bearer after login. See the README Exercise |
| Audit | Business writes stay append-only; ordinary writes cannot UPDATE/DELETE. Only an admin can `DELETE /audits/{id}` or `POST /audits/purge` by cutoff | Non-admin gets 403. The audit page has the entries. See UC-12 |
| List pages | `GET /runs`, `GET /audits`, `GET /dags/{id}/runs`, `GET /dags/{id}/debug-runs`, and `GET /dags/{id}/dry-runs` take `limit` (default 50, max 200) and `offset` (default 0). The body is `items`, `total`, `limit`, `offset`, `has_more`. Runs and audits are newest id first. | Runs, Audit, and task history show next/prev. `GET /dags` stays a full list. |

*QA · executable release checklist · aligned with the README and the frontend shell copy*
