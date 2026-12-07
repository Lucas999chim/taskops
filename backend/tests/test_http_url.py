"""join_base origin rules and the SSRF target guard for the http operator."""

from __future__ import annotations

import pytest

from app.config import get_settings
import socket

from app.services.http_url import HttpUrlError, ensure_public_target, join_base, pin_target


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


@pytest.fixture(autouse=True)
def _clean_target_env(monkeypatch):
    monkeypatch.delenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", raising=False)
    monkeypatch.delenv("HTTP_OPERATOR_ALLOWED_HOSTS", raising=False)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1/",
        "http://127.0.0.2:8080/x",
        "http://localhost/",
        "http://10.1.2.3/",
        "http://172.16.0.5/",
        "http://192.168.1.10/",
        "http://169.254.169.254/latest/meta-data/",
        "http://0.0.0.0/",
        "http://100.64.0.1/",
        "http://[::1]/",
        "http://[fc00::1]/",
        "http://[fe80::1]/",
        "http://[::ffff:127.0.0.1]/",
    ],
)
def test_private_loopback_link_local_and_reserved_targets_are_refused(url):
    with pytest.raises(HttpUrlError) as caught:
        ensure_public_target(url)
    assert caught.value.reason == "target address is not allowed"


def test_an_internal_hostname_is_refused_by_its_resolved_address():
    """``postgres`` is refused because it resolves into a private address."""
    with pytest.raises(HttpUrlError) as caught:
        ensure_public_target("http://postgres:5432/")
    assert caught.value.reason in {
        "target address is not allowed",
        "host postgres could not be resolved",
    }


def test_a_public_address_is_allowed():
    assert ensure_public_target("http://8.8.8.8/") is None


def test_private_networks_can_be_opted_in_explicitly(monkeypatch):
    monkeypatch.setenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", "1")
    get_settings.cache_clear()
    assert ensure_public_target("http://127.0.0.1:8080/hook") is None
    assert ensure_public_target("http://169.254.169.254/latest/meta-data/") is None


def test_an_allowed_host_or_cidr_bypasses_the_guard(monkeypatch):
    monkeypatch.setenv("HTTP_OPERATOR_ALLOWED_HOSTS", "postgres, 10.0.0.0/8, ::1")
    get_settings.cache_clear()
    assert ensure_public_target("http://postgres:5432/") is None
    assert ensure_public_target("http://10.20.30.40/") is None
    assert ensure_public_target("http://[::1]/") is None
    with pytest.raises(HttpUrlError):
        ensure_public_target("http://192.168.1.5/")


def test_a_non_http_url_is_refused():
    with pytest.raises(HttpUrlError):
        ensure_public_target("ftp://127.0.0.1/x")
    with pytest.raises(HttpUrlError):
        ensure_public_target("http://ada:secret@127.0.0.1/x")


def _fake_resolution(monkeypatch, first: str, second: str) -> list[str]:
    calls: list[str] = []

    def resolve(host: str, port: int, **kwargs: object):
        calls.append(host)
        address = first if len(calls) == 1 else second
        family = socket.AF_INET6 if ":" in address else socket.AF_INET
        return [(family, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (address, port))]

    monkeypatch.setattr(socket, "getaddrinfo", resolve)
    return calls


def test_a_hostname_is_pinned_to_the_address_that_was_validated(monkeypatch):
    """One resolution, one connection target: a second DNS answer cannot move it."""
    calls = _fake_resolution(monkeypatch, "93.184.216.34", "127.0.0.1")
    target = pin_target("http://rebind.test/orders?q=1")
    assert target.url == "http://93.184.216.34/orders?q=1"
    assert target.host_header == "rebind.test"
    assert target.sni_hostname is None
    assert calls == ["rebind.test"]


def test_a_tls_target_keeps_its_hostname_for_sni_and_certificates(monkeypatch):
    _fake_resolution(monkeypatch, "93.184.216.34", "127.0.0.1")
    target = pin_target("https://api.example:8443/v1")
    assert target.url == "https://93.184.216.34:8443/v1"
    assert target.host_header == "api.example:8443"
    assert target.sni_hostname == "api.example"


def test_an_ipv6_target_is_pinned_in_brackets(monkeypatch):
    _fake_resolution(monkeypatch, "2606:2800:220:1:248:1893:25c8:1946", "::1")
    target = pin_target("https://api.example/v1")
    assert target.url == "https://[2606:2800:220:1:248:1893:25c8:1946]/v1"


def test_an_allowlisted_hostname_still_pins_its_resolved_address(monkeypatch):
    monkeypatch.setenv("HTTP_OPERATOR_ALLOWED_HOSTS", "postgres")
    get_settings.cache_clear()
    calls = _fake_resolution(monkeypatch, "10.1.2.3", "8.8.8.8")
    target = pin_target("http://postgres:5432/db")
    assert target.url == "http://10.1.2.3:5432/db"
    assert target.host_header == "postgres:5432"
    assert calls == ["postgres"]


def test_an_opted_out_deployment_keeps_the_original_url(monkeypatch):
    monkeypatch.setenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", "1")
    get_settings.cache_clear()
    target = pin_target("http://127.0.0.1:8080/hook")
    assert target.url == "http://127.0.0.1:8080/hook"
    assert target.host_header is None


def test_a_request_resolves_its_hostname_once_and_connects_to_that_ip(monkeypatch):
    """Regression for DNS rebinding: the client never resolves the name again."""
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from app.services.http_call import build_call

    seen: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            seen.append(self.path)
            self.send_response(200)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, fmt: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]
    real = socket.getaddrinfo
    calls: list[str] = []

    def resolve(host: str, wanted_port: int, *args: object, **kwargs: object):
        if host == "rebind.test":
            calls.append(host)
            # A second answer would point the connection at an internal host.
            if len(calls) > 1:
                return real("169.254.169.254", wanted_port, *args, **kwargs)
            return real("127.0.0.1", wanted_port, *args, **kwargs)
        return real(host, wanted_port, *args, **kwargs)

    monkeypatch.setenv("HTTP_OPERATOR_ALLOWED_HOSTS", "rebind.test")
    get_settings.cache_clear()
    monkeypatch.setattr(socket, "getaddrinfo", resolve)
    call = build_call(base_url=f"http://rebind.test:{port}/", username=None, password=None)
    try:
        exchange = call.perform(
            method="GET",
            url=f"http://rebind.test:{port}/hook",
            headers=(),
            body=None,
            timeout_seconds=5,
            sink=__import__("io").BytesIO(),
            cancel=type("C", (), {"cancelled": False})(),
        )
    finally:
        call.close()
        server.shutdown()
        server.server_close()
    assert exchange.status_code == 200
    assert calls == ["rebind.test"], "the hostname was resolved more than once"
    assert seen == ["/hook"]
