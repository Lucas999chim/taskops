"""Airflow-style EmptyOperator: a control node that succeeds immediately.

The node marks a point on the canvas: a branch join, a terminal anchor, or a
no-op placeholder. Node-mode execution evaluates it inline in
``node_executor.control``; the sequential executor calls ``execute`` and gets
the same immediate success. It has no config, connection seat, timeout,
retries, or XCom output.
"""

from __future__ import annotations

from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import started_message
from app.services.operators.types import OperatorOutcome

OPERATOR = "empty"


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    append_log(ctx.log_path, started_message(OPERATOR), level="INFO")
    append_log(ctx.log_path, f"running {OPERATOR}", level="INFO")
    append_log(ctx.log_path, f"{OPERATOR} completed", level="INFO")
    return OperatorOutcome("success", "completed")


def check(_config: dict, _env: CheckEnv) -> str | None:
    return None
