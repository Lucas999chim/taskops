"""HTTP sensor operator: polling, matching, guards, and reschedule behaviour."""

from __future__ import annotations

import base64
import json
import math
import os
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest
from sqlalchemy import select, update

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.http_connection import HttpConnection
from app.models.runtime_counter import RUNTIME_COUNTER_ID, RuntimeCounter
from app.services.connection_refs import GateTarget
from app.services.logs import log_message
from app.services.operators.binding import HttpSeat
from app.services.operators.http_sensor import (
    MAX_PATTERN_LENGTH,
    HttpSensorRejected,
    _json_equal,
    check as check_http_sensor,
    parse_spec,
)
from app.worker import poll_once
from tests.rbac_helpers import (
    add_team_member,
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    login,
)

_PASSWORD = "s3cret-sensor-pass"
_TOKEN = base64.b64encode(f"etl:{_PASSWORD}".encode()).decode("ascii")


@pytest.fixture()
def node_mode(monkeypatch):
    for key, value in {
        "NODE_LEVEL_CONCURRENCY": "1",
        "NODE_CANCEL_POLL_MS": "50",
        "NODE_LEASE_TTL_SECONDS": "60",
        "NODE_MAX_PARALLEL_PER_RUN": "4",
        "WORKER_NODE_SLOTS": "4",
        "NODE_MAX_PARALLEL_GLOBAL": "16",
    }.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture(autouse=True)
def _allow_loopback(monkeypatch):
    """Tests run their mock HTTP servers on 127.0.0.1; the SSRF tests undo this."""
    monkeypatch.setenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", "1")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def _read_body(handler: BaseHTTPRequestHandler) -> bytes:
    length = handler.headers.get("Content-Length")
    if length is not None:
        return handler.rfile.read(int(length))
    if "chunked" not in handler.headers.get("Transfer-Encoding", "").lower():
        return b""
    chunks: list[bytes] = []
    while True:
        line = handler.rfile.readline()
        size = int(line.split(b";", 1)[0], 16)
        if size == 0:
            handler.rfile.readline()
            return b"".join(chunks)
        chunks.append(handler.rfile.read(size))
        handler.rfile.read(2)


class MockServer:
    """Tiny HTTP server with scripted responses and a request log."""

    def __init__(self, default: dict[str, Any] | None = None) -> None:
        self.lock = threading.Lock()
        self.requests: list[dict[str, Any]] = []
        self.queue: list[dict[str, Any]] = []
        self.default = default or {"code": 200, "body": b"ok"}
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def _handle(self) -> None:
                body = _read_body(self)
                with owner.lock:
                    owner.requests.append(
                        {
                            "method": self.command,
                            "path": self.path,
                            "authorization": self.headers.get("Authorization"),
                            "content_type": self.headers.get("Content-Type"),
                            "headers": {k.lower(): v for k, v in self.headers.items()},
                            "body": body,
                        }
                    )
                    spec = owner.queue.pop(0) if owner.queue else owner.default
                delay = float(spec.get("delay", 0))
                if delay:
                    time.sleep(delay)
                payload = spec.get("body", b"")
                code = int(spec.get("code", 200))
                self.send_response(code)
                self.send_header(
                    "Content-Type", str(spec.get("content_type", "application/json"))
                )
                headers = spec.get("headers") or {}
                for name, value in headers.items():
                    self.send_header(str(name), str(value))
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                if self.command != "HEAD":
                    try:
                        self.wfile.write(payload)
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        return

            do_GET = do_POST = do_HEAD = do_PUT = _handle

            def log_message(self, fmt: str, *args: object) -> None:
                return

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def origin(self) -> str:
        host, port = self.httpd.server_address[:2]
        return f"http://{host}:{port}"

    def push(self, **spec: Any) -> None:
        with self.lock:
            self.queue.append(spec)

    def stop(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture()
def servers():
    created: list[MockServer] = []

    def make(default: dict[str, Any] | None = None) -> MockServer:
        server = MockServer(default)
        created.append(server)
        return server

    yield make
    for server in created:
        server.stop()


def _connection(client, name: str, base_url: str, *, auth: bool = False, **extra: Any) -> dict:
    body: dict[str, Any] = {"name": name, "base_url": base_url, **extra}
    if auth:
        body.update({"username": "etl", "password": _PASSWORD})
    response = client.post("/http-connections", json=body)
    assert response.status_code == 201, response.text
    return response.json()


def _publish(client, name: str, nodes: list[dict], edges: list[dict] | None = None) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 4})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": {"nodes": nodes, "edges": edges or []}},
    )
    assert version.status_code == 201, version.text
    return dag_id


def _node(
    node_id: str,
    operator: str,
    config: dict,
    **extra: object,
) -> dict:
    node = {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": config,
    }
    node.update(extra)
    return node


def _sensor_node(config: dict, *, node_id: str = "watch", publish: bool = True) -> dict:
    return _node(
        node_id,
        "http_sensor",
        config,
        pass_output_to_downstream=publish,
    )


def _trigger(client, dag_id: int, inputs: dict | None = None) -> int:
    payload = {} if inputs is None else {"inputs": inputs}
    response = client.post(f"/dags/{dag_id}/trigger", json=payload)
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def _attempt(body: dict, node_id: str = "watch") -> dict:
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _log(client, run_id: int, attempt_id: int) -> tuple[str, list[str]]:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    content = response.json()["content"]
    return content, [log_message(line) for line in content.splitlines()]


