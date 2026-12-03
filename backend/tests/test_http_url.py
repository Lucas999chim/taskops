"""join_base: absolute URLs stay on the base origin when auth is sent."""

from __future__ import annotations

import pytest

from app.services.http_url import HttpUrlError, join_base


def _reason(base: str, path: str, *, auth: bool = True) -> str:
    with pytest.raises(HttpUrlError) as caught:
        join_base(base, path, auth=auth)
    return caught.value.reason


def test_absolute_url_on_the_base_origin_is_allowed_with_auth():
    assert (
        join_base("https://api.example", "https://api.example/orders", auth=True)
        == "https://api.example/orders"
    )
    assert (
        join_base("https://api.example:8443/base", "https://api.example:8443/x?q=1", auth=True)
        == "https://api.example:8443/x?q=1"
    )


def test_host_case_and_default_ports_are_equivalent_with_auth():
    assert (
        join_base("https://api.example:443", "https://API.EXAMPLE/orders", auth=True)
        == "https://API.EXAMPLE/orders"
    )
    assert (
        join_base("https://API.example", "https://api.example:443/orders", auth=True)
        == "https://api.example:443/orders"
    )
    assert (
        join_base("http://127.0.0.1:80", "http://127.0.0.1/x", auth=True)
        == "http://127.0.0.1/x"
    )


def test_another_host_scheme_or_port_is_refused_with_auth():
    assert _reason("https://api.example", "https://evil.example/x") == "path must stay on the base origin"
    assert _reason("https://api.example", "http://api.example/x") == "path must stay on the base origin"
    assert _reason("http://127.0.0.1:8080", "http://127.0.0.1:8081/x") == "path must stay on the base origin"


def test_absolute_url_off_the_base_origin_is_allowed_without_auth():
    assert join_base("https://api.example", "https://evil.example/x") == "https://evil.example/x"
    assert (
        join_base("https://api.example", "http://127.0.0.1:8080/x", auth=False)
        == "http://127.0.0.1:8080/x"
    )


def test_relative_paths_are_unchanged_with_and_without_auth():
    assert join_base("https://api.example/api", "orders", auth=True) == "https://api.example/api/orders"
    assert join_base("https://api.example/api", "/orders", auth=True) == "https://api.example/orders"
    assert join_base("https://api.example/api", "orders") == "https://api.example/api/orders"


def test_protocol_relative_paths_stay_refused():
    assert _reason("https://api.example", "//evil.example/x", auth=True) == "path is not an http(s) URL"
    assert _reason("https://api.example", "//evil.example/x", auth=False) == "path is not an http(s) URL"


def test_a_refusal_never_contains_credentials():
    reason = _reason("https://api.example", "https://evil.example/x?token=secret-token-9f3")
    assert reason == "path must stay on the base origin"
    assert "secret-token-9f3" not in reason


def test_leading_space_or_control_characters_cannot_smuggle_a_protocol_relative_url():
    # urlsplit strips leading C0 controls and spaces, so the "//" check must
    # use the parsed view; otherwise urljoin resolves a cross-origin URL.
    for prefix in (" ", "\t", "\r", "\n", "\x00", "\x1f"):
        assert _reason("https://api.example", f"{prefix}//evil.example/x") == "path is not an http(s) URL"
        with pytest.raises(HttpUrlError):
            join_base("https://api.example", f"{prefix}//evil.example/x")


def test_an_embedded_tab_cannot_smuggle_a_protocol_relative_url():
    assert _reason("https://api.example", "/\t/evil.example/x") == "path is not an http(s) URL"


def test_a_leading_space_before_an_absolute_url_still_checks_the_origin_with_auth():
    assert _reason("https://api.example", " https://evil.example/x") == "path must stay on the base origin"
    assert _reason("https://api.example", "\thttps://evil.example/x") == "path must stay on the base origin"
