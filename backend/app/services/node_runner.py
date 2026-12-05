"""Execute exactly one executable DAG node in its own process.

The worker slot spawns this module with ``start_new_session=True`` and passes
only the attempt id in argv. Everything else (run, graph, inputs, credentials,
XCom) is resolved from PostgreSQL inside the child, so no secret is ever on the
command line or in a world-readable argument.

The child does not own the attempt's terminal status. It writes one JSON result
to the file descriptor in ``NODE_RESULT_FD`` and exits; the slot applies the
lease-guarded compare-and-set. A timeout or cancel kills the child's whole
process group, so the operator's descendants stay in that group: the helper
``operator_new_session`` returns false in this process.

Control nodes (``start`` and ``branch``) never reach this module. The worker
evaluates them inline in a short transaction.
"""

from __future__ import annotations

import json
import logging
import os
import sys
from pathlib import Path

from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.services.lifecycle import as_status
from app.services.logs import append_log, attempt_log_file
from app.services.graph import direct_parents, node_map, outgoing_labels
from app.services.operators.binding import AttemptCtx
from app.services.operators.catalog import expand_sites, run_operator
from app.services.operators.log_text import failed_message
from app.services.operators.process_group import set_parent_death_signal
from app.services.operators.types import OperatorOutcome
from app.services.run_files import run_dir_path
from app.services.run_inputs import open_scope
from app.services.secrets import CredentialError
from app.services.xcom import TemplateError, render_templates
from app.services.xcom_store import load_run_xcom

logger = logging.getLogger("task_orchestrator.node_runner")


class _NoCancel:
    """The slot owns…