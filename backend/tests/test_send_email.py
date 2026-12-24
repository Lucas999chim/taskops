from __future__ import annotations

import email
import socket
import threading
from email import policy
from email.message import Message
from pathlib import Path

from sqlalchemy import select

import pytest

from app.config import get_settings
from app.database import get_session_factory
from app.models.smtp_connection import SmtpConnection
from app.services.logs import log_message
from app.services.html_sanitize import sanitize_body_html
from app.services.operators.send_email import (
    EmailRejected,
    _prepared_for_check,
    parse_send_email,
)
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

_PASSWORD = "s3cret-smtp-pass"
_FROM = "notices@example.com"


class SmtpSink:
    def __init__(self, *, reject: bool = False) -> None:
        self.reject = reject
        self.sessions = 0
        self.deliveries: list[tuple[list[str], bytes]] = []
        self._rcpt: list[str] = []
        self._socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._socket.bind(("127.0.0.1", 0))
        self._socket.listen()
        self.port = int(self._socket.getsockname()[1])
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        try:
            socket.create_connection(("127.0.0.1", self.port), timeout=1).close()
        except OSError:
            pass
        self._socket.close()
        self._thread.join(timeout=5)

    def _serve(self) -> None:
        self._socket.settimeout(0.2)
        while not self._stop.is_set():
            try:
                conn, _addr = self._socket.accept()
            except TimeoutError:
                continue
            except OSError:
                return
            if self._stop.is_set():
                conn.close()
                return
            self.sessions += 1
            threading.Thread(target=self._talk, args=(conn,), daemon=True).start()

    def _talk(self, conn: socket.socket) -> None:
        try:
            self._handle(conn)
        except OSError:
            return
        finally:
            conn.close()

    def _handle(self, conn: socket.socket) -> None:
        conn.sendall(b"220 sink ready\r\n")
        buffer = b""
        rcpt: list[str] = []
        while True:
            chunk = conn.recv(4096)
            if not chunk:
                return
            buffer += chunk
            while b"\r\n" in buffer:
                line, buffer = buffer.split(b"\r\n", 1)
                command = line.decode("utf-8", errors="replace")
                upper = command.upper()
                if upper.startswith("EHLO") or upper.startswith("HELO"):
                    conn.sendall(b"250-sink\r\n250-AUTH PLAIN\r\n250 HELP\r\n")
                elif upper.startswith("AUTH "):
                    conn.sendall(b"235 ok\r\n")
                elif upper.startswith("MAIL FROM"):
                    rcpt = []
                    conn.sendall(b"250 ok\r\n")
                elif upper.startswith("RCPT TO"):
                    if self.reject:
                        conn.sendall(b"550 refused\r\n")
                    else:
                        rcpt.append(_address(command))
                        conn.sendall(b"250 ok\r\n")
                elif upper == "DATA":
                    conn.sendall(b"354 go\r\n")
                    message, buffer = _read_data(conn, buffer)
                    self.deliveries.append((list(rcpt), message))
                    conn.sendall(b"250 queued\r\n")
                elif upper == "QUIT":
                    conn.sendall(b"221 bye\r\n")
                    return
                elif upper == "NOOP" or upper.startswith("RSET"):
                    conn.sendall(b"250 ok\r\n")
                else:
                    conn.sendall(b"502 not implemented\r\n")


def _address(command: str) -> str:
    start = command.find("<")
    end = command.find(">", start + 1)
    if start >= 0 and end > start:
        return command[start + 1 : end].strip()
    return command.split(":", 1)[-1].strip()


def _read_data(conn: socket.socket, buffer: bytes) -> tuple[bytes, bytes]:
    lines: list[bytes] = []
    while True:
        while b"\r\n" not in buffer:
            chunk = conn.recv(4096)
            if not chunk:
                return b"\r\n".join(lines), buffer
            buffer += chunk
        line, buffer = buffer.split(b"\r\n", 1)
        if line == b".":
            return b"\r\n".join(lines) + b"\r\n", buffer
        if line.startswith(b".."):
            line = line[1:]
        lines.append(line)


def _connection(client, name: str, port: int, **fields: object) -> None:
    created = client.post(
        "/smtp-connections",
        json={
            "name": name,
            "host": "127.0.0.1",
            "port": port,
            "security": "none",
            "from_address": _FROM,
            "username": "ada",
            "password": _PASSWORD,
            **fields,
        },
    )
    assert created.status_code == 201, created.text
    assert _PASSWORD not in created.text


