"""Public API documentation visibility.

Global admins choose which operations the unauthenticated ``/api-docs``
reference shows. The setting is read from ``system_settings`` on every request
so a saved change applies to every API replica immediately, without a restart.

This setting only controls documentation visibility. It never changes backend
authorization: an internal operation enabled here still runs its normal session
and RBAC checks when called.
"""

from __future__ import annotations

from typing import Iterable

from fastapi import FastAPI
from sqlalchemy.orm import Session

from app.models.system_setting import SystemSetting
from app.services.system_settings import get_setting, set_setting

PUBLIC_API_DOCS_OPERATIONS = "public_api_docs_operations"

HTTP_METHODS = (
    "get",
    "put",
    "post",
    "delete",
    "options",
    "head",
    "patch",
    "trace",
)
_HTTP_METHOD_SET = frozenset(HTTP_METHODS)

Operation = tuple[str, str]

# The original Integration reference. Used when no explicit selection exists.
DEFAULT_OPERATIONS: tuple[Operation, ...] = (
    ("post", "/auth/token"),
    ("get", "/auth/permissions"),
    ("get", "/dags/{dag_id}/versions"),
    ("get", "/dags/{dag_id}/input-schema"),
    ("post", "/dags/{dag_id}/trigger"),
    ("get", "/runs/{run_id}"),
    ("post", "/runs/{run_id}/cancel"),
    ("get", "/runs/{run_id}/attempts/{attempt_id}/log"),
)

# Prefixes that always need a signed-in session and, in most cases, a global
# admin role. They may be published for documentation, never for anonymous
# access. The Admin UI shows a warning badge for these operations.
INTERNAL_PREFIXES: tuple[str, ...] = (
    "/admin",
    "/users",
    "/local-users",
    "/auth/login",
    "/auth/logout",
    "/auth/me",
    "/roles",
    "/teams",
    "/audits",
    "/service-accounts",
    "/role-mappings",
    "/login-whitelist",
    "/scheduler",
    "/metrics",
    "/data-sources",
    "/hosts",
    "/http-connections",
    "/smtp-connections",
)

_GROUP_LABELS = {
    "admin": "Admin",
    "audits": "Audit log",
    "auth": "Authentication",
    "dags": "Tasks",
    "dashboard": "Dashboard",
    "data-sources": "Data sources",
    "folders": "Folders",
    "health": "Health",
    "hosts": "Hosts",
    "http-connections": "HTTP connections",
    "login-whitelist": "Login whitelist",
    "local-users": "Local users",
    "node-runs": "Node runs",
    "operators": "Operators",
    "python-syntax": "Python syntax",
    "role-mappings": "Role mappings",
    "roles": "Roles",
    "runs": "Runs",
    "scheduler": "Scheduler",
    "service-accounts": "Service accounts",
    "smtp-connections": "SMTP connections",
    "teams": "Teams",
    "users": "Users",
}

_GROUP_ORDER = (
    "Authentication",
    "Tasks",
    "Runs",
    "Node runs",
    "Dashboard",
    "Operators",
    "Python syntax",
    "Service accounts",
    "Users",
    "Local users",
    "Roles",
    "Teams",
    "Folders",
    "Audit log",
    "Scheduler",
    "Data sources",
    "Hosts",
    "HTTP connections",
    "SMTP connections",
    "Role mappings",
    "Login whitelist",
    "Health",
    "Admin",
)


def _clean_method(value: object) -> str:
    return value.strip().lower() if isinstance(value, str) else ""


def normalise_operations(value: object) -> tuple[Operation, ...] | None:
    """Return a deduplicated ``(method, path)`` tuple, or None when malformed.

    ``None`` means "not a valid explicit selection" and keeps the documented
    default. An empty list is valid and means "publish no operations".
    """
    if not isinstance(value, list):
        return None
    seen: set[Operation] = set()
    result: list[Operation] = []
    for item in value:
        if isinstance(item, dict):
            method = _clean_method(item.get("method"))
            path = item.get("path")
        elif isinstance(item, (list, tuple)) and len(item) == 2:
            method = _clean_method(item[0])
            path = item[1]
        else:
            return None
        if method not in _HTTP_METHOD_SET:
            return None
        if not isinstance(path, str) or not path.startswith("/"):
            return None
        operation = (method, path)
        if operation not in seen:
            seen.add(operation)
            result.append(operation)
    return tuple(result)


