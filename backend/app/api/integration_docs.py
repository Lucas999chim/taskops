"""Role-scoped API documentation.

Unauthenticated callers and non-admin users only receive the eight public
Integration operations. A global admin session receives the full FastAPI
schema and may narrow it back down with ``?scope=integration``.
"""

from __future__ import annotations

import json
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.openapi.docs import get_swagger_ui_html
from fastapi.openapi.utils import get_openapi
from fastapi.responses import HTMLResponse, JSONResponse
from sqlalchemy.orm import Session

from app.database import get_db
from app.services.access import is_global_admin
from app.services.auth import SessionDenied, authenticate_token

INTEGRATION_TITLE = "TaskOps Integration API"
FULL_TITLE = "TaskOps"
DocScope = Literal["full", "integration"]

_NO_STORE = {"cache-control": "private, no-store", "vary": "Cookie, Authorization"}

_OPERATIONS = {
    ("post", "/auth/token"),
    ("get", "/auth/permissions"),
    ("get", "/dags/{dag_id}/versions"),
    ("get", "/dags/{dag_id}/input-schema"),
    ("post", "/dags/{dag_id}/trigger"),
    ("get", "/runs/{run_id}"),
    ("post", "/runs/{run_id}/cancel"),
    ("get", "/runs/{run_id}/attempts/{attempt_id}/log"),
}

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
        schema = app.openapi() if resolved == "full" else integration_schema(app)
        return JSONResponse(schema, headers=_NO_STORE)

    @app.get("/docs", include_in_schema=False)
    def docs(
        request: Request,
        scope: DocScope | None = Query(default=None),
        session: Session = Depends(get_db),
    ) -> HTMLResponse:
        resolved = resolve_scope(optional_actor(request, session), scope)
        if resolved == "full":
            response = HTMLResponse(_full_docs_html(app.openapi()))
        else:
            response = get_swagger_ui_html(
                openapi_url="/openapi.json",
                title=INTEGRATION_TITLE,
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


def _full_docs_html(schema: dict) -> str:
    """Swagger UI with the schema inlined, so no second unauthenticated fetch
    can silently downgrade an admin's view back to the public subset."""
    spec = json.dumps(schema).replace("</", "<\\/")
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{FULL_TITLE} API</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css" />
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    window.addEventListener("load", function () {{
      window.ui = SwaggerUIBundle({{
        spec: {spec},
        dom_id: "#swagger-ui",
        deepLinking: true,
        presets: [SwaggerUIBundle.presets.apis],
      }});
    }});
  </script>
</body>
</html>"""


def integration_schema(app: FastAPI) -> dict:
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
    schema["paths"] = _allowed_operations(paths)
    _require_version_id(schema, "/dags/{dag_id}/trigger", "post")
    _require_version_id(schema, "/dags/{dag_id}/input-schema", "get")
    _set_version_response(schema)
    _set_token_example(schema)
    _drop_node_id(schema)
    _prune_components(schema)
    _set_bearer(schema)
    schema["info"]["title"] = INTEGRATION_TITLE
    return schema


def _allowed_operations(paths: dict) -> dict:
    kept: dict = {}
    for method, path in _OPERATIONS:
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
