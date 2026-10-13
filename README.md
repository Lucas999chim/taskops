# task-orchestrator

Skeleton for a JDBC task orchestration platform. It has a FastAPI process, a separate worker process, and a Next.js shell. Business rules are commented on the models and are not implemented.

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

The loop connects to SQLite, runs a claim placeholder that changes no rows, then sleeps. On failure it logs and retries. Stop it with Ctrl+C.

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

## Locked rules (not implemented)

Comments in Chinese sit on the model stubs:

- LDAP + RBAC, four roles, plus one local admin (`LOCAL_ADMIN_USERNAME`). Audit is append-only.
- Run lifecycle: `queued → running → success | failed | cancelled`. Attempt status stays in sync.
- `single_run` takes a transactional lock. A conflict returns 409 with occupancy info.
- Operators: `sql_execute`, `ssh`, `bash`, `timedelta`, `python`.
- Log path: `logs/{dag_id}/{run_id}/{attempt_id}.log`.
- Clear is refused while a run is `running`, cascades downstream by default, and requires the confirm text `我知晓无自动回滚，确认`.
- `pass_output_to_downstream` defaults to false.

## Nginx

`docs/nginx.example.conf` shows a reverse proxy in front of port 8765 and port 43123. The API and the Next.js app do not read that file.
