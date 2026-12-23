"""Built-in date and run context macros across templates and Python context."""

from __future__ import annotations

import json
import threading
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import text

from app.config import get_settings
from app.database import get_engine
from app.models.dag import Dag
from app.models.run import CLEAR_CONFIRM_TEXT, Run
from app.services.operators.catalog import expand_sites
from app.services.run_inputs import run_macro_values
from app.services.xcom import (
    BoundInput,
    ExpandSite,
    TemplateError,
    TemplateScope,
    check_templates,
    placeholder_spans,
    render_templates,
)
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


def _run(*, id: int = 7, dag_id: int = 3, **fields: object) -> Run:
    run = Run(
        dag_id=dag_id,
        dag_version_id=1,
        scheduled=fields.pop("scheduled", False),
        debug=fields.pop("debug", False),
        dry_run=fields.pop("dry_run", False),
        scheduled_for=fields.pop("scheduled_for", None),
        created_at=fields.pop("created_at", datetime(2026, 12, 22, 4, 0, 0)),
    )
    run.id = id
    for key, value in fields.items():
        setattr(run, key, value)
    return run


def _dag(name: str = "Daily report", schedule_timezone: str | None = None) -> Dag:
    dag = Dag(name=name, schedule_timezone=schedule_timezone)
    dag.id = 3
    return dag


def _scope(macros: dict[str, str] | None = None) -> TemplateScope:
    values = run_macro_values(
        _run(scheduled=True, scheduled_for=datetime(2026, 12, 10, 1, 0, 0)),
        _dag(),
    )
    return TemplateScope(variables={}, inputs={}, macros=values if macros is None else macros)


def _render_macros(operator: str, config: dict, scope: TemplateScope) -> dict:
    rendered = render_templates(
        config,
        sites=expand_sites(operator),
        parents=set(),
        xcom={},
        scope=scope,
    )
    return rendered


def test_macros_render_across_all_templateable_operators():
    scope = _scope()
    expected = {
        "ds": "2026-12-10",
        "ds_nodash": "20261210",
        "yesterday_ds": "2026-12-09",
        "tomorrow_ds": "2026-12-11",
        "ts": "2026-12-10T09:00:00+08:00",
        "run_id": "7",
        "dag_id": "3",
        "dag_name": "Daily report",
        "trigger_type": "scheduled",
    }
    cases = {
        "bash": {
            "command": (
                "echo {{ ds }} {{ ds_nodash }} {{ yesterday_ds }} {{ tomorrow_ds }} "
                "{{ ts }} {{ run.id }} {{ run.dag_id }} {{ run.dag_name }} "
                "{{ run.trigger_type }}"
            )
        },
        "sql_execute": {
            "sql": (
                "SELECT '{{ ds }}' AS ds, '{{ ds_nodash }}' AS nodash, "
                "'{{ yesterday_ds }}' AS yesterday, '{{ tomorrow_ds }}' AS tomorrow, "
                "'{{ ts }}' AS ts, {{ run.id }} AS run_id, {{ run.dag_id }} AS dag_id, "
                "'{{ run.dag_name }}' AS dag_name, '{{ run.trigger_type }}' AS trigger_type"
            )
        },
        "http": {
            "path": "/jobs/{{ ds }}/{{ run.id }}",
            "headers": [{"name": "X-Run-Date", "value": "{{ ds }}"}],
            "body": '{"dag":"{{ run.dag_name }}","ts":"{{ ts }}","run":{{ run.id }}}',
        },
        "sftp": {
            "local_path": "/tmp/{{ ds }}/{{ run.id }}.csv",
            "remote_path": "/drop/{{ run.dag_name }}/{{ ds_nodash }}.csv",
        },
        "send_email": {
            "to": "ops+{{ ds_nodash }}@example.com",
            "subject": "Run {{ run.id }} {{ ds }}",
            "body_html": "<p>{{ run.dag_name }} {{ yesterday_ds }} {{ tomorrow_ds }}</p>",
            "attachments": "/tmp/{{ run.id }}/{{ ds }}.csv",
        },
        "python": {
            "code": "print('{{ ds }}', '{{ ts }}', '{{ run.id }}', '{{ run.trigger_type }}')",
            "args": ["--date", "{{ ds }}", "--run", "{{ run.id }}"],
        },
    }
    required = {
        "bash": [
            "ds", "ds_nodash", "yesterday_ds", "tomorrow_ds", "ts",
            "run_id", "dag_id", "dag_name", "trigger_type",
        ],
        "sql_execute": [
            "ds", "ds_nodash", "yesterday_ds", "tomorrow_ds", "ts",
            "dag_id", "dag_name", "trigger_type",
        ],
        "http": ["ds", "run_id", "dag_name", "ts"],
        "sftp": ["ds", "ds_nodash", "run_id", "dag_name"],
        "send_email": ["ds", "ds_nodash", "yesterday_ds", "tomorrow_ds", "run_id", "dag_name"],
        "python": ["ds", "ts", "run_id", "trigger_type"],
    }
    for operator, config in cases.items():
        rendered = _render_macros(operator, config, scope)
        text_value = json.dumps(rendered, ensure_ascii=False)
        assert "{{" not in text_value, (operator, rendered)
        for key in required[operator]:
            assert expected[key] in text_value, (operator, key, rendered)