def _publish(
    client,
    name: str,
    nodes: list[dict],
    edges: list[dict] | None = None,
    variables: list[dict] | None = None,
) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    definition: dict = {"nodes": nodes, "edges": [] if edges is None else edges}
    if variables is not None:
        definition["variables"] = variables
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": definition},
    )
    assert version.status_code == 201, version.text
    return dag_id


def _node(config: dict, *, node_id: str = "mail") -> dict:
    return {"id": node_id, "display_name": node_id, "operator": "send_email", "config": config}


def _run(client, dag_id: int, inputs: dict | None = None) -> dict:
    queued = client.post(f"/dags/{dag_id}/trigger", json={} if inputs is None else {"inputs": inputs})
    assert queued.status_code == 201, queued.text
    run_id = queued.json()["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}")
    assert body.status_code == 200, body.text
    return body.json()


def _attempt(body: dict, node_id: str = "mail") -> dict:
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _log(client, run_id: int, attempt_id: int) -> tuple[str, list[str]]:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    content = response.json()["content"]
    return content, [log_message(line) for line in content.splitlines()]


def _directory(dag_id: int, run_id: int) -> Path:
    return get_settings().operator_workdir_path() / "files" / str(dag_id) / str(run_id)


def _parsed(raw: bytes) -> Message:
    return email.message_from_bytes(raw, policy=policy.default)


def _keep(monkeypatch) -> None:
    return None


def test_sent_message_contains_html_and_the_extracted_plain_text(client):
    examples = (
        ("<p>Hello</p><p>World</p>", "Hello\n\nWorld"),
        ("<p>Hello<br>World</p>", "Hello\nWorld"),
        ('<p>See <a href="https://example.com">docs</a></p>', "See docs (https://example.com)"),
        ("<strong>Bold</strong>", "Bold"),
        ("<p>Hi</p><script>secret()</script><style>p{}</style><p>There</p>", "Hi\n\nThere"),
        ("<p>café</p>", "café"),
    )
    sink = SmtpSink()
    try:
        _connection(client, "billing", sink.port)
        for index, (html, plain) in enumerate(examples):
            dag_id = _publish(
                client,
                f"mail-html-{index}",
                [_node({"smtp_connection": "billing", "to": "ada@example.com", "subject": "Hello", "body_html": html})],
            )
            body = _run(client, dag_id)
            assert body["status"] == "success", body
            content, messages = _log(client, body["id"], _attempt(body)["id"])
            assert "started send_email" in messages
            assert "send_email exited with code 0: 1 recipients" in messages
            assert html not in content
            assert plain not in content
            assert _PASSWORD not in content
            assert _files(dag_id, body["id"]) == []
        assert len(sink.deliveries) == len(examples)
        for (html, plain), (_recipients, raw) in zip(examples, sink.deliveries, strict=True):
            message = _parsed(raw)
            assert message.get_content_type() == "multipart/alternative"
            parts = message.get_payload()
            assert isinstance(parts, list)
            assert [part.get_content_type() for part in parts] == ["text/plain", "text/html"]
            assert parts[0].get_content() == plain
            # body_html is sanitized before it is stored, so the delivered part
            # is the sanitized form (script/style do not reach the message).
            assert parts[1].get_content() == sanitize_body_html(html)
            assert parts[1].get_payload(decode=True) == sanitize_body_html(html).encode()
            assert message["Bcc"] is None
            assert b"text/plain" in raw
            assert b"text/html" in raw
    finally:
        sink.close()


def test_envelope_includes_cc_and_bcc_and_bcc_is_not_a_header(client):
    sink = SmtpSink()
    try:
        _connection(client, "billing", sink.port)
        dag_id = _publish(
            client,
            "mail-copies",
            [
                _node(
                    {
                        "smtp_connection": "billing",
                        "to": "ada@example.com, Bob <bob@example.com>",
                        "cc": "ada@example.com; cara@example.com",
                        "bcc": "dee@example.com",
                        "subject": "Copies",
                        "body_html": "<p>Hello</p>",
                    }
                )
            ],
        )
        body = _run(client, dag_id)
    finally:
        sink.close()
    assert body["status"] == "success", body
    recipients, raw = sink.deliveries[0]
    assert recipients == [
        "ada@example.com",
        "bob@example.com",
        "cara@example.com",
        "dee@example.com",
    ]
    message = _parsed(raw)
    assert message["To"] == "ada@example.com, bob@example.com"
    assert message["Cc"] == "ada@example.com, cara@example.com"
    assert message["Bcc"] is None
    assert message["From"] == _FROM
    assert b"Bcc:" not in raw
    assert b"dee@example.com" not in raw.split(b"\r\n\r\n", 1)[0]


