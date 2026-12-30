from __future__ import annotations

import base64
import shlex
import tempfile

from app.config import get_settings
from app.services.logs import log_message, redact, redacting
from app.services.operators.log_text import truncate_log_text
from app.services.xcom import (
    BoundInput,
    ExpandSite,
    InputType,
    Quote,
    TemplateError,
    TemplateScope,
    check_templates,
    render_templates,
)
from app.worker import poll_once

SECRET = "sek-" + ("p" * 200)
FILE_NAME = "quarterly-secret-name.csv"
FILE_BYTES = b"hello-file\n"


def _bound(
    type_: InputType,
    value: object,
    *,
    empty: bool = False,
    sensitive: bool = False,
    masked: bool = False,
) -> BoundInput:
    return BoundInput(type_, value, sensitive, empty, masked)


def _render(field: Quote, template: str, **inputs: BoundInput) -> str:
    rendered = render_templates(
        {field: template},
        sites=(ExpandSite((field,), field),),
        parents=set(),
        xcom={},
        scope=TemplateScope(variables={"env": "pro d", "raw": "{{ input.token }}"}, inputs=inputs),
    )
    value = rendered[field]
    assert isinstance(value, str)
    return value


def test_inputs_are_quoted_for_the_field_and_vars_stay_raw():
    region = _bound("string", "eu; rm -rf /")
    count = _bound("number", 3)
    flag = _bound("boolean", True)
    names = _bound("string[]", ("a", "b c"))
    nums = _bound("number[]", (1, 2))
    empty_text = _bound("string", None, empty=True)
    empty_count = _bound("number", None, empty=True)
    empty_names = _bound("string[]", None, empty=True)
    path = _bound("file", "/tmp/a b.txt")

    assert _render("command", "echo {{ input.region }}", region=region) == "echo " + shlex.quote("eu; rm -rf /")
    assert _render("command", "n={{ input.count }}", count=count) == "n=3"
    assert _render("command", "f={{ input.flag }}", flag=flag) == "f=true"
    assert _render("command", "xs={{ input.names }}", names=names) == "xs=" + shlex.quote("a") + " " + shlex.quote("b c")
    assert _render("command", "ns={{ input.nums }}", nums=nums) == "ns=1 2"
    assert _render("command", "e={{ input.region }}", region=empty_text) == "e=" + shlex.quote("")
    assert _render("command", "e={{ input.count }}", count=empty_count) == "e=" + shlex.quote("")
    assert _render("command", "e={{ input.names }}", names=empty_names) == "e="

    assert _render("code", "v = {{ input.region }}", region=region) == "v = " + repr("eu; rm -rf /")
    assert _render("code", "v = {{ input.flag }}", flag=flag) == "v = True"
    assert _render("code", "v = {{ input.count }}", count=empty_count) == "v = None"
    assert _render("code", "v = {{ input.names }}", names=empty_names) == "v = []"
    assert _render("code", "v = {{ input.path }}", path=path) == "v = " + repr("/tmp/a b.txt")

    assert _render("sql", "SELECT {{ input.region }}", region=_bound("string", "O'Brien")) == "SELECT 'O''Brien'"
    assert _render("sql", "SELECT {{ input.count }}", count=count) == "SELECT 3"
    assert _render("sql", "SELECT {{ input.flag }}", flag=_bound("boolean", False)) == "SELECT FALSE"
    assert _render("sql", "SELECT {{ input.names }}", names=names) == "SELECT 'a', 'b c'"
    assert _render("sql", "SELECT {{ input.nums }}", nums=_bound("number[]", None, empty=True)) == "SELECT NULL"
    assert _render("sql", "SELECT {{ input.region }}", region=empty_text) == "SELECT ''"
    assert _render("sql", "SELECT {{ input.path }}", path=path) == "SELECT '/tmp/a b.txt'"

    assert _render("command", "echo {{ var.env }}") == "echo pro d"
    assert _render("command", "echo {{ var.raw }}", token=_bound("string", "hidden")) == "echo {{ input.token }}"
    masked = _bound("string", SECRET, sensitive=True, masked=True)
    assert _render("command", "echo {{ input.token }}", token=masked) == "echo " + shlex.quote("***")
    assert SECRET not in _render("command", "echo {{ input.token }}", token=masked)