def test_macros_keep_xcom_var_and_input_behaviour():
    scope = TemplateScope(
        variables={"env": "pro d"},
        inputs={"count": BoundInput("number", 3, False, False)},
        macros=_scope().macros,
    )
    rendered = render_templates(
        {
            "command": "echo {{ xcom.up.rows }} {{ var.env }} {{ input.count }} {{ ds }} {{ run.id }}",
            "sql": "SELECT {{ input.count }}, '{{ ds }}', '{{ run.dag_name }}'",
        },
        sites=(
            ExpandSite(("command",), "command"),
            ExpandSite(("sql",), "sql"),
        ),
        parents={"up"},
        xcom={"up": {"rows": "42"}},
        scope=scope,
    )
    assert rendered["command"] == "echo 42 pro d 3 2026-12-10 7"
    assert rendered["sql"] == "SELECT 3, '2026-12-10', 'Daily report'"


def test_unknown_run_macro_fails_cleanly_in_render_and_check():
    scope = _scope()
    with pytest.raises(TemplateError) as rendered:
        render_templates(
            {"command": "echo {{ run.unknown }}"},
            sites=(ExpandSite(("command",), "command"),),
            parents=set(),
            xcom={},
            scope=scope,
        )
    assert rendered.value.reason == "unknown run macro: run.unknown"

    with pytest.raises(TemplateError) as checked:
        check_templates(
            {"sql": "SELECT '{{ run.foo }}'"},
            sites=(ExpandSite(("sql",), "sql"),),
            parents=set(),
            scope=scope,
        )
    assert checked.value.reason == "unknown run macro: run.foo"


def test_sql_guard_rejects_unsafe_macro_values_but_plain_fields_allow_them():
    macros = dict(_scope().macros)
    macros["run.dag_name"] = "evil; DROP TABLE runs"
    scope = TemplateScope(variables={}, inputs={}, macros=macros)

    with pytest.raises(TemplateError) as rendered:
        render_templates(
            {"sql": "SELECT '{{ run.dag_name }}'"},
            sites=(ExpandSite(("sql",), "sql"),),
            parents=set(),
            xcom={},
            scope=scope,
        )
    assert rendered.value.reason == "macro cannot be used in sql: run.dag_name"

    with pytest.raises(TemplateError) as checked:
        check_templates(
            {"sql": "SELECT '{{ run.dag_name }}'"},
            sites=(ExpandSite(("sql",), "sql"),),
            parents=set(),
            scope=scope,
        )
    assert checked.value.reason == "macro cannot be used in sql: run.dag_name"

    rendered = render_templates(
        {"command": "echo '{{ run.dag_name }}'"},
        sites=(ExpandSite(("command",), "command"),),
        parents=set(),
        xcom={},
        scope=scope,
    )
    assert rendered["command"] == "echo 'evil; DROP TABLE runs'"


