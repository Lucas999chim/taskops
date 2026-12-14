"""Container healthcheck for the worker service.

Docker runs this on every healthcheck interval in its own short-lived process.
It succeeds only when the database is reachable and **this host** refreshed
``worker_heartbeats`` within ``WORKER_STALE_TIMEOUT_SECONDS``.

The read is scoped to the hostname because one live replica must never mask a
dead one. The worker writes ``<host>:<pid>`` rows; this process has a different
pid, so it accepts the legacy plain ``<host>`` row and every ``<host>:*`` row
and uses the newest. ``WORKER_HOSTNAME`` overrides the host for deployments
where the healthcheck runs in a different namespace than the worker.
"""

from __future__ import annotations

import os
from datetime import datetime, timezone

from sqlalchemy import create_engine, text

from app.services.heartbeat import current_hostname

# LIKE escape character. Hostnames may contain underscores; percent is
# unusual but still escaped so a host can never match a sibling.
_LIKE_ESCAPE = "!"


def _like_prefix(host: str) -> str:
    """Return ``<escaped host>:%`` for a literal prefix match."""
    escaped = (
        host.replace(_LIKE_ESCAPE, _LIKE_ESCAPE * 2)
        .replace("%", _LIKE_ESCAPE + "%")
        .replace("_", _LIKE_ESCAPE + "_")
    )
    return f"{escaped}:%"


def main() -> int:
    url = os.environ.get("DATABASE_URL", "").strip()
    if not url:
        print("DATABASE_URL is not set")
        return 1
    try:
        timeout = int(os.environ.get("WORKER_STALE_TIMEOUT_SECONDS", "60"))
    except ValueError:
        timeout = 60

    host = current_hostname()
    engine = create_engine(url, pool_pre_ping=True)
    try:
        with engine.connect() as connection:
            last_seen = connection.execute(
                text(
                    "SELECT max(last_seen_at) FROM worker_heartbeats "
                    "WHERE worker_id = :host "
                    "OR worker_id LIKE :prefix ESCAPE '!'"
                ),
                {"host": host, "prefix": _like_prefix(host)},
            ).scalar()
            global_last_seen = None
            if last_seen is None:
                # Distinguish an empty table from a live sibling host so the
                # operator sees why this replica is unhealthy.
                global_last_seen = connection.execute(
                    text("SELECT max(last_seen_at) FROM worker_heartbeats")
                ).scalar()
    except Exception as exc:  # noqa: BLE001 - any failure means "unhealthy"
        print(f"worker healthcheck could not read the database: {exc}")
        return 1
    finally:
        engine.dispose()

    if last_seen is None:
        if global_last_seen is None:
            print("worker_heartbeats is empty")
        else:
            print(
                f"no worker heartbeat for host {host!r}; "
                "only a sibling host has one"
            )
        return 1
    if last_seen.tzinfo is None:
        last_seen = last_seen.replace(tzinfo=timezone.utc)
    age = (datetime.now(timezone.utc) - last_seen).total_seconds()
    if age > timeout:
        print(
            f"worker heartbeat for host {host!r} is {age:.0f}s old "
            f"(timeout {timeout}s)"
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
