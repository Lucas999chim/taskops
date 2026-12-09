"""Role-scoped /openapi.json and /docs visibility."""

from __future__ import annotations

from tests.rbac_helpers import create_local_user, login

INTEGRATION_OPERATIONS = {
    ("post", "/auth/token"),
    ("get", "/auth/permissions"),
    ("get", "/dags/{dag_id}/versions"),
    ("get", "/dags/{dag_id}/input-schema"),
    ("post", "/dags/{dag_id}/trigger"),
    ("get", "/runs/{run_id}"),
    ("post", "/runs/{run_id}/cancel"),
    ("get", "/runs/{run_id}/attempts/{attempt_id}/log"),
}


def _operations(schema: dict) -> set[tuple[str, str]]:
    return {
        (method, path)
        for path, item in schema["paths"].items()
        for method in item
        if method != "parameters"
    }


def _assert_integration_only(response) -> None:
    assert response.status_code == 200, response.text
    schema = response.json()
    assert schema["info"]["title"] == "TaskOps Integration API"
    assert _operations(schema) == INTEGRATION_OPERATIONS
    assert "/service-accounts" not in response.text
    assert response.headers["cache-control"] == "private, no-store"


def test_unauthenticated_openapi_returns_integration_subset(client):
    client.headers.pop("Authorization", None)
    _assert_integration_only(client.get("/openapi.json"))


def test_invalid_session_falls_back_to_integration_subset(client):
    _assert_integration_only(
        client.get("/openapi.json", headers={"Authorization": "Bearer not-a-session"})
    )


def test_non_admin_session_returns_integration_subset(client):
    create_local_user(client, "docs-viewer")
    _assert_integration_only(client.get("/openapi.json", headers=login(client, "docs-viewer")))


def test_non_admin_scope_full_is_forbidden(client):
    create_local_user(client, "docs-viewer")
    response = client.get(
        "/openapi.json",
        params={"scope": "full"},
        headers=login(client, "docs-viewer"),
    )
    assert response.status_code == 403, response.text
    assert "global admin" in response.json()["detail"]
    assert "/service-accounts" not in response.text


def test_non_admin_docs_stays_on_integration_subset(client):
    client.headers.pop("Authorization", None)
    docs = client.get("/docs", headers={"Authorization": "Bearer not-a-session"})
    assert docs.status_code == 200, docs.text
    assert "TaskOps Integration API" in docs.text
    assert "/service-accounts" not in docs.text


def test_global_admin_defaults_to_full_schema(client):
    response = client.get("/openapi.json")
    assert response.status_code == 200, response.text
    schema = response.json()
    assert schema["info"]["title"] == "TaskOps"
    operations = _operations(schema)
    assert INTEGRATION_OPERATIONS <= operations
    assert ("get", "/service-accounts") in operations
    assert len(operations) > len(INTEGRATION_OPERATIONS)
    assert "/service-accounts" in response.text


def test_global_admin_can_request_integration_subset(client):
    _assert_integration_only(client.get("/openapi.json", params={"scope": "integration"}))


def test_global_admin_docs_embeds_full_schema(client):
    docs = client.get("/docs")
    assert docs.status_code == 200, docs.text
    assert '"title": "TaskOps"' in docs.text
    assert "/service-accounts" in docs.text
    assert "TaskOps Integration API" not in docs.text
    assert docs.headers["cache-control"] == "private, no-store"
