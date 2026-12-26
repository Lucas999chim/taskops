"""Every registered API route must require a session or be explicitly public.

This guard fails CI when a new router or route is added without the shared
``require_session`` dependency. The allowlist is deliberately tiny: liveness,
login/token exchange, the documentation surface, and the three auth routes that
authenticate their own bearer token inside the handler.
"""

from __future__ import annotations

from collections.abc import Iterator

from fastapi.routing import APIRoute

from app.api.deps import require_session
from app.main import app
from tests.rbac_helpers import create_local_user, login

ALLOWED_ROUTES = {
    ("GET", "/health"): "public liveness probe",
    ("GET", "/system/env"): "public environment display label",
    ("GET", "/system/brand-icon"): "public custom brand icon bytes",
    ("POST", "/auth/login"): "public password login",
    ("POST", "/auth/token"): "public service-account token exchange",
    ("POST", "/auth/logout"): "self-authenticates the bearer token",
    ("GET", "/auth/me"): "self-authenticates the bearer token",
    ("GET", "/auth/permissions"): "self-authenticates the bearer token",
    ("GET", "/metrics"): (
        "self-authenticates the bearer token: static METRICS_AUTH_TOKEN, "
        "Global Admin session, or authorized service account"
    ),
    ("GET", "/openapi.json"): "public documentation schema",
    ("GET", "/docs"): "public documentation UI",
}


def _route_contexts() -> Iterator[tuple[str, set[str], object]]:
    """Yield effective routes for both flattened and lazy FastAPI routers."""
    for route in app.routes:
        if isinstance(route, APIRoute):
            yield route.path, route.methods or set(), route.dependant
            continue
        contexts = getattr(route, "effective_route_contexts", None)
        if contexts is None:
            continue
        for context in contexts():
            yield context.path, context.methods or set(), context.dependant


def _dependency_calls(dependant, found: set[object]) -> None:
    call = getattr(dependant, "call", None)
    if call is not None:
        found.add(call)
    for child in getattr(dependant, "dependencies", []) or []:
        _dependency_calls(child, found)


def _registered_operations() -> set[tuple[str, str]]:
    return {
        (method.upper(), path)
        for path, methods, _dependant in _route_contexts()
        for method in methods
    }


def test_every_route_requires_a_session_or_is_allowlisted() -> None:
    missing: list[tuple[str, str]] = []
    for path, methods, dependant in _route_contexts():
        for method in methods:
            upper = method.upper()
            if (upper, path) in ALLOWED_ROUTES or (
                upper == "HEAD" and ("GET", path) in ALLOWED_ROUTES
            ):
                # Allow a framework-added HEAD for a public GET automatically.
                continue
            key = (upper, path)
            calls: set[object] = set()
            _dependency_calls(dependant, calls)
            if require_session not in calls:
                missing.append(key)

    assert missing == [], (
        "routes without require_session and without an allowlist entry: "
        f"{sorted(missing)}"
    )


def test_allowlist_is_tiny_and_has_no_stale_entries() -> None:
    registered = _registered_operations()
    assert set(ALLOWED_ROUTES) <= registered, (
        "allowlist entries that no longer match a route: "
        f"{sorted(set(ALLOWED_ROUTES) - registered)}"
    )
    assert len(ALLOWED_ROUTES) <= 11


def test_no_duplicate_method_and_path_pairs() -> None:
    operations = [
        (method.upper(), path)
        for path, methods, _dependant in _route_contexts()
        for method in methods
    ]
    assert len(operations) == len(set(operations))


def test_connection_list_routes_require_a_session(client) -> None:
    client.headers.pop("Authorization", None)
    for path in (
        "/hosts",
        "/data-sources",
        "/http-connections",
        "/smtp-connections",
    ):
        response = client.get(path)
        assert response.status_code == 401, (path, response.status_code, response.text)


def test_connection_draft_test_routes_require_a_session(client) -> None:
    client.headers.pop("Authorization", None)
    registered = _registered_operations()
    payloads = {
        "/data-sources/test": {"jdbc_url": "jdbc:postgresql://127.0.0.1:5432/app"},
        "/hosts/test": {"hostname": "127.0.0.1", "port": 22},
        "/http-connections/test": {"base_url": "https://example.test"},
        "/smtp-connections/test": {
            "host": "smtp.example.test",
            "port": 587,
            "security": "starttls",
            "from_address": "ops@example.test",
        },
    }
    for path, body in payloads.items():
        assert ("POST", path) in registered
        response = client.post(path, json=body)
        assert response.status_code == 401, (path, response.status_code, response.text)
        assert response.json()["detail"] == "not authenticated"