def _xcom(client, run_id: int, attempt_id: int) -> dict:
    response = client.get(f"/runs/{run_id}/xcom")
    assert response.status_code == 200, response.text
    row = next(item for item in response.json()["attempts"] if item["attempt_id"] == attempt_id)
    assert row["xcom"]["status"] == "ok", row["xcom"]
    return row["xcom"]["values"]


def _wake_attempt(attempt_id: int, *, seconds_ago: int = 1) -> None:
    with get_session_factory()() as session:
        session.execute(
            update(Attempt)
            .where(Attempt.id == attempt_id)
            .values(
                reschedule_at=datetime.now(timezone.utc) - timedelta(seconds=seconds_ago)
            )
        )
        session.commit()


def _wait_for_status(client, run_id: int, statuses: set[str], polls: int = 12) -> dict:
    body = client.get(f"/runs/{run_id}").json()
    for _ in range(polls):
        if body["status"] in statuses:
            return body
        poll_once()
        body = client.get(f"/runs/{run_id}").json()
    return body


def _hidden(text: str) -> None:
    assert _PASSWORD not in text
    assert _TOKEN not in text
    assert f"Basic {_TOKEN}" not in text


def test_parse_spec_defaults_and_normalization():
    spec = parse_spec({"http_connection": "api", "path": "/health"})
    assert spec.method == "GET"
    assert spec.expected.codes == frozenset({200})
    assert spec.expected_text == "200"
    assert spec.check_mode == "status_only"
    assert spec.poke_interval_seconds == 30
    assert spec.request_timeout_seconds == 15.0
    assert spec.headers == ()
    assert spec.body is None

    full = parse_spec(
        {
            "http_connection": 7,
            "method": "post",
            "path": "/jobs",
            "headers": '{"X-A": "1"}',
            "body": {"a": 1},
            "expected_status": "200, 202",
            "response_check_mode": "json_path_equals",
            "json_path": "data.items.0.status",
            "expected_value": "completed",
            "poke_interval_seconds": 5,
            "request_timeout_seconds": 60,
        }
    )
    assert full.connection == "7"
    assert full.method == "POST"
    assert full.headers == (("X-A", "1"),)
    assert full.body == b'{"a":1}'
    assert full.expected.codes == frozenset({200, 202})
    assert full.json_path == ("data", "items", "0", "status")
    assert full.expected_value == "completed"
    assert full.poke_interval_seconds == 5
    assert full.request_timeout_seconds == 60.0

    regex = parse_spec(
        {
            "http_connection": "api",
            "path": "/status",
            "response_check_mode": "regex",
            "pattern": r"ready-\d+",
            "headers": [{"name": "X-Trace", "value": "v"}],
            "body": '{"template": "{{ input.x }}"}',
            "expected_status": "2xx",
            "poke_interval_seconds": 3600,
        }
    )
    assert regex.pattern is not None and regex.pattern.search("ready-12")
    assert regex.headers == (("X-Trace", "v"),)
    assert regex.expected.codes == frozenset(range(200, 300))


@pytest.mark.parametrize(
    "patch",
    [
        {"http_connection": ""},
        {"http_connection": True},
        {"path": ""},
        {"path": None},
        {"method": "PUT"},
        {"method": "DELETE"},
        {"expected_status": "abc"},
        {"response_check_mode": "all_rows"},
        {"response_check_mode": "json_path_equals", "json_path": "data.status"},
        {"response_check_mode": "json_path_equals", "json_path": "data..status", "expected_value": "x"},
        {"response_check_mode": "json_path_equals", "json_path": "data.status", "expected_value": "  "},
        {"response_check_mode": "regex"},
        {"response_check_mode": "regex", "pattern": "("},
        {"response_check_mode": "regex", "pattern": "(?=ready)"},
        {"response_check_mode": "regex", "pattern": "(?!ready)"},
        {"response_check_mode": "regex", "pattern": "(?<=ready)"},
        {"response_check_mode": "regex", "pattern": "(?<!ready)"},
        {"response_check_mode": "regex", "pattern": r"(a)\1"},
        {"response_check_mode": "regex", "pattern": r"\k<name>"},
        {"response_check_mode": "regex", "pattern": "a" * (MAX_PATTERN_LENGTH + 1)},
        {"poke_interval_seconds": 4},
        {"poke_interval_seconds": 3601},
        {"poke_interval_seconds": 30.5},
        {"poke_interval_seconds": True},
        {"poke_interval_seconds": "30"},
        {"poke_interval_seconds": math.nan},
        {"request_timeout_seconds": 0},
        {"request_timeout_seconds": 60.1},
        {"request_timeout_seconds": True},
        {"request_timeout_seconds": math.inf},
        {"headers": "not json"},
        {"headers": "[" * 2000 + "]" * 2000},
        {"headers": '{"X": 1}'},
        {"headers": {"X": "bad\nvalue"}},
        {"body": object()},
        {
            "response_check_mode": "json_path_equals",
            "json_path": "data.value",
            "expected_value": "NaN",
        },
        {
            "response_check_mode": "json_path_equals",
            "json_path": "data.value",
            "expected_value": "Infinity",
        },
        {
            "response_check_mode": "json_path_equals",
            "json_path": "data.value",
            "expected_value": "-Infinity",
        },
        {
            "response_check_mode": "json_path_equals",
            "json_path": "data.value",
            "expected_value": "1e999",
        },
        {
            "response_check_mode": "json_path_equals",
            "json_path": "data.value",
            "expected_value": "[NaN]",
        },
        {
            "response_check_mode": "json_path_equals",
            "json_path": "data.value",
            "expected_value": '{"v": Infinity}',
        },
    ],
)
def test_parse_spec_rejects_invalid_config(patch):
    base: dict[str, object] = {"http_connection": "api", "path": "/status"}
    base.update(patch)
    with pytest.raises(HttpSensorRejected):
        parse_spec(base)