def test_attachment_is_sent_and_a_missing_path_does_not_send(client, monkeypatch):
    _keep(monkeypatch)
    monkeypatch.setattr("app.worker.sweep_idle_run_directories", lambda: None)
    sink = SmtpSink()
    try:
        _connection(client, "billing", sink.port)
        present = _publish(
            client,
            "mail-file",
            [_node({"smtp_connection": "billing", "to": "ada@example.com", "attachments": "notes/note.txt"})],
        )
        queued = client.post(f"/dags/{present}/trigger", json={})
        assert queued.status_code == 201, queued.text
        run_id = queued.json()["id"]
        folder = _directory(present, run_id)
        (folder / "notes").mkdir(parents=True)
        (folder / "notes" / "note.txt").write_bytes(b"attach-bytes")
        assert poll_once() == run_id
        sent = client.get(f"/runs/{run_id}").json()

        missing = _publish(
            client,
            "mail-missing",
            [_node({"smtp_connection": "billing", "to": "ada@example.com", "attachments": "missing.bin"})],
        )
        missing_body = _run(client, missing)
        directory = _publish(
            client,
            "mail-directory",
            [_node({"smtp_connection": "billing", "to": "ada@example.com", "attachments": "subdir"})],
        )
        queued_dir = client.post(f"/dags/{directory}/trigger", json={})
        dir_run = queued_dir.json()["id"]
        (_directory(directory, dir_run) / "subdir").mkdir(parents=True)
        assert poll_once() == dir_run
        directory_body = client.get(f"/runs/{dir_run}").json()
        escaped = _publish(
            client,
            "mail-escape",
            [_node({"smtp_connection": "billing", "to": "ada@example.com", "attachments": "../secret"})],
        )
        escaped_body = _run(client, escaped)
    finally:
        sink.close()
    assert sent["status"] == "success", (sent.get("error"), _log(client, run_id, _attempt(sent)["id"])[0])
    assert len(sink.deliveries) == 1
    message = _parsed(sink.deliveries[0][1])
    assert message.get_content_type() == "multipart/mixed"
    parts = message.get_payload()
    assert isinstance(parts, list)
    assert parts[0].get_content_type() == "multipart/alternative"
    attachment = parts[1]
    assert attachment.get_content_type() == "application/octet-stream"
    assert attachment.get_filename() == "note.txt"
    assert "attachment" in attachment["Content-Disposition"]
    assert attachment.get_payload(decode=True) == b"attach-bytes"
    for body, reason in (
        (missing_body, "file is missing"),
        (directory_body, "path is not a file"),
        (escaped_body, "path escapes the run directory"),
    ):
        assert body["status"] == "failed"
        _content, messages = _log(client, body["id"], _attempt(body)["id"])
        assert f"send_email failed: {reason}" in messages
    assert len(sink.deliveries) == 1


def test_an_smtp_error_fails_the_operator(client):
    sink = SmtpSink(reject=True)
    try:
        _connection(client, "billing", sink.port)
        dag_id = _publish(
            client,
            "mail-refused",
            [_node({"smtp_connection": "billing", "to": "ada@example.com", "body_html": "<p>nope</p>"})],
        )
        body = _run(client, dag_id)
    finally:
        sink.close()
    assert body["status"] == "failed"
    content, messages = _log(client, body["id"], _attempt(body)["id"])
    assert "started send_email" in messages
    assert any(message.startswith("send_email exited with code 1:") for message in messages)
    assert "<p>nope</p>" not in content
    assert _PASSWORD not in content
    assert sink.deliveries == []
    assert sink.sessions >= 1


