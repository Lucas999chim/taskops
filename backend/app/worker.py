"""Worker loop. Separate process, no Celery.

Each poll claims at most one queued run and moves it to running, then executes
``bash``, ``sql_execute``, ``ssh``, ``python``, and ``timedelta`` attempts in
topological order. A start node succeeds immediately. A graph with no nodes
fails instead of staying running.

The claim lock is ``app.services.job_claim``. It is not the API concurrency
trigger lock: this process does not return 409 and does not write
``trigger_rejected``.
"""

from __future__ import annotations

import logging
import sys
import time

from app.config import get_settings
from app.database import init_db
from app.services.execution import execute_claimed_run
from app.services.job_claim import claim_next_job

logger = logging.getLogger("task_orchestrator.worker")


def poll_once() -> int | None:
    init_db()
    claimed = claim_next_job()
    if claimed is None:
        return None
    execute_claimed_run(claimed)
    return claimed


def run_loop() -> None:
    settings = get_settings()
    logger.info(
        "worker starting (poll=%ss, retry=%ss)",
        settings.worker_poll_interval_seconds,
        settings.worker_retry_seconds,
    )
    while True:
        try:
            claimed = poll_once()
            if claimed is None:
                logger.info("no queued run to claim")
            else:
                logger.info("claimed run %s", claimed)
            time.sleep(settings.worker_poll_interval_seconds)
        except Exception:
            logger.exception("worker loop failed; retrying")
            time.sleep(settings.worker_retry_seconds)


def main(argv: list[str] | None = None) -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    args = sys.argv[1:] if argv is None else argv
    try:
        if "--once" in args:
            claimed = poll_once()
            if claimed is None:
                logger.info("no queued run to claim")
            else:
                logger.info("claimed run %s", claimed)
            return
        run_loop()
    except KeyboardInterrupt:
        logger.info("worker stopped")


if __name__ == "__main__":
    main()
