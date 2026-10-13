# task-orchestrator

Skeleton for a JDBC task orchestration platform. It has a FastAPI process, a separate worker process, and a Next.js shell.

This slice executes Clear on an existing run. LDAP, the React Flow canvas, and operator execution are still stubs.

SQLite is the database. There is no Celery.

## Layout

- `backend/` — FastAPI, SQLAlchemy models, worker loop
- `frontend/` — Next.js, Ant Design, React Flow placeholder
- `docs/nginx.example.conf` — optional reverse-proxy example, not used by the apps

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

A relative `DATABASE_URL` such as `sqlite:///./data/task_orchestrator.db` is resolved against the `backend/` directory. Copying `.env.example` is optional; the defaults match that file.

## Worker

In another shell, from `backend/` with the same virtualenv active:

```bash
python -m app.worker
```

Each poll claims at most one `queued` run and moves that run and its attempt to `running`. It then sleeps. On failure it logs and retries. Stop it with Ctrl+C.

That claim is the worker job-claim lock. It is not the API `single_run` lock: the worker does not return 409 and does not write `trigger_rejected`. Operators are not implemented, so a claimed run stays `running` until `POST /runs/{id}/complete` or `POST /runs/{id}/cancel`.

Claim once and exit:

```bash
python -m app.worker --once
```

## Frontend

From `frontend/`:

```bash
npm install
cp .env.example .env.local
npm run dev
```

The dev server listens on [http://127.0.0.1:43123](http://127.0.0.1:43123). `/` redirects to `/tasks`.

`frontend/next.config.ts` allows the `127.0.0.1` dev origin. Without that, Next.js blocks hot reload for that host and the page stays on the server-rendered shell. Add any other hostname you use to `allowedDevOrigins`.

| Path | Page |
| --- | --- |
| `/login` | Login stub |
| `/tasks` | Task list stub |
| `/tasks/[id]/design` | Empty React Flow canvas |
| `/runs` | Run list stub |
| `/runs/[id]` | Run detail stub |
| `/connections` | Data sources and hosts |
| `/audit` | Append-only audit stub |
| `/admin` | Role notes and API health probe |

## Run slice

State changes go through `transition_run`. A run and its attempts always share one status.

```text
queued → running → success | failed | cancelled
queued → cancelled
```

Success and failure are only reachable from `running`. Cancel from `queued` releases a `single_run` occupancy that the worker has not claimed yet.

`POST /dags/{id}/trigger` takes a SQLite `BEGIN IMMEDIATE` transaction. When `single_run` is true and a `queued` or `running` run already exists, the handler commits an append-only audit row `trigger_rejected` and responds `409`:

```json
{
  "detail": {
    "message": "single_run conflict",
    "holder": {"run_id": 1, "status": "queued", "triggered_by": "ada"}
  }
}
```

Roles stay four values: `viewer`, `operator`, `developer`, and `admin`. The name `developer` replaces the former `editor`. LDAP login is not implemented. There is still one local admin (`LOCAL_ADMIN_USERNAME`) outside that list.

Audit rows are insert-only. ORM events and SQLite triggers reject `UPDATE` and `DELETE`.

`pass_output_to_downstream` still defaults to false. Clear does not read it and does not run operators.

Clear is refused while status is `queued` or `running`. The dialog defaults to cascading downstream, and that choice can be turned off. The confirm text must be exactly `我知晓无自动回滚，确认`.

`POST /runs/{id}/clear` keeps the same `run_id`. It marks every current attempt read-only, appends new `queued` attempts, and reopens the run to `queued` so the worker claim lock can take it. `transition_run` still cannot move a terminal status back to `queued`. Old attempts keep the status they had; ORM events and a SQLite trigger reject later updates. The audit action is `clear`. A refused clear commits `clear_rejected` and leaves the run unchanged.

The cascade walks `nodes[].id` and edge `source` / `target` on that run's dag version. With the switch on (the default), the start node and every topological descendant are re-attempted. The switch off re-attempts only the start. Omit `node_id` and the start is every root. A cycle, a missing endpoint, or a graph with nodes but no root rejects the whole clear.

## Exercise

From `backend/` with the virtualenv active:

```bash
pytest
python scripts/exercise_single_run.py
python scripts/exercise_clear.py
```

`exercise_single_run.py` prints the happy path and the 409 conflict against a temporary database. `exercise_clear.py` prints a cascaded clear, a confirm-text refusal, a queued refusal, and a cycle that rejects the whole clear.

Against a live API on port 8765, with an empty database so the first dag and run are id 1:

```bash
curl -s -X POST http://127.0.0.1:8765/dags \
  -H 'content-type: application/json' \
  -d '{"name":"demo","single_run":true}'

curl -s -X POST http://127.0.0.1:8765/dags/1/versions \
  -H 'content-type: application/json' \
  -d '{"definition":{"nodes":[],"edges":[]}}'

curl -s -X POST http://127.0.0.1:8765/dags/1/trigger \
  -H 'content-type: application/json' \
  -d '{"triggered_by":"ada"}'

curl -s -o /tmp/conflict.json -w '%{http_code}\n' \
  -X POST http://127.0.0.1:8765/dags/1/trigger \
  -H 'content-type: application/json' \
  -d '{"triggered_by":"grace"}'
```

The second trigger prints `409`. `/tmp/conflict.json` has the holder. Then:

```bash
python -m app.worker --once
curl -s -X POST http://127.0.0.1:8765/runs/1/complete \
  -H 'content-type: application/json' \
  -d '{"status":"success"}'
curl -s http://127.0.0.1:8765/audits
```

The worker moves run 1 to `running`. Complete moves it to `success`. A later trigger is accepted. `GET /audits` includes `trigger_rejected` from the conflict. There is no update or delete route for audits.

Clear that finished run, cascading downstream by default:

```bash
curl -s -X POST http://127.0.0.1:8765/runs/1/clear \
  -H 'content-type: application/json' \
  -d '{"confirm_text":"我知晓无自动回滚，确认","cascade":true}'
```

The response keeps run id 1 and moves it back to `queued`. With the empty version above, the original attempt stays read-only at `success` and a new queued attempt is appended on the same run. A version that has nodes re-attempts those nodes in topological order; `{"cascade":false}` re-attempts only the roots. A version whose edges cycle responds `400` with `downstream_traversal_failed`, writes `clear_rejected`, and does not change the run.

## Still stubbed

- LDAP and login. The four roles stay `viewer`, `operator`, `developer`, and `admin`, plus `LOCAL_ADMIN_USERNAME`.
- React Flow canvas editing.
- Operators: `sql_execute`, `ssh`, `bash`, `timedelta`, `python`.
- Log files. The attempt stores `logs/{dag_id}/{run_id}/{attempt_id}.log` and does not create that file.

## Nginx

`docs/nginx.example.conf` shows a reverse proxy in front of port 8765 and port 43123. The API and the Next.js app do not read that file.
