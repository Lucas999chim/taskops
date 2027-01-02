"""Role-scoped API documentation.

Unauthenticated callers and non-admin users only receive the operations a
global admin selected in Admin -> API Docs (the eight Integration operations
until the setting is changed). A global admin session receives the full FastAPI
schema and may narrow it back down with ``?scope=integration``.
"""

from __future__ import annotations

import html
import json
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.openapi.utils import get_openapi
from fastapi.responses import HTMLResponse, JSONResponse
from sqlalchemy.orm import Session

from app.database import get_db
from app.services.access import is_global_admin
from app.services.api_docs_settings import public_api_docs_operations
from app.services.auth import SessionDenied, authenticate_token

INTEGRATION_TITLE = "TaskOps Integration API"
FULL_TITLE = "TaskOps"
DocScope = Literal["full", "integration"]

_NO_STORE = {"cache-control": "private, no-store", "vary": "Cookie, Authorization"}

_VERSION_SCHEMA = {
    "type": "array",
    "items": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "id": {"type": "integer"},
            "dag_id": {"type": "integer"},
            "version": {"type": "integer"},
            "published": {"type": "boolean"},
            "archived": {"type": "boolean"},
            "created_at": {"type": "string"},
        },
    },
}

_TOKEN_EXAMPLE = {
    "client_id": "your-client-id",
    "client_secret": "your-client-secret",
}


def mount_integration_docs(app: FastAPI) -> None:
    @app.get("/openapi.json", include_in_schema=False)
    def openapi(
        request: Request,
        scope: DocScope | None = Query(default=None),
        session: Session = Depends(get_db),
    ) -> JSONResponse:
        resolved = resolve_scope(optional_actor(request, session), scope)
        schema = (
            app.openapi()
            if resolved == "full"
            else integration_schema(app, session)
        )
        return JSONResponse(schema, headers=_NO_STORE)

    @app.get("/docs", include_in_schema=False)
    def docs(
        request: Request,
        scope: DocScope | None = Query(default=None),
        session: Session = Depends(get_db),
    ) -> HTMLResponse:
        resolved = resolve_scope(optional_actor(request, session), scope)
        if resolved == "full":
            response = HTMLResponse(_offline_docs_html(app.openapi(), embed_schema=True))
        else:
            response = HTMLResponse(
                _offline_docs_html(integration_schema(app, session), embed_schema=False)
            )
        response.headers.update(_NO_STORE)
        return response


def optional_actor(request: Request, session: Session):
    """Return the caller when the Authorization header carries a live session.

    An absent, malformed, expired or revoked token simply means "anonymous":
    documentation stays public, only the visible scope is reduced.
    """
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    try:
        return authenticate_token(session, token.strip())
    except SessionDenied:
        return None


def resolve_scope(actor, scope: DocScope | None) -> DocScope:
    admin = actor is not None and is_global_admin(actor)
    if scope == "full" and not admin:
        raise HTTPException(
            status_code=403,
            detail="full API documentation requires a global admin session",
        )
    if admin and scope != "integration":
        return "full"
    return "integration"


