"""Baseline HTTP security headers on backend responses."""

from __future__ import annotations

from app.main import _SECURITY_HEADERS


def _assert_security_headers(response) -> None:
    for name, value in _SECURITY_HEADERS.items():
        assert response.headers.get(name.lower()) == value, (
            name,
            response.status_code,
            dict(response.headers),
        )


def test_security_headers_cover_health_auth_errors_and_docs(client) -> None:
    health = client.get("/health")
    assert health.status_code == 200
    _assert_security_headers(health)

    dags = client.get("/dags")
    assert dags.status_code == 200
    _assert_security_headers(dags)

    docs = client.get("/docs")
    assert docs.status_code == 200
    _assert_security_headers(docs)
    assert docs.headers["cache-control"] == "private, no-store"

    openapi = client.get("/openapi.json")
    assert openapi.status_code == 200
    _assert_security_headers(openapi)

    invalid_id = client.get("/dags/2147483648")
    assert invalid_id.status_code == 422
    _assert_security_headers(invalid_id)

    missing_icon = client.get("/system/brand-icon")
    assert missing_icon.status_code == 404
    _assert_security_headers(missing_icon)

    saved = client.headers.pop("Authorization")
    try:
        anonymous = client.get("/dags")
        assert anonymous.status_code == 401
        _assert_security_headers(anonymous)
    finally:
        client.headers["Authorization"] = saved


def test_security_headers_keep_cors_preflight_working(client) -> None:
    preflight = client.options(
        "/dags",
        headers={
            "Origin": "http://127.0.0.1:43123",
            "Access-Control-Request-Method": "GET",
        },
    )
    assert preflight.status_code == 200
    assert preflight.headers["access-control-allow-origin"] == "http://127.0.0.1:43123"
    _assert_security_headers(preflight)


def test_brand_icon_keeps_existing_nosniff_header(client) -> None:
    # The route sets X-Content-Type-Options itself on success; setdefault must
    # not conflict with that value while still adding the remaining headers.
    import io

    from PIL import Image

    buffer = io.BytesIO()
    Image.new("RGB", (16, 16), (20, 100, 200)).save(buffer, format="PNG")
    uploaded = client.put(
        "/admin/settings/brand-icon",
        files={"file": ("icon.png", buffer.getvalue(), "image/png")},
    )
    assert uploaded.status_code == 200, uploaded.text

    icon = client.get("/system/brand-icon")
    assert icon.status_code == 200
    assert icon.headers["x-content-type-options"] == "nosniff"
    _assert_security_headers(icon)


def test_security_headers_cover_unhandled_500(client, monkeypatch) -> None:
    from fastapi.testclient import TestClient

    import app.main as main_module

    def explode() -> bool:
        raise RuntimeError("injected health failure")

    monkeypatch.setattr(main_module, "database_health", explode)
    with TestClient(main_module.app, raise_server_exceptions=False) as no_raise:
        response = no_raise.get("/health")
    assert response.status_code == 500
    assert response.text == "Internal Server Error"
    _assert_security_headers(response)
