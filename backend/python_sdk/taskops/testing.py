"""Local development helpers: no database and no TaskOps worker required."""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from contextlib import AbstractContextManager
from typing import Any

from ._transport import using_mock
from .errors import TaskOpsError
from .registry import canonical_kind


class _MockContext(AbstractContextManager["_MockContext"]):
    def __init__(self, context: Any) -> None:
        self._context = context

    def __enter__(self) -> "_MockContext":
        self._context.__enter__()
        return self

    def __exit__(self, *args: object) -> None:
        self._context.__exit__(*args)


def mock_connections(
    connections: Mapping[str, Mapping[str, Any]] | list[Mapping[str, Any]],
    **named: Mapping[str, Any],
) -> AbstractContextManager[_MockContext]:
    """Replace ``get_connection`` with in-process fakes.

    Example::

        with taskops.testing.mock_connections({
            "warehouse": {"kind": "data_source", "rows": [{"n": 1}]},
            "edge": {"kind": "host", "run": lambda command: {"exit_code": 0, "stdout": "ok"}},
        }):
            rows = taskops.get_connection("warehouse").query("select 1")

    A spec may also provide ``query``, ``execute``, ``get_file``, ``put_file``,
    ``listdir``, ``exists``, ``http_request``, ``smtp_send``, ``connect`` or
    ``rows``. ``kind`` accepts the same aliases as ``get_connection``.
    """
    entries: dict[tuple[str, str], dict[str, Any]] = {}
    if isinstance(connections, Mapping):
        items = list(connections.items())
    elif isinstance(connections, list):
        items = []
        for spec in connections:
            if not isinstance(spec, Mapping) or not isinstance(spec.get("name"), str):
                raise TaskOpsError("each mocked connection needs a name")
            items.append((str(spec["name"]), spec))
    else:
        raise TaskOpsError("mock_connections expects a mapping or a list")
    items.extend(named.items())
    for name, raw in items:
        if not isinstance(name, str) or name.strip() == "":
            raise TaskOpsError("each mocked connection needs a name")
        if not isinstance(raw, Mapping):
            raise TaskOpsError(f"mock for {name!r} must be a mapping")
        kind_value = raw.get("kind")
        if not isinstance(kind_value, str):
            raise TaskOpsError(f"mock for {name!r} needs kind=")
        kind = canonical_kind(kind_value)
        spec = dict(raw)
        spec.pop("kind", None)
        spec.setdefault("id", 0)
        for source, target in _METHOD_ALIASES.items():
            if source in spec and target not in spec and callable(spec[source]):
                spec[target] = spec.pop(source)
        entries[(kind, name)] = spec
    return _MockContext(using_mock(entries))


_METHOD_ALIASES = {
    "query": "sql_query",
    "execute": "sql_execute",
    "run": "host_run",
    "get_file": "host_get_file",
    "put_file": "host_put_file",
    "listdir": "host_listdir",
    "exists": "host_exists",
    "send_email": "smtp_send",
}