def _offline_docs_html(schema: dict, *, embed_schema: bool) -> str:
    """Self-contained offline API reference summary with zero external assets."""
    info = schema.get("info") if isinstance(schema.get("info"), dict) else {}
    raw_title = str(info.get("title") or (FULL_TITLE if embed_schema else INTEGRATION_TITLE))
    heading = f"{FULL_TITLE} API" if embed_schema else raw_title
    version = str(info.get("version") or "")
    description = str(info.get("description") or "")

    rows: list[str] = []
    paths = schema.get("paths") if isinstance(schema.get("paths"), dict) else {}
    for path in sorted(paths):
        item = paths.get(path)
        if not isinstance(item, dict):
            continue
        for method in sorted(item):
            if method.lower() == "parameters":
                continue
            operation = item.get(method)
            if not isinstance(operation, dict):
                continue
            summary = str(operation.get("summary") or operation.get("operationId") or "")
            rows.append(
                "<tr>"
                f'<td class="method">{html.escape(method.upper(), quote=True)}</td>'
                f'<td class="path"><code>{html.escape(str(path), quote=True)}</code></td>'
                f'<td class="summary">{html.escape(summary, quote=True)}</td>'
                "</tr>"
            )

    if rows:
        endpoints_html = (
            "<table><thead><tr><th>Method</th><th>Path</th><th>Summary</th></tr></thead>"
            f"<tbody>{''.join(rows)}</tbody></table>"
        )
    else:
        endpoints_html = '<p class="empty">No public endpoints are currently enabled.</p>'

    version_html = (
        f' <span class="version">v{html.escape(version, quote=True)}</span>'
        if version
        else ""
    )
    description_html = (
        f'<p class="description">{html.escape(description, quote=True)}</p>'
        if description
        else ""
    )
    schema_script = ""
    if embed_schema:
        spec = json.dumps(schema).replace("</", "<\\/")
        schema_script = f'\n  <script id="openapi-schema" type="application/json">{spec}</script>'

    escaped_heading = html.escape(heading, quote=True)
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{escaped_heading}</title>
  <style>
    :root {{ color-scheme: light dark; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }}
    body {{ margin: 0; padding: 2rem 1.5rem; max-width: 960px; margin-inline: auto; line-height: 1.5; }}
    header {{ margin-bottom: 1.5rem; border-bottom: 1px solid color-mix(in srgb, currentColor 18%, transparent); padding-bottom: 1rem; }}
    h1 {{ margin: 0 0 0.5rem; font-size: 1.5rem; }}
    .version {{ font-size: 0.9rem; font-weight: 500; opacity: 0.7; }}
    .description {{ margin: 0.25rem 0 0.75rem; opacity: 0.85; }}
    .note {{ margin: 0.5rem 0 0; font-size: 0.95rem; opacity: 0.85; }}
    a {{ color: inherit; text-decoration: underline; text-underline-offset: 2px; }}
    table {{ width: 100%; border-collapse: collapse; font-size: 0.92rem; }}
    th, td {{ text-align: left; padding: 0.5rem 0.65rem; border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent); vertical-align: top; }}
    th {{ font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.7; }}
    td.method {{ width: 6rem; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-weight: 600; white-space: nowrap; }}
    td.path code {{ font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; word-break: break-word; }}
    .empty {{ opacity: 0.75; font-style: italic; }}
  </style>
</head>
<body>
  <header>
    <h1>{escaped_heading}{version_html}</h1>
    {description_html}
    <p class="note">
      OpenAPI schema: <a href="/openapi.json"><code>/openapi.json</code></a>.
      For the interactive API reference, open <code>/api-docs</code> in the TaskOps web console.
    </p>
  </header>
  <main>
    {endpoints_html}
  </main>{schema_script}