def test_empty_to_is_rejected_and_cc_and_bcc_may_be_omitted(client):
    sink = SmtpSink()
    try:
        _connection(client, "billing", sink.port)
        empty = _publish(client, "mail-empty", [_node({"smtp_connection": "billing", "to": "  "})])
        empty_body = _run(client, empty)
        omitted = _publish(
            client,
            "mail-omitted",
            [_node({"smtp_connection": "billing", "to": "ada@example.com", "body_html": "<p>Hi</p>"})],
        )
        omitted_body = _run(client, omitted)
        bad = _publish(
            client,
            "mail-bad-address",
            [_node({"smtp_connection": "billing", "to": "ada@example.com", "cc": "not an address"})],
        )
        bad_body = _run(client, bad)
        injected = _publish(
            client,
            "mail-subject",
            [_node({"smtp_connection": "billing", "to": "ada@example.com", "subject": "Hello\nBcc: eve@example.com"})],
        )
        injected_body = _run(client, injected)
    finally:
        sink.close()
    assert empty_body["status"] == "failed"
    _content, messages = _log(client, empty_body["id"], _attempt(empty_body)["id"])
    assert "send_email failed: to is required" in messages
    assert bad_body["status"] == "failed"
    _content, bad_messages = _log(client, bad_body["id"], _attempt(bad_body)["id"])
    assert "send_email failed: address is invalid" in bad_messages
    assert injected_body["status"] == "failed"
    _content, injected_messages = _log(client, injected_body["id"], _attempt(injected_body)["id"])
    assert "send_email failed: subject is invalid" in injected_messages
    assert omitted_body["status"] == "success", omitted_body
    recipients, raw = sink.deliveries[0]
    assert recipients == ["ada@example.com"]
    message = _parsed(raw)
    assert message["Cc"] is None
    assert message["Bcc"] is None
    assert sink.sessions == 1


def test_attachment_xcom_expands_and_the_connection_key_does_not(client, monkeypatch, tmp_path, pg_target):
    _keep(monkeypatch)
    database = pg_target
    client.post(
        "/data-sources",
        json={
            "name": "warehouse",
            "jdbc_url": database.jdbc_url,
            "driver": "postgresql",
            "username": database.username,
            "password": database.password,
        },
    )
    sink = SmtpSink()
    try:
        name = "box-{{ input.region }}"
        _connection(client, name, sink.port)
        dag_id = _publish(
            client,
            "mail-xcom",
            [
                {
                    "id": "start",
                    "operator": "start",
                    "display_name": "Start",
                    "config": {},
                    "inputs": [{"name": "region", "type": "string", "required": True}],
                },
                {
                    "id": "export",
                    "display_name": "export",
                    "operator": "sql_export",
                    "pass_output_to_downstream": True,
                    "config": {
                        "data_source": "warehouse",
                        "format": "csv",
                        "sql": "SELECT 'payload-line' AS body",
                    },
                },
                _node(
                    {
                        "smtp_connection": name,
                        "to": "ada@example.com",
                        "attachments": "{{ xcom.export.output_path }}",
                    }
                ),
            ],
            [{"source": "start", "target": "export"}, {"source": "export", "target": "mail"}],
        )
        body = _run(client, dag_id, {"region": "eu"})
    finally:
        sink.close()
    assert body["status"] == "success", body
    message = _parsed(sink.deliveries[0][1])
    parts = message.get_payload()
    assert isinstance(parts, list)
    assert parts[1].get_payload(decode=True).find(b"payload-line") >= 0