def test_variable_routes_require_a_session(client) -> None:
    client.headers.pop("Authorization", None)
    assert client.get("/variables").status_code == 401
    created = client.post("/variables", json={"key": "NO_AUTH", "value": "nope"})
    assert created.status_code == 401, created.text
    patched = client.patch("/variables/1", json={"description": "nope"})
    assert patched.status_code == 401, patched.text
    deleted = client.delete("/variables/1")
    assert deleted.status_code == 401, deleted.text


def test_system_env_route_is_public_and_returns_only_display_metadata(client) -> None:
    client.headers.pop("Authorization", None)
    response = client.get("/system/env")
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    assert set(body) == {
        "environment_label",
        "environment_tone",
        "brand_icon_version",
        "workspace_name",
        "workspace_tagline",
    }
    assert isinstance(body["environment_label"], str) and body["environment_label"]
    assert body["environment_tone"] in {"red", "amber", "blue", "neutral"}
    assert body["brand_icon_version"] is None
    assert body["workspace_name"] == "TaskOps"
    assert body["workspace_tagline"] == "Task control plane"
    assert client.get("/system/brand-icon").status_code == 404
    assert client.head("/system/brand-icon").status_code == 404


def test_role_mapping_routes_removed_and_appearance_requires_session(client) -> None:
    registered = _registered_operations()
    assert not any(path.startswith("/role-mappings") for _method, path in registered)
    assert ("PATCH", "/admin/settings/appearance") in registered

    client.headers.pop("Authorization", None)
    response = client.patch(
        "/admin/settings/appearance",
        json={"workspace_name": "Acme Ops"},
    )
    assert response.status_code == 401, response.text


def test_activate_version_route_requires_a_session(client) -> None:
    client.headers.pop("Authorization", None)
    activate = client.post("/dags/1/versions/1/activate")
    assert activate.status_code == 401, activate.text
    assert activate.json()["detail"] == "not authenticated"


def test_version_detail_route_requires_a_session(client) -> None:
    client.headers.pop("Authorization", None)
    assert ("GET", "/dags/{dag_id}/versions/{version_id}") in _registered_operations()
    detail = client.get("/dags/1/versions/1")
    assert detail.status_code == 401, detail.text
    assert detail.json()["detail"] == "not authenticated"


def test_metrics_route_requires_authentication(client) -> None:
    client.headers.pop("Authorization", None)
    response = client.get("/metrics")
    assert response.status_code == 401, response.text
    assert response.json()["detail"] == "not authenticated"


def test_metrics_route_forbids_non_admin_user(client) -> None:
    create_local_user(client, "metrics-viewer")
    headers = login(client, "metrics-viewer")
    response = client.get("/metrics", headers=headers)
    assert response.status_code == 403, response.text
    assert response.json()["detail"] == "forbidden"


def test_run_artifact_routes_require_a_session(client) -> None:
    client.headers.pop("Authorization", None)
    registered = _registered_operations()
    assert ("GET", "/runs/{run_id}/artifacts") in registered
    assert ("GET", "/runs/{run_id}/artifacts/{artifact_path:path}") in registered

    listing = client.get("/runs/1/artifacts")
    assert listing.status_code == 401, listing.text
    assert listing.json()["detail"] == "not authenticated"
    download = client.get("/runs/1/artifacts/report.csv")
    assert download.status_code == 401, download.text
    assert download.json()["detail"] == "not authenticated"


def test_task_transfer_routes_require_a_session(client) -> None:
    client.headers.pop("Authorization", None)
    registered = _registered_operations()
    assert ("GET", "/dags/{dag_id}/export") in registered
    assert ("POST", "/dags/import") in registered
    assert ("POST", "/dags/{dag_id}/clone") in registered

    export = client.get("/dags/1/export")
    assert export.status_code == 401, export.text
    assert export.json()["detail"] == "not authenticated"
    imported = client.post("/dags/import", json={"dry_run": True})
    assert imported.status_code == 401, imported.text
    assert imported.json()["detail"] == "not authenticated"
    cloned = client.post("/dags/1/clone", json={"name": "Clone", "folder_id": None})
    assert cloned.status_code == 401, cloned.text
    assert cloned.json()["detail"] == "not authenticated"


def test_operator_scripts_route_requires_a_session(client) -> None:
    client.headers.pop("Authorization", None)
    assert ("GET", "/operators/scripts") in _registered_operations()
    response = client.get("/operators/scripts")
    assert response.status_code == 401, response.text
    assert response.json()["detail"] == "not authenticated"