def test_macro_placeholders_are_masked_for_python_syntax_checks():
    source = "value = {{ ds }}\nwhen = '{{ ts }}'\nident = {{ run.id }}"
    spans = placeholder_spans(source)
    assert len(spans) == 3
    assert [source[span.start : span.end] for span in spans] == [
        "{{ ds }}",
        "{{ ts }}",
        "{{ run.id }}",
    ]


def test_scheduled_anchor_wins_over_created_at_and_formats_all_date_macros():
    run = _run(
        scheduled=True,
        scheduled_for=datetime(2026, 12, 10, 1, 0, 0),
        created_at=datetime(2026, 12, 22, 4, 0, 0),
    )
    values = run_macro_values(run, _dag(name="Daily report"))
    assert values == {
        "ds": "2026-12-10",
        "ds_nodash": "20261210",
        "yesterday_ds": "2026-12-09",
        "yesterday_ds_nodash": "20261209",
        "tomorrow_ds": "2026-12-11",
        "tomorrow_ds_nodash": "20261211",
        "ts": "2026-12-10T09:00:00+08:00",
        "ts_nodash": "20261210T090000",
        "run.id": "7",
        "run.dag_id": "3",
        "run.dag_name": "Daily report",
        "run.trigger_type": "scheduled",
        "run.logical_date": "2026-12-10T09:00:00+08:00",
        "run.timezone": "Asia/Macau",
    }


def test_manual_debug_and_dry_run_use_created_at_and_report_trigger_type():
    created = datetime(2026, 12, 31, 16, 30, 0)
    assert run_macro_values(_run(created_at=created), _dag())["ds"] == "2027-01-01"
    assert run_macro_values(_run(created_at=created), _dag())["yesterday_ds"] == "2026-12-31"
    assert run_macro_values(_run(created_at=created), _dag())["tomorrow_ds"] == "2027-01-02"
    assert (
        run_macro_values(_run(created_at=created), _dag())["ts"]
        == "2027-01-01T00:30:00+08:00"
    )
    for kwargs, expected in (
        ({}, "manual"),
        ({"debug": True}, "debug"),
        ({"dry_run": True}, "dry_run"),
        ({"dry_run": True, "debug": True, "scheduled": True}, "dry_run"),
    ):
        run = _run(created_at=created, **kwargs)
        assert run_macro_values(run, _dag())["run.trigger_type"] == expected


def test_timezone_follows_schedule_timezone_when_valid_and_defaults_to_macau():
    anchor = datetime(2026, 12, 31, 16, 30, 0)
    utc = run_macro_values(_run(created_at=anchor), _dag(schedule_timezone="UTC"))
    assert utc["run.timezone"] == "UTC"
    assert utc["ds"] == "2026-12-31"
    assert utc["ts"] == "2026-12-31T16:30:00+00:00"

    tokyo = run_macro_values(_run(created_at=anchor), _dag(schedule_timezone="Asia/Tokyo"))
    assert tokyo["run.timezone"] == "Asia/Tokyo"
    assert tokyo["ds"] == "2027-01-01"
    assert tokyo["ts"] == "2027-01-01T01:30:00+09:00"

    for invalid in (None, "", "  ", "Mars/Olympus", "Not/AZone"):
        fallback = run_macro_values(_run(created_at=anchor), _dag(schedule_timezone=invalid))
        assert fallback["run.timezone"] == "Asia/Macau"
        assert fallback["ds"] == "2027-01-01"
        assert fallback["ts"] == "2027-01-01T00:30:00+08:00"


def test_dst_boundaries_keep_local_date_and_offset_correct():
    spring_zone = _dag(schedule_timezone="America/New_York")
    before = run_macro_values(_run(created_at=datetime(2026, 3, 8, 6, 30, 0)), spring_zone)
    after = run_macro_values(_run(created_at=datetime(2026, 3, 8, 7, 30, 0)), spring_zone)
    assert before["ds"] == after["ds"] == "2026-03-08"
    assert before["ts"] == "2026-03-08T01:30:00-05:00"
    assert after["ts"] == "2026-03-08T03:30:00-04:00"

    fall_zone = _dag(schedule_timezone="America/New_York")
    before = run_macro_values(_run(created_at=datetime(2026, 11, 1, 5, 30, 0)), fall_zone)
    after = run_macro_values(_run(created_at=datetime(2026, 11, 1, 6, 30, 0)), fall_zone)
    assert before["ds"] == after["ds"] == "2026-11-01"
    assert before["ts"] == "2026-11-01T01:30:00-04:00"
    assert after["ts"] == "2026-11-01T01:30:00-05:00"