def test_dry_run_does_not_open_smtp_or_require_the_file(client):
    sink = SmtpSink()
    try:
        _connection(client, "billing", sink.port)
        half = client.post(
            "/smtp-connections",
            json={
                "name": "half",
                "host": "127.0.0.1",
                "port": sink.port,
                "security": "none",
                "from_address": _FROM,
                "username": "ada",
            },
        )
        assert half.status_code == 201, half.text
        ready = _publish(
            client,
            "mail-dry",
            [
                _node(
                    {
                        "smtp_connection": "billing",
                        "to": "ada@example.com",
                        "attachments": "missing.bin",
                        "body_html": "<p>not sent</p>",
                    }
                )
            ],
        )
        response = client.post(f"/dags/{ready}/dry-run", json={})
        assert response.status_code == 201, response.text
        run_id = response.json()["id"]
        body = client.get(f"/runs/{run_id}").json()
        empty = _publish(client, "mail-dry-empty", [_node({"smtp_connection": "billing", "to": ""})])
        empty_response = client.post(f"/dags/{empty}/dry-run", json={})
        empty_body = client.get(f"/runs/{empty_response.json()['id']}").json()
        locked = _publish(
            client,
            "mail-dry-half",
            [_node({"smtp_connection": "half", "to": "ada@example.com", "attachments": "also-missing.bin"})],
        )
        locked_response = client.post(f"/dags/{locked}/dry-run", json={})
        locked_body = client.get(f"/runs/{locked_response.json()['id']}").json()
        with get_session_factory()() as session:
            row = session.scalars(select(SmtpConnection).where(SmtpConnection.name == "billing")).one()
            row.host = "bad host"
            row.from_address = "not-an-address"
            session.commit()
        broken = _publish(
            client,
            "mail-dry-broken",
            [_node({"smtp_connection": "billing", "to": "ada@example.com"})],
        )
        broken_response = client.post(f"/dags/{broken}/dry-run", json={})
        broken_body = client.get(f"/runs/{broken_response.json()['id']}").json()
    finally:
        sink.close()
    assert sink.sessions == 0
    assert sink.deliveries == []
    assert body["status"] == "success", body
    content, _messages = _log(client, run_id, _attempt(body)["id"])
    assert "dry-run: send_email checked; not executed" in content
    assert "<p>not sent</p>" not in content
    assert _PASSWORD not in content
    assert empty_body["status"] == "failed"
    empty_log, _empty_messages = _log(client, empty_body["id"], _attempt(empty_body)["id"])
    assert "dry-run: send_email: to is required" in empty_log
    assert locked_body["status"] == "failed"
    locked_log, _locked_messages = _log(client, locked_body["id"], _attempt(locked_body)["id"])
    assert "dry-run: send_email: username requires a password" in locked_log
    assert broken_body["status"] == "failed"
    broken_log, _broken_messages = _log(client, broken_body["id"], _attempt(broken_body)["id"])
    assert "dry-run: send_email: host is invalid" in broken_log or "from address is invalid" in broken_log


def _dry_run_address_problem(config: dict) -> str | None:
    prepared, problem = _prepared_for_check({"smtp_connection": "1", **config})
    if problem is not None:
        return problem
    try:
        mail = parse_send_email(prepared)
    except EmailRejected as exc:
        return exc.reason
    assert mail.to or mail.cc or mail.bcc
    return None


@pytest.mark.parametrize(
    "to",
    [
        "prefix-{{ var.alert_to }}",
        "{{ var.local }}@example.com",
        "ops-{{ ds_nodash }}@example.com",
        "prefix-{{ var.alert_to }}, second@example.com",
        "prefix-{{ input.owner }}; Ops <{{ xcom.prep.owner }}>",
        "{{ ds }}-{{ xcom.prep.owner }}@example.com",
    ],
)
def test_dry_run_accepts_prefixed_and_mixed_dynamic_recipients(to):
    assert _dry_run_address_problem({"to": to}) is None


@pytest.mark.parametrize(
    ("to", "reason"),
    [
        (
            "prefix-{{ var.alert_to }}\r\nBcc: evil@example.com",
            "address must not contain control characters",
        ),
        ("Ops <{{ var.alert_to }}", "address is invalid"),
        ("Ops {{ var.alert_to }}>", "address is invalid"),
        ("prefix-{{ var.alert_to", "address is invalid"),
        ("prefix-{{ var.alert_to }}}}", "address is invalid"),
        ("prefix-{{ var.to@example.com", "address is invalid"),
        ("bad address-{{ var.alert_to }}", "address is invalid"),
        ("a@b-{{ var.alert_to }}@example.com", "address is invalid"),
        ("a@@{{ var.alert_to }}", "address is invalid"),
        ("prefix-{{ ds }}", "address is invalid"),
        ("{{ ds }}", "address is invalid"),
        ("not-an-email", "address is invalid"),
        ("@{{ var.alert_to }}", "address is invalid"),
        ("<>", "address is invalid"),
        ("a@example.com, <>", "address is invalid"),
    ],
)
def test_dry_run_still_rejects_invalid_literals_around_placeholders(to, reason):
    assert _dry_run_address_problem({"to": to}) == reason


