"""TaskOps Python SDK for ``python`` and ``python_branch`` nodes.

Inside a TaskOps node::

    from taskops import get_connection, get_xcom, push_xcom, get_context

    rows = get_connection("warehouse").query("select 1 as n")
    ssh = get_connection("edge", kind="host")
    result = ssh.run("hostname")
    push_xcom(host=result.stdout.strip())

No Connection has to be bound in the node UI. The parent process resolves the
name, decrypts the credential, performs the operation, and masks the plaintext
from the attempt log.
"""

from __future__ import annotations

import re
from typing import Any

from . import testing
from ._transport import current_mock, request as _broker_request
from .context import get_context
from .errors import (
    AmbiguousConnectionError,
    BrokerUnavailable,
    ConnectionKindError,
    ConnectionNotFoundError,
    ConnectionOperationError,
    LocalPathError,
    TaskOpsError,
    TaskSkipException,
    XcomLookupError,
)
from .hooks import (
    SDK_HOOKS,
    BaseConnectionHook,
    CommandResult,
    DataSourceHook,
    HostHook,
    HttpHook,
    HttpResponse,
    SmtpHook,
    _BrokerTransport,
    make_hook,
)
from .registry import CONNECTION_KINDS, KIND_ALIASES, canonical_kind
from .xcom import get_xcom, push_xcom

__all__ = [
    "AmbiguousConnectionError",
    "BaseConnectionHook",
    "BrokerUnavailable",
    "CONNECTION_KINDS",
    "CommandResult",
    "ConnectionKindError",
    "ConnectionNotFoundError",
    "ConnectionOperationError",
    "DataSourceHook",
    "HostHook",
    "HttpHook",
    "HttpResponse",
    "KIND_ALIASES",
    "LocalPathError",
    "SDK_HOOKS",
    "SmtpHook",
    "TaskOpsError",
    "TaskSkipException",
    "XcomLookupError",
    "canonical_kind",
    "get_connection",
    "get_context",
    "get_xcom",
    "push_xcom",
    "testing",
    "variable",
]

_VARIABLE_KEY = re.compile(r"[A-Za-z_][A-Za-z0-9_]*\Z")
_MISSING = object()


def variable(key: str, default: object = _MISSING) -> Any:
    """Read a Task variable within this run's scope.

    Resolution order matches ``{{ var.<key> }}``: task-local variables from the
    task definition first, then the Team-scoped centralized Variable for a team
    the triggering identity belongs to, then the Global Variable. Secret
    centralized values are decrypted by the parent process and masked in the
    attempt log. A missing key raises ``KeyError`` unless ``default`` is
    supplied.
    """
    if not isinstance(key, str) or len(key) > 128 or _VARIABLE_KEY.fullmatch(key) is None:
        raise TaskOpsError("variable key is invalid")
    try:
        response = _broker_request({"op": "variable", "key": key})
    except KeyError:
        if default is not _MISSING:
            return default
        raise
    value = response.get("value")
    if not isinstance(value, str):
        raise ConnectionOperationError("broker returned an invalid variable")
    return value


def get_connection(name: str | int, kind: str | None = None) -> BaseConnectionHook:
    """Return a hook for an existing connection.

    ``kind`` is optional when the name is unique across all four kinds. It
    accepts the storage name (``http_connection``) or a friendly alias
    (``http``). An unknown name raises ``ConnectionNotFoundError``; a name that
    exists in more than one kind without ``kind`` raises
    ``AmbiguousConnectionError``.
    """
    if isinstance(name, bool) or not isinstance(name, (str, int)) or str(name).strip() == "":
        raise TaskOpsError("connection name is required")
    canonical = canonical_kind(kind) if kind is not None else None
    mock = current_mock()
    transport: Any = mock if mock is not None else _BrokerTransport()
    response = transport.resolve(str(name), canonical)
    connection = response.get("connection")
    if not isinstance(connection, dict):
        raise ConnectionOperationError("broker returned an invalid connection")
    resolved_kind = str(connection.get("kind") or "")
    return make_hook(
        kind=resolved_kind,
        name=str(connection.get("name") or name),
        connection=connection,
        token=str(response.get("token") or ""),
        transport=transport,
    )
