"""Admin-configurable public API docs and the auth guarantee behind them."""

from __future__ import annotations

from tests.rbac_helpers import create_local_user, login

DEFAULT_OPERATIONS = {
    ("POST", "/auth/token"),
    ("GET", "/auth/permissions"),
    ("GET", "/dags/{dag_id}/versions"),
    ("GET", "/dags/{dag_id}/input-schema"),
    ("POST", "/dags/{dag_id}/trigger"),
    ("GET", "/runs/{run_id}"),
    ("POST", "/runs/{run_id}/cancel"),
    ("GET", "/runs/{run_id}/attempts/{attempt_id}/log"),
}


def _operations(schema: dict) -> set[tuple[str, str]]:
    return {
        (method.upper(), path)
        for path, item in schema["paths"].items()
        for method in item
        if method != "parameters"
    }


def _payload_operations(body: dict) -> dict[str, dict]:
    return {
        f"{operation['method']} {operation['path']}": operation
        for group in body["groups"]
        for operation in group["operations"]
    }


def _forget_admin(client) -> None:
    client.headers.pop("Authorization", None)


def _restore_admin(client, token: str) -> None:
    client.headers["Authorization"] = token


def test_admin_payload_lists_all_operations_with_defaults_and_flags(client) -> None:
    response = client.get("/admin/settings/api-docs")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["selected_count"] == 8
    assert body["default_count"] == 8
    assert body["customised"] is False
    assert {(item["method"], item["path"]) for item in body["selected"]} == DEFAULT_OPERATIONS

    operations = _payload_operations(body)
    assert len(operations) > 100
    token = operations["POST /auth/token"]
    assert token["is_default"] is True
    assert token["internal_admin"] is False
    users = operations["GET /users"]
    assert users["is_default"] is False
    assert users["internal_admin"] is True
    assert operations["GET /admin/plugins"]["internal_admin"] is True
    assert operations["GET /dags"]["internal_admin"] is False


def test_non_admin_cannot_read_write_or_reset_api_docs(client) -> None:
    create_local_user(client, "docs-viewer")
    viewer = login(client, "docs-viewer")

    assert (
        client.get("/admin/settings/api-docs", headers=viewer).status_code == 403
    )
    assert (
        client.put(
            "/admin/settings/api-docs",
            headers=viewer,
            json={"operations": []},
        ).status_code
        == 403
    )
    assert (
        client.post("/admin/settings/api-docs/reset", headers=viewer).status_code
        == 403
    )

    _forget_admin(client)
    assert client.get("/admin/settings/api-docs").status_code == 401
    assert (
        client.put("/admin/settings/api-docs", json={"operations": []}).status_code
        == 401
    )
    assert client.post("/admin/settings/api-docs/reset").status_code == 401


def test_saved_selection_applies_to_public_schema_without_restart(client) -> None:
    admin_token = client.headers["Authorization"]
    selected = [
        {"method": method, "path": path} for method, path in DEFAULT_OPERATIONS
    ]
    selected.append({"method": "GET", "path": "/users"})

    saved = client.put("/admin/settings/api-docs", json={"operations": selected})
    assert saved.status_code == 200, saved.text
    assert saved.json()["selected_count"] == 9
    assert saved.json()["customised"] is True

    _forget_admin(client)
    schema = client.get("/openapi.json").json()
    operations = _operations(schema)
    assert operations == DEFAULT_OPERATIONS | {("GET", "/users")}
    assert schema["info"]["title"] == "TaskOps Integration API"
    assert "/service-accounts" not in schema["paths"]

    docs = client.get("/docs")
    assert docs.status_code == 200
    assert "TaskOps Integration API" in docs.text

    _restore_admin(client, admin_token)
    reset = client.post("/admin/settings/api-docs/reset")
    assert reset.status_code == 200, reset.text
    assert reset.json()["selected_count"] == 8
    assert reset.json()["customised"] is False

    _forget_admin(client)
    assert _operations(client.get("/openapi.json").json()) == DEFAULT_OPERATIONS


def test_published_admin_operations_still_require_backend_auth(client) -> None:
    """Visibility in public docs must never become an anonymous bypass."""
    create_local_user(client, "docs-viewer")
    viewer = login(client, "docs-viewer")
    admin_token = client.headers["Authorization"]

    selected = [
        {"method": method, "path": path} for method, path in DEFAULT_OPERATIONS
    ]
    selected.extend(
        [
            {"method": "GET", "path": "/users"},
            {"method": "GET", "path": "/admin/plugins"},
            {"method": "GET", "path": "/service-accounts"},
        ]
    )
    saved = client.put("/admin/settings/api-docs", json={"operations": selected})
    assert saved.status_code == 200, saved.text

    _forget_admin(client)
    schema = client.get("/openapi.json").json()
    published = _operations(schema)
    assert ("GET", "/users") in published
    assert ("GET", "/admin/plugins") in published
    assert ("GET", "/service-accounts") in published

    for path in ("/users", "/admin/plugins", "/service-accounts"):
        assert client.get(path).status_code == 401, path
        assert client.get(path, headers=viewer).status_code == 403, path

    _restore_admin(client, admin_token)
    client.post("/admin/settings/api-docs/reset")


def test_unknown_operations_and_methods_are_rejected(client) -> None:
    unknown = client.put(
        "/admin/settings/api-docs",
        json={"operations": [{"method": "GET", "path": "/does-not-exist"}]},
    )
    assert unknown.status_code == 422
    assert "unknown operation" in unknown.json()["detail"]

    bad_method = client.put(
        "/admin/settings/api-docs",
        json={"operations": [{"method": "FETCH", "path": "/users"}]},
    )
    assert bad_method.status_code == 422
    assert "invalid operations" in bad_method.json()["detail"]


def test_empty_selection_is_valid(client) -> None:
    admin_token = client.headers["Authorization"]
    saved = client.put("/admin/settings/api-docs", json={"operations": []})
    assert saved.status_code == 200, saved.text
    assert saved.json()["selected_count"] == 0

    _forget_admin(client)
    schema = client.get("/openapi.json").json()
    assert schema["paths"] == {}
    assert client.get("/docs").status_code == 200

    _restore_admin(client, admin_token)
    client.post("/admin/settings/api-docs/reset")