</body>
</html>"""


def integration_schema(app: FastAPI, session: Session) -> dict:
    schema = get_openapi(
        title=INTEGRATION_TITLE,
        version=app.version,
        description=(
            "API for external systems. Exchange a client id and client secret "
            "for a one-hour bearer token, then trigger a granted published task."
        ),
        routes=app.routes,
    )
    paths = schema.get("paths")
    if not isinstance(paths, dict):
        paths = {}
    schema["paths"] = _allowed_operations(
        paths, public_api_docs_operations(session)
    )
    _require_version_id(schema, "/dags/{dag_id}/trigger", "post")
    _require_version_id(schema, "/dags/{dag_id}/input-schema", "get")
    _set_version_response(schema)
    _set_token_example(schema)
    _drop_node_id(schema)
    _prune_components(schema)
    _set_bearer(schema)
    schema["info"]["title"] = INTEGRATION_TITLE
    return schema


def _allowed_operations(paths: dict, operations) -> dict:
    kept: dict = {}
    for method, path in operations:
        item = paths.get(path)
        if not isinstance(item, dict):
            continue
        operation = item.get(method)
        if not isinstance(operation, dict):
            continue
        kept.setdefault(path, {})[method] = operation
    return kept


def _require_version_id(schema: dict, path: str, method: str) -> None:
    operation = _operation(schema, path, method)
    if operation is None:
        return
    for param in operation.get("parameters") or []:
        if param.get("name") == "dag_version_id":
            param["required"] = True
            _drop_null(param, "schema")
    body = operation.get("requestBody") or {}
    content = body.get("content") or {}
    for media in content.values():
        if not isinstance(media, dict):
            continue
        media["schema"] = _without_null(schema, media.get("schema"))
        _require_property(schema, media.get("schema"), "dag_version_id")
    if body:
        body["required"] = True


def _without_null(schema: dict, node: object) -> object:
    resolved = _resolve(schema, node)
    if not isinstance(resolved, dict):
        return node
    options = resolved.get("anyOf")
    if not isinstance(options, list):
        return node
    kept = [
        item
        for item in options
        if not (isinstance(item, dict) and item.get("type") == "null")
    ]
    if len(kept) == 1:
        return kept[0]
    return node


def _require_property(schema: dict, node: object, name: str) -> None:
    target = _resolve(schema, node)
    if not isinstance(target, dict):
        return
    properties = target.get("properties")
    if not isinstance(properties, dict) or name not in properties:
        return
    required = target.get("required")
    if not isinstance(required, list):
        required = []
        target["required"] = required
    if name not in required:
        required.append(name)
    field = _resolve(schema, properties.get(name))
    if isinstance(field, dict):
        _drop_null(field, None)


def _drop_null(node: dict, key: str | None) -> None:
    schema = node if key is None else node.get(key)
    if not isinstance(schema, dict):
        return
    options = schema.get("anyOf")
    if not isinstance(options, list):
        return
    kept = [item for item in options if not (isinstance(item, dict) and item.get("type") == "null")]
    if len(kept) != 1 or not isinstance(kept[0], dict):
        return
    if key is None:
        schema.clear()
        schema.update(kept[0])
        return
    node[key] = kept[0]


def _set_version_response(schema: dict) -> None:
    operation = _operation(schema, "/dags/{dag_id}/versions", "get")
    if operation is None:
        return
    responses = operation.setdefault("responses", {})
    ok = responses.setdefault("200", {"description": "Published versions, newest first"})
    content = ok.setdefault("content", {})
    json_body = content.setdefault("application/json", {})
    json_body["schema"] = _VERSION_SCHEMA


def _set_token_example(schema: dict) -> None:
    operation = _operation(schema, "/auth/token", "post")
    if operation is None:
        return
    body = operation.get("requestBody") or {}
    content = body.get("content") or {}
    json_body = content.get("application/json")
    if isinstance(json_body, dict):
        json_body["example"] = dict(_TOKEN_EXAMPLE)


def _set_bearer(schema: dict) -> None:
    components = schema.setdefault("components", {})
    if not isinstance(components, dict):
        return
    schemes = components.setdefault("securitySchemes", {})
    if not isinstance(schemes, dict):
        return
    schemes["bearerAuth"] = {
        "type": "http",
        "scheme": "bearer",
        "description": "Access token from POST /auth/token.",
    }
    paths = schema.get("paths")
    if not isinstance(paths, dict):
        return
    for path, item in paths.items():
        if not isinstance(item, dict):
            continue
        for method, operation in item.items():
            if not isinstance(operation, dict):
                continue
            if path == "/auth/token" and method == "post":
                operation["security"] = []
            else:
                operation["security"] = [{"bearerAuth": []}]


def _drop_node_id(schema: dict) -> None:
    operation = _operation(schema, "/dags/{dag_id}/input-schema", "get")
    if operation is None:
        return
    params = operation.get("parameters")
    if not isinstance(params, list):
        return
    operation["parameters"] = [
        param for param in params if not (isinstance(param, dict) and param.get("name") == "node_id")
    ]


def _prune_components(schema: dict) -> None:
    components = schema.get("components")
    if not isinstance(components, dict):
        return
    models = components.get("schemas")
    if not isinstance(models, dict):
        return
    used: set[str] = set()

    def walk(node: object) -> None:
        if isinstance(node, dict):
            ref = node.get("$ref")
            if isinstance(ref, str) and ref.startswith("#/components/schemas/"):
                name = ref.rsplit("/", 1)[-1]
                if name not in used:
                    used.add(name)
                    walk(models.get(name))
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(schema.get("paths"))
    components["schemas"] = {name: body for name, body in models.items() if name in used}
    if not components["schemas"]:
        components.pop("schemas", None)
        if not components:
            schema.pop("components", None)


def _operation(schema: dict, path: str, method: str) -> dict | None:
    paths = schema.get("paths")
    if not isinstance(paths, dict):
        return None
    item = paths.get(path)
    if not isinstance(item, dict):
        return None
    operation = item.get(method)
    if not isinstance(operation, dict):
        return None
    return operation


def _resolve(schema: dict, node: object) -> dict | None:
    if not isinstance(node, dict):
        return None
    ref = node.get("$ref")
    if not isinstance(ref, str):
        return node
    if not ref.startswith("#/components/schemas/"):
        return node
    models = schema.get("components", {}).get("schemas", {})
    target = models.get(ref.rsplit("/", 1)[-1])
    if isinstance(target, dict):
        return target
    return None