def test_parse_address_list_handles_quotes_and_domain_validation():
    from app.services.mail_address import MailboxInvalid, parse_address_list, require_mailbox

    assert parse_address_list('"Ops, Team" <ops@example.com>') == ["ops@example.com"]
    assert parse_address_list(
        '"Ops, Team" <ops@example.com>, "Dev; On-call" <oncall@sub.example.com>'
    ) == ["ops@example.com", "oncall@sub.example.com"]
    assert parse_address_list(r'"A \"B, C\"" <abc@example.com>') == ["abc@example.com"]

    for bad in (
        '"Ops, Team <ops@example.com>',
        '"Ops, Team" <ops@example.com',
        "user@evil",
        "a@.com",
        "a@b.",
        "a@b..c",
        "a@.",
    ):
        with pytest.raises(MailboxInvalid):
            parse_address_list(bad)

    assert require_mailbox("ops@example.com") == "ops@example.com"
    for bad in ("user@evil", "a@.com", "a@b."):
        with pytest.raises(MailboxInvalid):
            require_mailbox(bad)

    assert _dry_run_address_problem({"to": '"Ops, Team" <ops@example.com>'}) is None
    assert _dry_run_address_problem({"to": '"Ops, Team" <{{ var.alert_to }}>'}) is None
    assert _dry_run_address_problem({"to": '"Ops, Team <ops@example.com>'}) == "address is invalid"
    assert _dry_run_address_problem({"to": "prefix-{{ var.alert_to }}@evil"}) == "address is invalid"
    assert _dry_run_address_problem({"to": "prefix-{{ var.alert_to }}"}) is None
    assert _dry_run_address_problem({"to": "{{ var.local }}@example.com"}) is None
    assert _dry_run_address_problem({"to": "ops-{{ ds_nodash }}@example.com"}) is None


def test_dry_run_accepts_prefixed_dynamic_copy_recipient():
    config = {
        "to": "owner@example.com",
        "cc": "prefix-{{ var.alert_to }}",
        "bcc": "Ops <{{ input.auditor }}>",
    }
    assert _dry_run_address_problem(config) is None


def test_dry_run_accepts_templated_recipients_and_rejects_invalid_literals(client):
    sink = SmtpSink()
    try:
        _connection(client, "billing", sink.port)
        variables = [{"name": "alert_to", "value": "oncall@example.com"}]
        valid = {
            "ops-{{ ds_nodash }}@example.com": "mail-dry-macro",
            "{{ var.alert_to }}": "mail-dry-var",
            "Ops <{{ var.alert_to }}>": "mail-dry-name",
            "{{ var.alert_to }}, second@example.com": "mail-dry-mixed",
        }
        for to, name in valid.items():
            dag_id = _publish(
                client,
                name,
                [_node({"smtp_connection": "billing", "to": to})],
                variables=variables,
            )
            response = client.post(f"/dags/{dag_id}/dry-run", json={})
            assert response.status_code == 201, response.text
            body = client.get(f"/runs/{response.json()['id']}").json()
            assert body["status"] == "success", (to, body)
            content, _messages = _log(client, body["id"], _attempt(body)["id"])
            assert "dry-run: send_email checked; not executed" in content
        invalid = {
            "not-an-address": "mail-dry-invalid",
            "{{ var.alert_to }}, bad": "mail-dry-mixed-invalid",
            "ops-{{ ds_nodash }}@example.com, bad": "mail-dry-macro-invalid",
            "{{ ds }}": "mail-dry-date-only",
        }
        for to, name in invalid.items():
            dag_id = _publish(
                client,
                name,
                [_node({"smtp_connection": "billing", "to": to})],
                variables=variables,
            )
            response = client.post(f"/dags/{dag_id}/dry-run", json={})
            assert response.status_code == 201, response.text
            body = client.get(f"/runs/{response.json()['id']}").json()
            assert body["status"] == "failed", (to, body)
            content, _messages = _log(client, body["id"], _attempt(body)["id"])
            assert "dry-run: send_email: address is invalid" in content
    finally:
        sink.close()
    assert sink.sessions == 0


def _files(dag_id: int, run_id: int) -> list[Path]:
    root = _directory(dag_id, run_id)
    if not root.exists():
        return []
    return [path for path in root.rglob("*") if path.is_file()]
