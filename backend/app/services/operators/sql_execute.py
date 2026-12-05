"""Execute SQL on a connection opened by ``app.services.credentials``.

``execute`` asks credentials to open the connection. This module does not
read DataSource rows, ciphertext, or plaintext passwords.
Cancel uses a driver statement timeout and, when the connection has
``cancel()``, that call. Both are best effort.
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

from app.database import get_session_factory
from app.services import credentials
from app.services.cancel_watch import CancelWatch
from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv, text_field
from app.services.operators.log_text import (
    cancelled_message,
    failed_message,
    refused,
    running_message,
    started_message,
    statement_verb,
)
from app.services.operators.types import OperatorOutcome
from app.services.sql_driver import SqlDriverError, apply_statement_timeout
from app.services.sql_statement import SqlStatementError, split_statements


def run_sql_execute(
    *,
    connection: object,
    sql: str,
    log_path: Path,
    cancel: CancelWatch,
    timeout_seconds: float | None,
    shown: str | None = None,
) -> OperatorOutcome:
    append_log(log_path, started_message("sql_execute"), level="INFO")
    if not isinstance(sql, str) or sql.strip() == "":
        return _fail(log_path, "sql is required", "sql is required")
    try:
        parsed = split_statements(sql)
    except SqlStatementError as exc:
        return _fail(log_path, exc.reason, "sql rejected")
    if not parsed:
        return _fail(log_path, "sql is required", "sql is required")
    if len(parsed) > 1:
        return _fail(
            log_path,
            "sql_execute accepts a single statement",
            "sql rejected",
        )
    statements = [parsed[0]]
    visible = [_visible_statement(parsed[0], shown)]
    return _run_dbapi(
        connection,
        statements,
        visible,
        …