def test_missing_input_is_not_an_empty_literal_and_sql_refuses_a_semicolon():
    try:
        _render("command", "echo {{ input.region }}")
    except TemplateError as exc:
        assert exc.reason == "input missing: region"
    else:
        raise AssertionError("missing input should fail")

    assert _render("command", "echo {{ input.region }}", region=_bound("string", None, empty=True)) == (
        "echo " + shlex.quote("")
    )

    for value in ("a;b", "a\\b", "a\x00b"):
        try:
            _render("sql", "SELECT {{ input.region }}", region=_bound("string", value))
        except TemplateError as exc:
            assert exc.reason == "input cannot be used in sql: region"
        else:
            raise AssertionError(f"{value!r} should be refused")

    try:
        check_templates(
            {"command": "echo {{ var.missing }} {{ input.region }}"},
            sites=(ExpandSite(("command",), "command"),),
            parents=set(),
            scope=TemplateScope(variables={}, inputs={}),
        )
    except TemplateError as exc:
        assert exc.reason == "variable missing: missing"
    else:
        raise AssertionError("missing variable should fail")


def test_short_secret_masks_only_a_whole_line_and_truncation_redacts_first():
    with redacting(["ab", "long-secret", "secret-token"]):
        assert redact("ab") == "***"
        assert redact("ab cd") == "ab cd"
        assert redact("xxabxx") == "xxabxx"
        assert redact("see long-secret now") == "see *** now"
        assert redact("secret-token") == "***"
    secret = "S" * 200
    with redacting([secret]):
        logged = truncate_log_text("echo " + secret + " tail")
    assert secret[:12] not in logged
    assert "***" in logged


def _dag(client, name: str) -> int:
    created = client.post("/dags", json={"name": name})
    assert created.status_code == 201, created.text
    return created.json()["id"]


def _debug(client, dag_id: int, definition: dict, inputs: dict) -> dict:
    response = client.post(
        f"/dags/{dag_id}/debug",
        json={"definition": definition, "inputs": inputs},
    )
    assert response.status_code == 201, response.text
    return response.json()


def _logs(client, run_id: int) -> str:
    body = client.get(f"/runs/{run_id}").json()
    chunks: list[str] = []
    for attempt in body["attempts"]:
        log = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log")
        assert log.status_code == 200, log.text
        chunks.append(log.json()["content"])
    return "\n".join(chunks)


def _messages(log: str) -> list[str]:
    return [log_message(line) for line in log.splitlines()]


def _bash(command: str, inputs: list[dict]) -> dict:
    return {
        "nodes": [
            {
                "id": "start",
                "operator": "start",
                "display_name": "Start",
                "config": {},
                "inputs": inputs,
            },
            {
                "id": "work",
                "operator": "bash",
                "display_name": "Work",
                "config": {"command": command},
            },
        ],
        "edges": [{"source": "start", "target": "work"}],
    }


def test_a_quoted_string_cannot_break_out_of_a_shell_word(client):
    dag_id = _dag(client, "quote-shell")
    ran = _debug(
        client,
        dag_id,
        _bash(
            "printf '%s' {{ input.payload }}",
            [{"name": "payload", "type": "string", "required": True}],
        ),
        {"payload": "A; echo PWNED"},
    )
    assert ran["status"] == "success"
    messages = _messages(_logs(client, ran["id"]))
    assert "PWNED" not in messages
    assert any("A; echo PWNED" in message for message in messages)


