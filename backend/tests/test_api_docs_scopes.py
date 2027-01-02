"""Role-scoped /openapi.json and /docs visibility."""

from __future__ import annotations

import re

from app.api.integration_docs import _offline_docs_html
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


_EXTERNAL_ASSET_RE = re.compile(
    r"""(?:src|href)\s*=\s*["']https?://|@import\s+["']?https?://|url\(\s*["']?https?://""",
    re.IGNORECASE,
)


def _assert_offline_docs(html: str) -> None:
    lower = html.lower()
    assert "cdn.jsdelivr.net" not in lower
    assert "swaggeruibundle" not in lower
    assert "swagger-ui" not in lower
    assert _EXTERNAL_ASSET_RE.search(html) is None, html[:400]


def test_non_admin_docs_stays_on_integration_subset(client):
    client.headers.pop("Authorization", None)
    docs = client.get("/docs", headers={"Authorization": "Bearer not-a-session"})
    assert docs.status_code == 200, docs.text
    _assert_offline_docs(docs.text)
    assert "TaskOps Integration API" in docs.text
    assert "/openapi.json" in docs.text
    assert "/api-docs" in docs.text
    assert "/service-accounts" not in docs.text
    assert "openapi-schema" not in docs.text
    assert docs.headers["cache-control"] == "private, no-store"
    vary = {part.strip() for part in docs.headers["vary"].split(",")}
    assert {"Cookie", "Authorization"} <= vary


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
    _assert_offline_docs(docs.text)
    assert '"title": "TaskOps"' in docs.text
    assert "/service-accounts" in docs.text
    assert "/openapi.json" in docs.text
    assert "/api-docs" in docs.text
    assert "TaskOps Integration API" not in docs.text
    assert 'id="openapi-schema" type="application/json"' in docs.text
    assert docs.headers["cache-control"] == "private, no-store"
    vary = {part.strip() for part in docs.headers["vary"].split(",")}
    assert {"Cookie", "Authorization"} <= vary


def test_offline_docs_escapes_html_and_script_closing_tags():
    schema = {
        "info": {
            "title": "Evil <script>alert(1)</script>",
            "version": "1.0<b>",
            "description": "desc </script><img src=x onerror=alert(1)>",
        },
        "paths": {
            "/items/{id}": {
                "get": {
                    "summary": "Read </script><script>evil()</script>",
                }
            }
        },
    }
    rendered = _offline_docs_html(schema, embed_schema=True)
    _assert_offline_docs(rendered)
    markup_only, embedded_json = rendered.split('<script id="openapi-schema"', 1)
    assert "<script>alert(1)</script>" not in markup_only
    assert "<script>evil()</script>" not in markup_only
    assert "<img src=x" not in markup_only
    assert "&lt;/script&gt;&lt;script&gt;evil()&lt;/script&gt;" in markup_only
    assert "&lt;img src=x" in markup_only
    assert "<\\/script>" in embedded_json
    assert "</script>" not in embedded_json.split("</script>", 1)[0]

    rendered_public = _offline_docs_html(schema, embed_schema=False)
    _assert_offline_docs(rendered_public)
    assert "openapi-schema" not in rendered_public
    assert "<script>alert(1)</script>" not in rendered_public
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in rendered_public
