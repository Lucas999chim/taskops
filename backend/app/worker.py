"""Worker loop. Separate process, no Celery.

Each poll claims at most one queued run and moves it to running, then executes
``bash``, ``sql_execute``, ``ssh``, ``python``, ``timedelta``, and ``branch``
attempts in topological order. A branch node runs only the outgoing edge
labeled ``true`` or ``false`` that matches its comparison. A start node
succeeds immediately. A graph with no nodes fails instead of staying running.

The claim lock is ``app.services.job_claim``. It is not the API concurrency
trigger lock: this process does not return 409 and does not write
``trigger_rejected``.

Each poll also ticks published task schedules. A due fire queues one formal
run and is not a debug run or a dry-run. The tick is idempotent for a fire
that was already queued. There is no Celery scheduler.

Each poll also recovers running runs whose heartbeat is older than the
configured timeout. Those runs are marked failed; there is no automatic
requeue, so a node that already succeeded is not run again. Use Clear to pick
the nodes to retry.

Retention is separate from the poll: the worker sweeps expired
``attempt_xcom`` rows and attempt log files of finished runs once at startup
and at most once an hour after that. ``--sweep-retention`` runs one sweep and
exits. See ``app.services.retention``.
"""

from __future__ import annotations

import logging
import sys
import time

from app.config import get_settings
from app.database import init_db
from app.services.execution import execute_claimed_run
from app.services.heartbeat import recover_stale_runs
from app.services.job_claim import claim_next_job
from app.services.node_executor import node_tick, recover_stale_nodes
from app.services.retention import sweep_retention
from app.services.run_files import sweep_idle_run_directories
from app.services.schedule import tick_schedules

logger = logging.getLogger("task_orchestrator.worker")

# While the loop runs, retention sweeps at most this often.
SWEEP_INTERVAL_SECONDS = 3600.0


def poll_on…