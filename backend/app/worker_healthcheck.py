"""Container healthcheck for the worker service.

Docker runs this on every healthcheck interval. It succeeds only when the
database is reachable and some worker refreshed ``worker_heartbeats`` within
``WORKER_STALE_TIMEOUT_SECONDS``. An idle worker that keeps polling therefore
stays healthy, while a crashed or wedged one turns unhealthy and can be
restarted by the orchestrator.
"""

from __future__ import annotations

import os
from datetime import datetime, timezone

from sqlalchemy import create_engine, text


def main() -> int:
    url = os.environ.get("DATABASE_URL", "").strip()
    if not url:
        print("DATABASE_URL is not set")
        return 1
    try:
        timeout = int(os.environ.get("WORKER_STALE_TIMEOUT_SECONDS", "60"))
    except ValueError:
        timeout = 60

    engine = create_engine(url, pool_pre_ping=True)
    try:
        with engine.connect() as connection:
            last_seen = connection.execute(
                text("SELECT max(last_seen_at) FROM worker_heartbeats")
            ).scalar()
    except Exception as exc:  # noqa: BLE001 - any failure means "unhealthy"
        print(f"worker healthcheck could not read the database: {exc}")
        return 1
    finally:
        engine.dispose()

    if last_seen is None:
        print("worker_heartbeats is empty")
        return 1
    if last_seen.tzinfo is None:
        last_seen = last_seen.replace(tzinfo=timezone.utc)
    age = (datetime.now(timezone.utc) - last_seen).total_seconds()
    if age > timeout:
        print(f"newest worker heartbeat is {age:.0f}s old (timeout {timeout}s)")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
