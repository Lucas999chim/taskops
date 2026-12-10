"""Read-only single-statement helpers shared by the SQL result operators.

``sql_check`` and ``sql_branch`` reuse the export guard: one statement, no
mutation keyword, and no top-level ``SELECT ... INTO``. The connection is
opened through ``app.services.credentials`` so these modules never read the
ciphertext or a plaintext password.
"""

from __future__ import annotations

from app.database import get_session_factory
from app.services import credentials
from app.services.operators.sql_export import ExportRejected, single_result_statement
from app.services.sql_driver import SqlDriverError


class ReadonlySqlRejected(Exception):
    """The config cannot run a safe read-only query."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def require_data_source(config: dict) -> str:
    ref = config.get("data_source")
    if (
        isinstance(ref, bool)
        or not isinstance(ref, (str, int))
        or str(ref).strip() == ""
    ):
        raise ReadonlySqlRejected("data_source is required")
    return str(ref)


def require_readonly_statement(raw: object, *, noun: str) -> str:
    if not isinstance(raw, str) or raw.strip() == "":
        raise ReadonlySqlRejected("sql is required")
    try:
        return single_result_statement(raw, noun=noun)
    except ExportRejected as exc:
        raise ReadonlySqlRejected(exc.reason) from None


def open_data_source(source: str):
    try:
        with get_session_factory()() as session:
            return credentials.open_sql_connection(session, source)
    except credentials.DataSourceNotFound:
        raise ReadonlySqlRejected("data source not found") from None
    except SqlDriverError as exc:
        raise ReadonlySqlRejected(str(exc)) from None
    except credentials.CredentialError:
        raise ReadonlySqlRejected("credential decrypt failed") from None


def check_data_source(source: str) -> str | None:
    try:
        with get_session_factory()() as session:
            credentials.resolve_data_source(session, source)
    except credentials.DataSourceNotFound:
        return "data source not found"
    except SqlDriverError as exc:
        return str(exc)
    except credentials.CredentialError:
        return "credential decrypt failed"
    return None