def public_api_docs_operations(session: Session) -> tuple[Operation, ...]:
    """The operations currently shown in the public reference."""
    raw = get_setting(session, PUBLIC_API_DOCS_OPERATIONS, None)
    parsed = normalise_operations(raw)
    return DEFAULT_OPERATIONS if parsed is None else parsed


def api_docs_setting_is_customised(session: Session) -> bool:
    row = session.get(SystemSetting, PUBLIC_API_DOCS_OPERATIONS)
    return row is not None and row.value is not None


def set_public_api_docs_operations(
    session: Session, operations: Iterable[Operation]
) -> tuple[Operation, ...]:
    parsed = normalise_operations(list(operations))
    if parsed is None:
        raise ValueError("invalid API docs operations")
    set_setting(
        session,
        PUBLIC_API_DOCS_OPERATIONS,
        [{"method": method, "path": path} for method, path in parsed],
    )
    return parsed


def reset_public_api_docs_operations(session: Session) -> None:
    """Drop the saved selection so the documented default applies again."""
    row = session.get(SystemSetting, PUBLIC_API_DOCS_OPERATIONS)
    if row is not None:
        session.delete(row)
        session.flush()


def is_internal_admin_operation(path: str) -> bool:
    return any(
        path == prefix or path.startswith(f"{prefix}/")
        for prefix in INTERNAL_PREFIXES
    )


def registered_operations(app: FastAPI) -> list[dict]:
    """Every operation in the full schema, with display metadata."""
    schema = app.openapi()
    paths = schema.get("paths")
    if not isinstance(paths, dict):
        return []
    rows: list[dict] = []
    for path, item in paths.items():
        if not isinstance(item, dict):
            continue
        for method, operation in item.items():
            if method not in _HTTP_METHOD_SET or not isinstance(operation, dict):
                continue
            tag = _group_label(path)
            rows.append(
                {
                    "method": method.upper(),
                    "path": path,
                    "summary": str(
                        operation.get("summary")
                        or operation.get("operationId")
                        or ""
                    ),
                    "group": tag,
                    "is_default": (method, path) in DEFAULT_OPERATIONS,
                    "internal_admin": is_internal_admin_operation(path),
                }
            )
    rows.sort(key=lambda row: (row["path"], HTTP_METHODS.index(row["method"].lower())))
    return rows


def unknown_operations(
    app: FastAPI, operations: Iterable[Operation]
) -> list[Operation]:
    registered = {
        (row["method"].lower(), row["path"]) for row in registered_operations(app)
    }
    return [operation for operation in operations if operation not in registered]


def api_docs_setting_payload(app: FastAPI, session: Session) -> dict:
    """The Admin payload: every operation, grouped, with defaults and flags."""
    registered = registered_operations(app)
    selected = set(public_api_docs_operations(session))
    selected_rows: list[dict] = []
    groups: dict[str, list[dict]] = {}
    for row in registered:
        operation = (row["method"].lower(), row["path"])
        is_selected = operation in selected
        if is_selected:
            selected_rows.append({"method": row["method"], "path": row["path"]})
        row = {**row, "selected": is_selected}
        groups.setdefault(row["group"], []).append(row)
    return {
        "groups": [
            {"label": label, "operations": groups[label]}
            for label in sorted(
                groups,
                key=lambda label: (
                    _GROUP_ORDER.index(label)
                    if label in _GROUP_ORDER
                    else len(_GROUP_ORDER),
                    label,
                ),
            )
        ],
        "selected": selected_rows,
        "selected_count": len(selected_rows),
        "default_operations": [
            {"method": method.upper(), "path": path}
            for method, path in DEFAULT_OPERATIONS
        ],
        "default_count": len(DEFAULT_OPERATIONS),
        "customised": api_docs_setting_is_customised(session),
    }


def _group_label(path: str) -> str:
    segment = path.strip("/").split("/", 1)[0] or "root"
    return _GROUP_LABELS.get(segment, segment.replace("-", " ").title())