@pytest.mark.parametrize(
    ("pattern", "fragment"),
    [
        ("(?=ready)", "lookahead"),
        ("(?!ready)", "lookahead"),
        ("(?<=ready)", "lookbehind"),
        ("(?<!ready)", "lookbehind"),
        ("(?P=name)", "backreferences"),
        (r"(a)\1", "backreferences"),
        (r"\1", "backreferences"),
        (r"\k<name>", "backreferences"),
    ],
)
def test_parse_spec_explains_unsupported_re2_syntax(pattern, fragment):
    with pytest.raises(HttpSensorRejected) as excinfo:
        parse_spec(
            {
                "http_connection": "api",
                "path": "/status",
                "response_check_mode": "regex",
                "pattern": pattern,
            }
        )
    reason = excinfo.value.reason
    assert "linear-time regex syntax" in reason
    assert fragment in reason


def test_parse_spec_does_not_misclassify_invalid_escape_as_backreference():
    with pytest.raises(HttpSensorRejected) as excinfo:
        parse_spec(
            {
                "http_connection": "api",
                "path": "/status",
                "response_check_mode": "regex",
                "pattern": r"\8",
            }
        )
    reason = excinfo.value.reason
    assert reason.startswith("invalid linear-time RE2 pattern: ")
    assert "invalid escape sequence: \\8" in reason
    assert "backreferences" not in reason


def test_invalid_newline_pattern_does_not_write_forged_re2_stderr(capfd):
    with pytest.raises(HttpSensorRejected) as excinfo:
        parse_spec(
            {
                "http_connection": "api",
                "path": "/status",
                "response_check_mode": "regex",
                "pattern": "(\nforged-log-line",
            }
        )
    assert "missing )" in excinfo.value.reason
    captured = capfd.readouterr()
    assert "re2.cc" not in captured.err
    assert "Error parsing" not in captured.err


def test_parse_spec_reports_re2_syntax_error_detail():
    with pytest.raises(HttpSensorRejected) as excinfo:
        parse_spec(
            {
                "http_connection": "api",
                "path": "/status",
                "response_check_mode": "regex",
                "pattern": "(",
            }
        )
    reason = excinfo.value.reason
    assert reason.startswith("invalid linear-time RE2 pattern: ")
    assert "missing )" in reason


def test_check_reports_re2_backtracking_hint_before_connection_lookup():
    reason = check_http_sensor(
        {
            "http_connection": "api",
            "path": "/status",
            "response_check_mode": "regex",
            "pattern": "(?=ready)",
        },
        None,  # type: ignore[arg-type]
    )
    assert reason == (
        "http_sensor: RE2 does not support lookahead, lookbehind, or backreferences; "
        "use linear-time regex syntax"
    )


def test_parse_spec_keeps_deeply_nested_expected_value():
    deep = "[" * 2000 + "]" * 2000
    spec = parse_spec(
        {
            "http_connection": "api",
            "path": "/status",
            "response_check_mode": "json_path_equals",
            "json_path": "data.value",
            "expected_value": deep,
        }
    )
    assert spec.expected_value is not None


def test_expected_value_treats_recursion_error_as_json_text(monkeypatch):
    from types import SimpleNamespace

    from app.services.operators import http_sensor

    def broken_loads(*_args: object, **_kwargs: object) -> object:
        raise RecursionError("nested too deeply")

    monkeypatch.setattr(
        http_sensor,
        "json",
        SimpleNamespace(
            JSONDecodeError=json.JSONDecodeError,
            loads=broken_loads,
            dumps=json.dumps,
        ),
    )
    spec = parse_spec(
        {
            "http_connection": "api",
            "path": "/status",
            "response_check_mode": "json_path_equals",
            "json_path": "data.value",
            "expected_value": "completed",
        }
    )
    assert spec.expected_value == "completed"
    assert http_sensor._xcom_body("plain body", truncated=False) == "plain body"


def test_classify_treats_recursion_error_as_pending(monkeypatch):
    from types import SimpleNamespace

    from app.services.operators import http_sensor

    def broken_loads(*_args: object, **_kwargs: object) -> object:
        raise RecursionError("nested too deeply")

    monkeypatch.setattr(
        http_sensor,
        "json",
        SimpleNamespace(
            JSONDecodeError=json.JSONDecodeError,
            loads=broken_loads,
            dumps=json.dumps,
        ),
    )
    spec = parse_spec(
        {
            "http_connection": "api",
            "path": "/status",
            "response_check_mode": "json_path_equals",
            "json_path": "data.value",
            "expected_value": "completed",
        }
    )
    result = http_sensor._classify(
        spec,
        SimpleNamespace(status_code=200, truncated=False),
        b'{"data":{"value":"completed"}}',
    )
    assert result.kind == "pending"
    assert result.summary == "response is not valid JSON"


def _child_pids() -> set[int]:
    own = os.getpid()
    children: set[int] = set()
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/stat", encoding="utf-8") as handle:
                stat = handle.read()
            ppid = int(stat.rsplit(")", 1)[1].split()[1])
        except (OSError, ValueError, IndexError):
            continue
        if ppid == own:
            children.add(int(entry))
    return children


def _regex_spec(pattern: str):
    return parse_spec(
        {
            "http_connection": "api",
            "path": "/status",
            "response_check_mode": "regex",
            "pattern": pattern,
        }
    )