def test_sql_semicolon_fails_the_node_before_it_runs(client):
    dag_id = _dag(client, "quote-sql")
    definition = {
        "nodes": [
            {
                "id": "start",
                "operator": "start",
                "display_name": "Start",
                "config": {},
                "inputs": [{"name": "q", "type": "string", "required": True}],
            },
            {
                "id": "work",
                "operator": "sql_execute",
                "display_name": "Work",
                "config": {"sql": "SELECT {{ input.q }}"},
            },
        ],
        "edges": [{"source": "start", "target": "work"}],
    }
    ran = _debug(client, dag_id, definition, {"q": "1; DROP TABLE kept"})
    assert ran["status"] == "failed"
    log = _logs(client, ran["id"])
    assert "input cannot be used in sql: q" in log
    assert "running sql_execute" not in log
    assert "1; DROP TABLE kept" not in log


def test_secret_is_absent_from_the_payload_and_the_log(client):
    dag_id = _dag(client, "quote-secret")
    ran = _debug(
        client,
        dag_id,
        _bash(
            "printf '%s\\n' {{ input.token }} {{ input.flag }} {{ input.count }}",
            [
                {"name": "token", "type": "string", "required": True, "sensitive": True},
                {"name": "flag", "type": "boolean", "required": True, "sensitive": True},
                {"name": "count", "type": "number", "required": True, "sensitive": True},
            ],
        ),
        {"token": SECRET, "flag": True, "count": 1234},
    )
    assert ran["status"] == "success", _logs(client, ran["id"])
    assert SECRET not in str(ran)
    assert "ciphertext" not in str(ran)
    log = _logs(client, ran["id"])
    assert SECRET not in log
    assert SECRET[:12] not in log
    assert "***" in log
    messages = _messages(log)
    assert "true" in messages
    assert "1234" in messages


def test_try_resolves_task_variables_without_the_start_schema(client):
    dag_id = _dag(client, "quote-var")
    definition = {
        "nodes": [
            {"id": "start", "operator": "start", "display_name": "Start", "config": {}},
            {
                "id": "work",
                "operator": "bash",
                "display_name": "Work",
                "config": {"command": "printf '%s-%s' {{ var.env }} {{ input.limit }}"},
                "inputs": [{"name": "limit", "type": "number", "required": False, "default": 2}],
            },
        ],
        "edges": [{"source": "start", "target": "work"}],
        "variables": [{"name": "env", "value": "pro d"}],
    }
    queued = client.post(
        f"/dags/{dag_id}/try-run",
        json={"node_id": "work", "definition": definition, "inputs": {}},
    )
    assert queued.status_code == 201, queued.text
    assert poll_once() == queued.json()["id"]
    log = _logs(client, queued.json()["id"])
    assert "pro-d" in log
    assert "pro d-2" not in log


def test_file_temp_path_is_removed_and_a_sensitive_name_is_not_logged(
    client, monkeypatch
):
    # xdist worker temp directories include a popen-gwN segment, which pushes
    # the staged path past the 120-character command log limit. A short
    # per-test work root keeps the logged command showing the plain filename.
    with tempfile.TemporaryDirectory(prefix="ops-") as workdir:
        monkeypatch.setenv("OPERATOR_WORKDIR_ROOT", workdir)
        get_settings.cache_clear()
        dag_id = _dag(client, "quote-file")
        plain = {
            "name": "notes.txt",
            "content_base64": base64.b64encode(FILE_BYTES).decode("ascii"),
        }
        secret_file = {
            "name": FILE_NAME,
            "content_base64": base64.b64encode(b"secret-bytes").decode("ascii"),
        }
        ran = _debug(
            client,
            dag_id,
            _bash(
                "cat {{ input.notes }}; printf '%s\\n' {{ input.report }}",
                [
                    {"name": "notes", "type": "file", "required": True},
                    {"name": "report", "type": "file", "required": True, "sensitive": True},
                ],
            ),
            {"notes": plain, "report": secret_file},
        )
        log = _logs(client, ran["id"])
        assert ran["status"] == "success", log
        assert "notes.txt" in log
        assert FILE_BYTES.decode() in log
        assert b"secret-bytes".decode() not in log
        assert FILE_NAME not in log
        assert FILE_NAME not in str(ran)
        root = get_settings().operator_workdir_path()
        assert f"{root}/to-input-{ran['id']}-" in log
        assert "/report/input" in log
        left = list(root.glob(f"to-input-{ran['id']}-*"))
        assert left == []