def test_macro_timezone_name_is_a_valid_iana_zone():
    zone = ZoneInfo("America/New_York")
    assert zone.key == "America/New_York"


def _publish(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _bash_node(command: str, *, node_id: str = "n") -> dict:
    return {
        "nodes": [
            {
                "id": node_id,
                "display_name": node_id,
                "operator": "bash",
                "config": {"command": command},
            }
        ],
        "edges": [],
    }


def _node_log(client, run_id: int, attempt_id: int) -> str:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    return response.json()["content"]


def _set_run(client, dag_id: int, run_id: int, **fields: object) -> None:
    assignments = ", ".join(f"{column} = :{column}" for column in fields)
    with get_engine().begin() as connection:
        connection.execute(
            text(f"UPDATE runs SET {assignments} WHERE id = :run_id"),
            {**fields, "run_id": run_id},
        )


def _wait_macro_definition() -> dict:
    return _bash_node(
        "echo 'M {{ ds }}|{{ ds_nodash }}|{{ yesterday_ds }}|{{ tomorrow_ds }}"
        "|{{ ts }}|{{ ts_nodash }}|{{ run.id }}|{{ run.dag_id }}|{{ run.dag_name }}"
        "|{{ run.trigger_type }}|{{ run.logical_date }}|{{ run.timezone }}'"
    )


def test_bash_run_and_clear_keep_the_scheduled_date_on_a_later_day(client):
    dag_id = _publish(client, "macro-clear", _wait_macro_definition())
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    # Scheduled for 09:00 Asia/Macau on 2026-12-10, but created/re-run on 2026-12-22.
    _set_run(
        client,
        dag_id,
        run_id,
        scheduled=True,
        scheduled_for=datetime(2026, 12, 10, 1, 0, 0),
        created_at=datetime(2026, 12, 22, 4, 0, 0),
    )
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    attempt = next(row for row in body["attempts"] if row["node_id"] == "n")
    expected = (
        "M 2026-12-10|20261210|2026-12-09|2026-12-11"
        "|2026-12-10T09:00:00+08:00|20261210T090000"
        f"|{run_id}|{dag_id}|macro-clear|scheduled"
        "|2026-12-10T09:00:00+08:00|Asia/Macau"
    )
    log = _node_log(client, run_id, attempt["id"])
    assert expected in log, log

    # Move the creation timestamp to the later re-run day and Clear the run.
    _set_run(client, dag_id, run_id, created_at=datetime(2026, 12, 22, 15, 0, 0))
    cleared = client.post(
        f"/runs/{run_id}/clear",
        json={"confirm_text": CLEAR_CONFIRM_TEXT, "cascade": True},
    )
    assert cleared.status_code == 200, cleared.text
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    fresh = [
        row
        for row in body["attempts"]
        if row["node_id"] == "n" and not row["read_only"]
    ]
    assert len(fresh) == 1
    log = _node_log(client, run_id, fresh[0]["id"])
    assert expected in log, log


def test_invalid_schedule_timezone_falls_back_to_macau_end_to_end(client):
    dag_id = _publish(client, "macro-fallback", _wait_macro_definition())
    with get_engine().begin() as connection:
        connection.execute(
            text("UPDATE dags SET schedule_timezone = :zone WHERE id = :dag_id"),
            {"zone": "Mars/Olympus", "dag_id": dag_id},
        )
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    run_id = triggered.json()["id"]
    _set_run(client, dag_id, run_id, created_at=datetime(2026, 12, 31, 16, 30, 0))
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    attempt = next(row for row in body["attempts"] if row["node_id"] == "n")
    log = _node_log(client, run_id, attempt["id"])
    assert "M 2027-01-01|20270101|2026-12-31|2027-01-02" in log, log
    assert "|2027-01-01T00:30:00+08:00|" in log
    assert "|manual|2027-01-01T00:30:00+08:00|Asia/Macau" in log


def test_unknown_macro_fails_the_attempt_without_retry(client):
    definition = {
        "nodes": [
            {
                "id": "n",
                "display_name": "n",
                "operator": "bash",
                "config": {
                    "command": "echo {{ run.unknown }}",
                    "max_retries": 2,
                },
            }
        ],
        "edges": [],
    }
    dag_id = _publish(client, "macro-unknown", definition)
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    run_id = triggered.json()["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    attempts = [row for row in body["attempts"] if row["node_id"] == "n"]
    assert len(attempts) == 1
    assert attempts[0]["status"] == "failed"
    log = _node_log(client, run_id, attempts[0]["id"])
    assert "unknown run macro: run.unknown" in log


def test_python_context_json_exposes_date_and_run_macros(client):
    code = "\n".join(
        [
            "import json, os, taskops",
            "ctx = taskops.get_context()",
            "raw = json.loads(os.environ['TASKOPS_CONTEXT_JSON'])",
            "print('PY', json.dumps({k: ctx[k] for k in ['ds', 'ds_nodash', 'yesterday_ds', 'tomorrow_ds', 'ts', 'logical_date', 'timezone', 'trigger_type']}, sort_keys=True))",
            "print('RAW', raw['ds'], raw['ts'], raw['timezone'], raw['trigger_type'])",
            "print('TPL', '{{ ds }}', '{{ run.id }}', '{{ run.trigger_type }}')",
        ]
    )
    definition = {
        "nodes": [
            {
                "id": "py",
                "display_name": "py",
                "operator": "python",
                "config": {"code": code},
            }
        ],
        "edges": [],
    }
    dag_id = _publish(client, "macro-python", definition)
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    run_id = triggered.json()["id"]
    _set_run(client, dag_id, run_id, created_at=datetime(2026, 12, 31, 16, 30, 0))
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body
    attempt = next(row for row in body["attempts"] if row["node_id"] == "py")
    log = _node_log(client, run_id, attempt["id"])
    payload = json.loads(log.split("PY ", 1)[1].splitlines()[0])
    assert payload == {
        "ds": "2027-01-01",
        "ds_nodash": "20270101",
        "yesterday_ds": "2026-12-31",
        "tomorrow_ds": "2027-01-02",
        "ts": "2027-01-01T00:30:00+08:00",
        "logical_date": "2027-01-01T00:30:00+08:00",
        "timezone": "Asia/Macau",
        "trigger_type": "manual",
    }
    assert "RAW 2027-01-01 2027-01-01T00:30:00+08:00 Asia/Macau manual" in log
    assert f"TPL 2027-01-01 {run_id} manual" in log


def test_sql_http_and_bash_macros_run_end_to_end(client, pg_target, monkeypatch):
    monkeypatch.setenv("HTTP_OPERATOR_ALLOW_PRIVATE_NETWORKS", "1")
    get_settings.cache_clear()
    seen: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def _read_body(self) -> bytes:
            length = self.headers.get("Content-Length")
            if length is not None:
                return self.rfile.read(int(length))
            if "chunked" not in self.headers.get("Transfer-Encoding", "").lower():
                return b""
            chunks: list[bytes] = []
            while True:
                line = self.rfile.readline()
                size = int(line.split(b";", 1)[0], 16)
                if size == 0:
                    self.rfile.readline()
                    return b"".join(chunks)
                chunks.append(self.rfile.read(size))
                self.rfile.read(2)

        def do_POST(self) -> None:  # noqa: N802
            payload = self._read_body()
            seen.append(
                {
                    "path": self.path,
                    "header": self.headers.get("X-Run-Date"),
                    "body": payload.decode("utf-8"),
                }
            )
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"ok")

        def log_message(self, fmt: str, *args: object) -> None:
            return

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        host, port = httpd.server_address[:2]
        created = client.post(
            "/http-connections",
            json={"name": "macro-http", "base_url": f"http://{host}:{port}"},
        )
        assert created.status_code == 201, created.text
        source = client.post(
            "/data-sources",
            json={
                "name": "macro-db",
                "jdbc_url": pg_target.jdbc_url,
                "driver": "postgresql",
                "username": pg_target.username,
                "password": pg_target.password,
            },
        )
        assert source.status_code == 201, source.text
        definition = {
            "nodes": [
                {
                    "id": "sql",
                    "display_name": "sql",
                    "operator": "sql_execute",
                    "config": {
                        "data_source": "macro-db",
                        "sql": "SELECT '{{ ds }}' || '|' || '{{ run.id }}' || '|' || '{{ run.dag_name }}' || '|' || '{{ ts }}' AS value",
                        "fetch_mode": "scalar",
                    },
                    "pass_output_to_downstream": True,
                },
                {
                    "id": "http",
                    "display_name": "http",
                    "operator": "http",
                    "config": {
                        "http_connection": "macro-http",
                        "method": "POST",
                        "path": "/hook/{{ ds }}/{{ run.id }}",
                        "headers": [{"name": "X-Run-Date", "value": "{{ ds }}"}],
                        "body": '{"ds":"{{ ds }}","run":{{ run.id }},"tz":"{{ run.timezone }}"}',
                    },
                },
                {
                    "id": "check",
                    "display_name": "check",
                    "operator": "bash",
                    "config": {
                        "command": "echo 'CHK {{ ds }} {{ run.id }} {{ xcom.sql.scalar }}'"
                    },
                },
            ],
            "edges": [
                {"source": "sql", "target": "check"},
                {"source": "sql", "target": "http"},
            ],
        }
        dag_id = _publish(client, "macro-e2e", definition)
        triggered = client.post(f"/dags/{dag_id}/trigger", json={})
        run_id = triggered.json()["id"]
        _set_run(client, dag_id, run_id, created_at=datetime(2026, 12, 31, 16, 30, 0))
        assert poll_once() == run_id
        body = client.get(f"/runs/{run_id}").json()
        assert body["status"] == "success", body
        check_attempt = next(row for row in body["attempts"] if row["node_id"] == "check")
        check_log = _node_log(client, run_id, check_attempt["id"])
        expected = (
            f"CHK 2027-01-01 {run_id} "
            f"2027-01-01|{run_id}|macro-e2e|2027-01-01T00:30:00+08:00"
        )
        assert expected in check_log, check_log
        assert seen == [
            {
                "path": f"/hook/2027-01-01/{run_id}",
                "header": "2027-01-01",
                "body": f'{{"ds":"2027-01-01","run":{run_id},"tz":"Asia/Macau"}}',
            }
        ]
    finally:
        httpd.shutdown()
        httpd.server_close()
        get_settings.cache_clear()


def test_sql_site_rejects_single_quote_in_dag_name_macro():
    macros = dict(_scope().macros)
    macros["run.dag_name"] = "Lucas's report"
    scope = TemplateScope(variables={}, inputs={}, macros=macros)
    for operation in ("render", "check"):
        with pytest.raises(TemplateError) as excinfo:
            if operation == "render":
                render_templates(
                    {"sql": "SELECT '{{ run.dag_name }}'"},
                    sites=(ExpandSite(("sql",), "sql"),),
                    parents=set(),
                    xcom={},
                    scope=scope,
                )
            else:
                check_templates(
                    {"sql": "SELECT '{{ run.dag_name }}'"},
                    sites=(ExpandSite(("sql",), "sql"),),
                    parents=set(),
                    scope=scope,
                )
        assert excinfo.value.reason == "macro cannot be used in sql: run.dag_name"

    rendered = render_templates(
        {"command": "echo \"{{ run.dag_name }}\""},
        sites=(ExpandSite(("command",), "command"),),
        parents=set(),
        xcom={},
        scope=scope,
    )
    assert rendered["command"] == "echo \"Lucas's report\""


def test_macro_timestamps_normalize_to_whole_seconds():
    values = run_macro_values(
        _run(
            scheduled=True,
            scheduled_for=datetime(2026, 12, 10, 1, 0, 0, 987654),
        ),
        _dag(),
    )
    assert values["ts"] == "2026-12-10T09:00:00+08:00"
    assert values["run.logical_date"] == values["ts"]
    assert values["ts_nodash"] == "20261210T090000"