def test_redos_pattern_is_linear_time_and_spawns_no_worker():
    spec = _regex_spec("(a+)+$")
    assert spec.pattern is not None
    text = "a" * 65535 + "!"
    outcome: dict[str, object] = {}

    def run() -> None:
        assert spec.pattern is not None
        started = time.monotonic()
        outcome["matched"] = spec.pattern.search(text)
        outcome["elapsed"] = time.monotonic() - started

    before = _child_pids()
    worker = threading.Thread(target=run, name="re2-linear-test")
    worker.start()
    worker.join(5.0)
    assert not worker.is_alive(), "RE2 match blocked its caller thread"
    assert outcome["matched"] is None
    assert float(outcome["elapsed"]) < 1.0
    assert _child_pids() - before == set()


def test_regex_pattern_matches_and_rejects_without_subprocess():
    spec = _regex_spec(r"ready-\d+")
    assert spec.pattern is not None
    assert spec.pattern.search("status: ready-42") is not None
    assert spec.pattern.search("status: pending") is None


def test_status_only_parks_without_slot_then_succeeds_and_publishes_xcom(
    client, node_mode, servers
):
    server = servers()
    server.push(code=202, body=b'{"state":"pending"}')
    server.push(code=200, body=b'{"state":"completed"}')
    _connection(client, "poll-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-status",
        [
            _sensor_node(
                {
                    "http_connection": "poll-api",
                    "method": "GET",
                    "path": "/jobs/42?token=secret-query",
                    "expected_status": "200",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running"
    watch = _attempt(body)
    assert watch["status"] == "rescheduled"
    assert "status 202" in watch["reschedule_summary"]
    assert watch["reschedule_at"] is not None
    with get_session_factory()() as session:
        attempt = session.get(Attempt, watch["id"])
        assert attempt is not None
        assert attempt.status == AttemptStatus.RESCHEDULED
        assert attempt.lease_owner is None
        assert attempt.lease_expires_at is None
        counter = session.get(RuntimeCounter, RUNTIME_COUNTER_ID)
        assert counter is not None
        assert counter.running_nodes == 0

    content, messages = _log(client, run_id, watch["id"])
    assert "started http_sensor" in messages
    assert "running http_sensor: GET /jobs/42?…" in messages
    assert "rescheduled (round 1)" in content
    assert "secret-query" not in content
    assert len(server.requests) == 1
    assert server.requests[0]["path"] == "/jobs/42?token=secret-query"

    _wake_attempt(watch["id"])
    body = _wait_for_status(client, run_id, {"success", "failed"})
    assert body["status"] == "success", body
    watch = _attempt(body)
    assert watch["status"] == "success"
    assert len(server.requests) == 2
    values = _xcom(client, run_id, watch["id"])
    assert values == {
        "status_code": 200,
        "body": '{"state":"completed"}',
        "matched": True,
    }
    _content, messages = _log(client, run_id, watch["id"])
    assert any("http_sensor exited with code 0" in line for line in messages)


def test_json_path_equals_parks_then_succeeds(client, node_mode, servers):
    server = servers()
    server.push(code=200, body=b'{"data":{"status":"pending"}}')
    server.push(code=200, body=b'{"data":{"status":"completed","count":2}}')
    _connection(client, "json-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-json",
        [
            _sensor_node(
                {
                    "http_connection": "json-api",
                    "path": "/status",
                    "response_check_mode": "json_path_equals",
                    "json_path": "data.status",
                    "expected_value": "completed",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    watch = _attempt(client.get(f"/runs/{run_id}").json())
    assert watch["status"] == "rescheduled"
    assert "data.status" in watch["reschedule_summary"]

    _wake_attempt(watch["id"])
    body = _wait_for_status(client, run_id, {"success", "failed"})
    assert body["status"] == "success", body
    watch = _attempt(body)
    values = _xcom(client, run_id, watch["id"])
    assert values["status_code"] == 200
    assert values["body"] == '{"data":{"status":"completed","count":2}}'
    assert values["matched"] is True


def test_json_path_equals_numeric_bool_strictness_and_invalid_json(client, node_mode, servers):
    server = servers()
    server.push(code=200, body=b"not json at all")
    server.push(code=200, body=b'{"data":{"ready":true}}')
    server.push(code=200, body=b'{"data":{"ready":1}}')
    _connection(client, "strict-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-jsons",
        [
            _sensor_node(
                {
                    "http_connection": "strict-api",
                    "path": "/status",
                    "response_check_mode": "json_path_equals",
                    "json_path": "data.ready",
                    "expected_value": "true",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    watch = _attempt(client.get(f"/runs/{run_id}").json())
    assert watch["status"] == "rescheduled"
    assert "not valid JSON" in watch["reschedule_summary"]

    _wake_attempt(watch["id"])
    body = _wait_for_status(client, run_id, {"success", "failed"}, polls=4)
    # The second poke is JSON true, matching the JSON true expectation.
    assert body["status"] == "success", body

    with get_session_factory()() as session:
        row = session.get(HttpConnection, _connection_id(client, "strict-api"))
        assert row is not None
    # JSON true and JSON 1 must not compare equal.
    assert _json_equal(True, True)
    assert not _json_equal(1, True)
    assert not _json_equal(True, 1)
    assert _json_equal(1, 1.0)
    assert _json_equal({"a": [1, None]}, {"a": [1, None]})


def test_json_equal_handles_deep_nesting_without_recursion_errors():
    def nested(depth: int, leaf: object) -> object:
        value = leaf
        for _ in range(depth):
            value = [value]
        return value

    left = nested(20_000, 1)
    assert _json_equal(left, nested(20_000, 1))
    assert not _json_equal(left, nested(20_000, 2))

    left_dict: object = {"leaf": True}
    right_dict: object = {"leaf": True}
    for _ in range(5_000):
        left_dict = {"next": left_dict}
        right_dict = {"next": right_dict}
    assert _json_equal(left_dict, right_dict)
    assert not _json_equal(left_dict, {"next": right_dict, "extra": 1})


def _connection_id(client, name: str) -> int:
    for row in client.get("/http-connections").json():
        if row["name"] == name:
            return int(row["id"])
    raise AssertionError(name)


def test_regex_mode_matches_and_large_bodies_are_bounded(client, node_mode, servers):
    server = servers()
    server.push(code=200, body=b'{"state":"PENDING"}')
    server.push(code=200, body=b"prefix NEEDLE " + b"a" * 200_000)
    _connection(client, "regex-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-regex",
        [
            _sensor_node(
                {
                    "http_connection": "regex-api",
                    "path": "/status",
                    "response_check_mode": "regex",
                    "pattern": r"NEEDLE",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    watch = _attempt(client.get(f"/runs/{run_id}").json())
    assert watch["status"] == "rescheduled"
    assert "pattern did not match" in watch["reschedule_summary"]

    _wake_attempt(watch["id"])
    body = _wait_for_status(client, run_id, {"success", "failed"})
    assert body["status"] == "success", body
    watch = _attempt(body)
    values = _xcom(client, run_id, watch["id"])
    assert values["matched"] is True
    assert len(values["body"]) == 4096
    assert values["body"].startswith("prefix NEEDLE ")


def test_regex_body_match_beyond_byte_cap_is_not_matched(client, node_mode, servers):
    server = servers(default={"code": 200, "body": b"a" * 70_000 + b"NEEDLE"})
    _connection(client, "cap-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-cap",
        [
            _sensor_node(
                {
                    "http_connection": "cap-api",
                    "path": "/status",
                    "response_check_mode": "regex",
                    "pattern": "NEEDLE",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    watch = _attempt(client.get(f"/runs/{run_id}").json())
    assert watch["status"] == "rescheduled"
    assert "pattern did not match" in watch["reschedule_summary"]


def test_redos_pattern_completes_linearly_as_not_matched(client, node_mode, servers):
    server = servers(default={"code": 200, "body": b"a" * 20000 + b"!"})
    _connection(client, "redos-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-redos",
        [
            _sensor_node(
                {
                    "http_connection": "redos-api",
                    "path": "/status",
                    "response_check_mode": "regex",
                    "pattern": "(a+)+$",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    started = time.monotonic()
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    elapsed = time.monotonic() - started
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running", body
    watch = _attempt(body)
    assert watch["status"] == "rescheduled"
    assert "pattern did not match" in watch["reschedule_summary"]
    _content, messages = _log(client, run_id, watch["id"])
    assert not any("failed" in message for message in messages)
    assert elapsed < 10.0


def test_debug_preview_redos_pattern_completes_linearly(client, node_mode, servers):
    server = servers(default={"code": 200, "body": b"a" * 20000 + b"!"})
    _connection(client, "redos-preview-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-redos-preview",
        [
            _sensor_node(
                {
                    "http_connection": "redos-preview-api",
                    "path": "/status",
                    "response_check_mode": "regex",
                    "pattern": "(a+)+$",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    started = time.monotonic()
    response = client.post(f"/dags/{dag_id}/debug", json={})
    elapsed = time.monotonic() - started
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["status"] == "success", body
    watch = _attempt(body)
    assert watch["status"] == "success"
    content, _messages = _log(client, body["id"], watch["id"])
    assert "preview: reschedule requested; debug/try run does not wait" in content
    assert elapsed < 10.0


def test_dry_run_reports_unsupported_re2_pattern(client, servers):
    server = servers(default={"code": 200, "body": b"ready"})
    _connection(client, "dry-re2-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-dry-re2",
        [
            _sensor_node(
                {
                    "http_connection": "dry-re2-api",
                    "path": "/status",
                    "response_check_mode": "regex",
                    "pattern": "(?=ready)",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    response = client.post(f"/dags/{dag_id}/dry-run", json={})
    assert response.status_code == 201, response.text
    body = client.get(f"/runs/{response.json()['id']}").json()
    assert body["status"] == "failed", body
    watch = _attempt(body)
    content, _messages = _log(client, body["id"], watch["id"])
    assert (
        "dry-run: http_sensor: RE2 does not support lookahead, lookbehind, or "
        "backreferences; use linear-time regex syntax"
    ) in content
    assert server.requests == []


def test_runtime_refuses_unsupported_re2_pattern_before_request(
    client, node_mode, servers
):
    server = servers()
    _connection(client, "runtime-re2-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-runtime-re2",
        [
            _sensor_node(
                {
                    "http_connection": "runtime-re2-api",
                    "path": "/status",
                    "response_check_mode": "regex",
                    "pattern": r"(a)\1",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    body = _wait_for_status(client, run_id, {"failed", "success"})
    assert body["status"] == "failed", body
    watch = _attempt(body)
    _content, messages = _log(client, run_id, watch["id"])
    assert any(
        "http_sensor failed: RE2 does not support lookahead, lookbehind, or "
        "backreferences; use linear-time regex syntax" in message
        for message in messages
    ), messages
    assert server.requests == []


def test_xcom_body_strips_nul_bytes_for_postgres(client, node_mode, servers):
    server = servers(default={"code": 200, "body": b"ok\x00done\x00"})
    _connection(client, "nul-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-nul",
        [
            _sensor_node(
                {
                    "http_connection": "nul-api",
                    "path": "/status",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    body = _wait_for_status(client, run_id, {"success", "failed"})
    assert body["status"] == "success", body
    watch = _attempt(body)
    values = _xcom(client, run_id, watch["id"])
    assert values["body"] == "okdone"


def test_deeply_nested_json_body_does_not_crash(client, node_mode, servers):
    deep = b"[" * 2500 + b"]" * 2500
    server = servers(default={"code": 200, "body": deep})
    _connection(client, "deep-json-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-deep-json-body",
        [
            _sensor_node(
                {
                    "http_connection": "deep-json-api",
                    "path": "/status",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    body = _wait_for_status(client, run_id, {"success", "failed"})
    assert body["status"] == "success", body
    watch = _attempt(body)
    values = _xcom(client, run_id, watch["id"])
    assert values["body"].startswith("[[[[")
    assert len(values["body"]) == 4096

    json_dag = _publish(
        client,
        "http-sensor-deep-json-check",
        [
            _sensor_node(
                {
                    "http_connection": "deep-json-api",
                    "path": "/status",
                    "response_check_mode": "json_path_equals",
                    "json_path": "data.status",
                    "expected_value": "completed",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    json_run = _trigger(client, json_dag)
    assert poll_once() is not None
    json_watch = _attempt(client.get(f"/runs/{json_run}").json())
    assert json_watch["status"] == "rescheduled"
    assert json_watch["reschedule_summary"]


def test_post_sends_headers_and_templated_body(client, node_mode, servers):
    server = servers()
    name = "api-{{ input.region }}"
    _connection(client, name, server.origin)
    dag_id = _publish(
        client,
        "http-sensor-post",
        [
            {
                "id": "start",
                "operator": "start",
                "display_name": "Start",
                "config": {},
                "inputs": [
                    {"name": "region", "type": "string", "required": True},
                    {"name": "who", "type": "string", "required": True},
                ],
            },
            _sensor_node(
                {
                    "http_connection": name,
                    "method": "POST",
                    "path": "/{{ input.region }}?who={{ input.who }}",
                    "headers": '{"X-Trace": "{{ input.who }}", "Content-Type": "application/json"}',
                    "body": '{"region": "{{ input.region }}", "who": "{{ input.who }}"}',
                    "expected_status": "200,201",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            ),
        ],
        [{"source": "start", "target": "watch"}],
    )
    run_id = _trigger(client, dag_id, {"region": "eu", "who": "ada"})
    body = _wait_for_status(client, run_id, {"success", "failed"})
    assert body["status"] == "success", body
    assert len(server.requests) == 1
    request = server.requests[0]
    assert request["method"] == "POST"
    assert request["path"] == "/eu?who=ada"
    assert request["headers"]["x-trace"] == "ada"
    assert request["headers"]["content-type"] == "application/json"
    assert json.loads(request["body"]) == {"region": "eu", "who": "ada"}
    content, _messages = _log(client, run_id, _attempt(body)["id"])
    assert "who=ada" not in content


def test_slow_response_timeout_is_a_pending_poke(client, node_mode, servers):
    server = servers(default={"code": 200, "body": b"ok", "delay": 5})
    _connection(client, "slow-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-slow",
        [
            _sensor_node(
                {
                    "http_connection": "slow-api",
                    "path": "/status",
                    "poke_interval_seconds": 5,
                    "request_timeout_seconds": 0.2,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    started = time.monotonic()
    assert poll_once() is not None
    elapsed = time.monotonic() - started
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running"
    watch = _attempt(body)
    assert watch["status"] == "rescheduled"
    assert "connection timed out" in watch["reschedule_summary"]
    assert elapsed < 3.0


def test_timeout_expires_cleanly(client, node_mode, servers):
    server = servers(default={"code": 202, "body": b'{"state":"pending"}'})
    _connection(client, "pending-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-timeout",
        [
            _sensor_node(
                {
                    "http_connection": "pending-api",
                    "path": "/status",
                    "expected_status": "200",
                    "poke_interval_seconds": 5,
                    # Node mode spawns a cold Python child per poke; keep the
                    # deadline well above child startup so the first poke is
                    # not failed by its own timeout on a loaded CI runner.
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    watch = _attempt(client.get(f"/runs/{run_id}").json())
    assert watch["status"] == "rescheduled"

    with get_session_factory()() as session:
        session.execute(
            update(Attempt)
            .where(Attempt.id == watch["id"])
            # Move the original deadline into the past: the parked attempt is
            # now expired even though it started with a generous timeout.
            .values(first_started_at=datetime.now(timezone.utc) - timedelta(seconds=60))
        )
        session.commit()
    body = _wait_for_status(client, run_id, {"failed", "cancelled", "success"})
    assert body["status"] == "failed", body
    watch = _attempt(body)
    assert watch["status"] == "failed"
    assert watch["error_summary"] == "wait timeout: deadline reached before the next wake"
    content, _messages = _log(client, run_id, watch["id"])
    assert "wait timeout: deadline reached before the next wake" in content
    assert "timeout" in content


def test_debug_previews_one_poke_and_try_run_pokes_once(client, node_mode, servers):
    server = servers(default={"code": 202, "body": b'{"state":"pending"}'})
    _connection(client, "preview-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-preview",
        [
            _sensor_node(
                {
                    "http_connection": "preview-api",
                    "path": "/status",
                    "expected_status": "200",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    debug = client.post(f"/dags/{dag_id}/debug", json={})
    assert debug.status_code == 201, debug.text
    body = debug.json()
    assert body["status"] == "success", body
    watch = _attempt(body)
    assert watch["status"] == "success"
    content, _messages = _log(client, body["id"], watch["id"])
    assert "preview: reschedule requested; debug/try run does not wait" in content
    assert len(server.requests) == 1

    tried = client.post(f"/dags/{dag_id}/try-run", json={"node_id": "watch"})
    assert tried.status_code == 201, tried.text
    trial_id = int(tried.json()["id"])
    # Try-run queues the single-node debug preview; one worker poll runs one poke.
    assert poll_once() is not None
    trial = client.get(f"/runs/{trial_id}").json()
    assert trial["status"] == "success", trial
    assert len(server.requests) == 2

    server.default = {"code": 200, "body": b'{"state":"completed"}'}
    matched = client.post(f"/dags/{dag_id}/debug", json={})
    assert matched.status_code == 201, matched.text
    matched_body = matched.json()
    assert matched_body["status"] == "success", matched_body
    assert len(server.requests) == 3
    values = _xcom(client, matched_body["id"], _attempt(matched_body)["id"])
    assert values["status_code"] == 200
    assert values["matched"] is True


def test_ssrf_guard_refuses_private_and_metadata_targets(client, node_mode, servers, monkeypatch):
    monkeypatch.setenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", "0")
    monkeypatch.setenv("HTTP_OPERATOR_ALLOWED_HOSTS", "")
    get_settings.cache_clear()
    server = servers()
    _connection(client, "private-api", server.origin)
    dag_id = _publish(
        client,
        "http-sensor-ssrf",
        [_sensor_node({"http_connection": "private-api", "path": "/status"})],
    )
    run_id = _trigger(client, dag_id)
    body = _wait_for_status(client, run_id, {"failed", "success"})
    assert body["status"] == "failed", body
    watch = _attempt(body)
    assert watch["status"] == "failed"
    content, messages = _log(client, run_id, watch["id"])
    assert "http_sensor failed: target address is not allowed" in messages
    assert server.requests == []
    _hidden(content)

    created = client.post(
        "/http-connections",
        json={"name": "metadata-api", "base_url": "http://169.254.169.254"},
    )
    assert created.status_code == 201, created.text
    metadata_dag = _publish(
        client,
        "http-sensor-metadata",
        [
            _sensor_node(
                {
                    "http_connection": "metadata-api",
                    "path": "/latest/meta-data/",
                },
                node_id="meta",
            )
        ],
    )
    meta_run = _trigger(client, metadata_dag)
    meta_body = _wait_for_status(client, meta_run, {"failed", "success"})
    assert meta_body["status"] == "failed", meta_body
    _content, meta_messages = _log(
        client, meta_run, _attempt(meta_body, "meta")["id"]
    )
    assert "http_sensor failed: target address is not allowed" in meta_messages


def test_base_origin_guard_and_unauthenticated_cross_origin(client, node_mode, servers):
    base = servers()
    other = servers()
    _connection(client, "auth-api", f"{base.origin}/api", auth=True)
    refused_dag = _publish(
        client,
        "http-sensor-origin",
        [
            _sensor_node(
                {
                    "http_connection": "auth-api",
                    "path": f"{other.origin}/steal",
                }
            )
        ],
    )
    run_id = _trigger(client, refused_dag)
    body = _wait_for_status(client, run_id, {"failed", "success"})
    assert body["status"] == "failed", body
    content, messages = _log(client, run_id, _attempt(body)["id"])
    assert "http_sensor failed: path must stay on the base origin" in messages
    assert base.requests == []
    assert other.requests == []
    _hidden(content)

    _connection(client, "open-api", f"{base.origin}/api")
    allowed_dag = _publish(
        client,
        "http-sensor-open-origin",
        [
            _sensor_node(
                {
                    "http_connection": "open-api",
                    "path": f"{other.origin}/free",
                }
            )
        ],
    )
    allowed_run = _trigger(client, allowed_dag)
    allowed = _wait_for_status(client, allowed_run, {"failed", "success"})
    assert allowed["status"] == "success", allowed
    assert base.requests == []
    assert len(other.requests) == 1
    assert other.requests[0]["path"] == "/free"
    assert other.requests[0]["authorization"] is None


def test_redirects_are_never_followed(client, node_mode, servers):
    first = servers()
    second = servers()
    first.push(code=302, body=b"", headers={"Location": f"{second.origin}/target"})
    _connection(client, "redirect-api", first.origin)
    dag_id = _publish(
        client,
        "http-sensor-redirect",
        [
            _sensor_node(
                {
                    "http_connection": "redirect-api",
                    "path": "/start",
                    "expected_status": "200",
                    "poke_interval_seconds": 5,
                    "timeout_seconds": 30,
                }
            )
        ],
    )
    run_id = _trigger(client, dag_id)
    assert poll_once() is not None
    watch = _attempt(client.get(f"/runs/{run_id}").json())
    assert watch["status"] == "rescheduled"
    assert "status 302" in watch["reschedule_summary"]
    assert len(first.requests) == 1
    assert second.requests == []


def test_missing_connection_and_bad_credentials_fail_without_leaking(
    client, node_mode, servers
):
    dag_id = _publish(
        client,
        "http-sensor-missing",
        [_sensor_node({"http_connection": "ghost", "path": "/status"})],
    )
    run_id = _trigger(client, dag_id)
    body = _wait_for_status(client, run_id, {"failed", "success"})
    assert body["status"] == "failed", body
    _content, messages = _log(client, run_id, _attempt(body)["id"])
    assert "http_sensor failed: http connection not found" in messages

    server = servers()
    _connection(client, "broken-api", server.origin, auth=True)
    with get_session_factory()() as session:
        row = session.scalar(
            select(HttpConnection).where(HttpConnection.name == "broken-api")
        )
        assert row is not None
        row.password_ciphertext = "not-a-fernet-token"
        session.commit()
    broken_dag = _publish(
        client,
        "http-sensor-broken",
        [_sensor_node({"http_connection": "broken-api", "path": "/status"}, node_id="call")],
    )
    broken_run = _trigger(client, broken_dag)
    broken = _wait_for_status(client, broken_run, {"failed", "success"})
    assert broken["status"] == "failed", broken
    content, broken_messages = _log(client, broken_run, _attempt(broken, "call")["id"])
    assert "http_sensor failed: credential decrypt failed" in broken_messages
    assert "not-a-fernet-token" not in content
    assert server.requests == []


def test_connection_delete_is_blocked_by_http_sensor_reference(client):
    connection = _connection(client, "Referenced Sensor API", "https://api.example.com")
    dag_id = _publish(
        client,
        "http-sensor-owner",
        [
            _sensor_node(
                {
                    "http_connection": str(connection["id"]),
                    "path": "/status",
                }
            )
        ],
    )
    refused = client.delete(f"/http-connections/{connection['id']}")
    assert refused.status_code == 409, refused.text
    tasks = refused.json()["detail"]["tasks"]
    assert {"id": dag_id, "name": "http-sensor-owner"} in tasks


def test_export_import_and_clone_keep_http_sensor_reference(client):
    connection = _connection(client, "Transfer Sensor API", "https://transfer.example.com")
    dag_id = _publish(
        client,
        "http-sensor-transfer",
        [
            _sensor_node(
                {
                    "http_connection": str(connection["id"]),
                    "method": "GET",
                    "path": "/status",
                    "response_check_mode": "json_path_equals",
                    "json_path": "data.status",
                    "expected_value": "completed",
                    "poke_interval_seconds": 10,
                    "request_timeout_seconds": 20,
                }
            )
        ],
    )
    exported_response = client.get(f"/dags/{dag_id}/export")
    assert exported_response.status_code == 200, exported_response.text
    exported = exported_response.json()
    assert exported["definition"]["nodes"][0]["operator"] == "http_sensor"
    assert exported["definition"]["nodes"][0]["config"]["http_connection"] == str(
        connection["id"]
    )
    refs = exported["connection_refs"]
    assert any(
        entry == {"kind": "http_connection", "name": "Transfer Sensor API"}
        for entry in refs.values()
    )

    preview = client.post(
        "/dags/import",
        json={"document": exported, "name": "Imported Sensor Copy", "dry_run": True},
    )
    assert preview.status_code == 200, preview.text
    assert preview.json()["matched_connections"] == 1
    assert preview.json()["warnings"] == {
        "missing_connections": [],
        "missing_tasks": [],
        "missing_variables": [],
        "missing_plugins": [],
    }

    commit = client.post(
        "/dags/import",
        json={"document": exported, "name": "Imported Sensor Copy", "dry_run": False},
    )
    assert commit.status_code == 201, commit.text
    assert commit.json()["warnings"] == {
        "missing_connections": [],
        "missing_tasks": [],
        "missing_variables": [],
        "missing_plugins": [],
    }
    imported = commit.json()["definition"]["nodes"][0]["config"]
    assert imported["http_connection"] == str(connection["id"])
    assert imported["path"] == "/status"

    cloned = client.post(
        f"/dags/{dag_id}/clone",
        json={"name": "Cloned Sensor Copy", "source": "active"},
    )
    assert cloned.status_code == 201, cloned.text
    assert cloned.json()["warnings"] == {"missing_connections": []}
    cloned_nodes = {node["id"]: node for node in cloned.json()["definition"]["nodes"]}
    assert cloned_nodes["watch"]["config"]["http_connection"] == str(connection["id"])


def test_team_scope_covers_http_sensor_reference(client):
    team_a = create_team(client, "Sensor Team A")
    team_b = create_team(client, "Sensor Team B")
    folder_id = create_folder(client, "Sensor Team B folder")
    create_local_user(client, "sensor-editor-b")
    grant_folder_acl(client, folder_id, "sensor-editor-b", "Editor")
    add_team_member(client, team_b, "sensor-editor-b")
    editor_b = login(client, "sensor-editor-b")

    team_a_conn = client.post(
        "/http-connections",
        json={
            "name": "Team A Sensor API",
            "base_url": "https://a.example.com",
            "team_id": team_a,
        },
    )
    assert team_a_conn.status_code == 201, team_a_conn.text
    team_a_id = int(team_a_conn.json()["id"])
    global_conn = _connection(client, "Global Sensor API", "https://g.example.com")
    task = client.post(
        "/dags", json={"name": "http-sensor-team-scope", "folder_id": folder_id}
    )
    assert task.status_code == 201, task.text
    task_id = int(task.json()["id"])

    seat = HttpSeat().resolve({"http_connection": str(team_a_id)})
    assert seat == GateTarget(
        kind="http_connection", connection_id=team_a_id, name="Team A Sensor API"
    )

    forbidden = client.put(
        f"/dags/{task_id}/draft",
        headers=editor_b,
        json={
            "definition": {
                "nodes": [_sensor_node({"http_connection": team_a_id, "path": "/status"})],
                "edges": [],
            }
        },
    )
    assert forbidden.status_code == 403, forbidden.text
    assert "Team A Sensor API" not in forbidden.text
    assert "not available to your team" in forbidden.json()["detail"]

    allowed = client.put(
        f"/dags/{task_id}/draft",
        headers=editor_b,
        json={
            "definition": {
                "nodes": [
                    _sensor_node(
                        {
                            "http_connection": global_conn["name"],
                            "path": "/status",
                        }
                    )
                ],
                "edges": [],
            }
        },
    )
    assert allowed.status_code == 200, allowed.text
