"""Phase C2: admission timeout rules and the five legacy operators.

The shared contract is defined by ``OperatorOutcome`` and the existing engine
paths. These tests pin the Phase C2 additions around it:

* admission accepts absent, ``null``, blank strings, ``0`` and positive finite
  numbers, and refuses a bool, a non-blank string, non-finite, negative, or
  above-maximum ``timeout_seconds`` with one English sentence;
* execution keeps the legacy defensive fallback and clamp for old snapshots;
* a real timeout is never retried, for bash, python and ssh;
* a ``send_email`` debug/try-run preview builds and validates the message but
  never opens SMTP.
"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.database import get_session_factory
from app.models.dag_version import DagVersion
from app.services.operators import python as python_module
from app.services.operators import send_email as send_email_module
from app.services.operators import sftp as sftp_module
from app.services.operators import ssh as ssh_module
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.catalog import check_operator
from app.services.operators.limits import timeout_error
from app.services.timeouts import effective_timeout
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

_MESSAGE = "timeout_seconds must be a finite number between 0 and 86400"

_OPERATOR_CONFIGS = [
    ("bash", {"command": "true"}),
    ("python", {"code": "print(1)"}),
    ("ssh", {"host": "1", "command": "true"}),
    ("sftp", {"host": "1", "direction": "put", "local_path": "a", "remote_path": "b"}),
    ("send_email", {"smtp_connection": "1", "to": "ada@example.com"}),
]

_BAD_TIMEOUTS = [
    True,
    "30",
    float("nan"),
    float("inf"),
    float("-inf"),
    -1,
    86_400.1,
    86_401,
    1e308,
]


class _Cancel:
    cancelled = False

    def wait(self, _timeout: float) -> bool:
        return False

    def bind_process_group(self, _pid: int) -> None:
        return None

    def bind_sql(self, _connection: object) -> None:
        return None


def _dag(client, name: str, operator: str, config: dict) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "work",
                        "display_name": "work",
                        "operator": operator,
                        "config": config,
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    return dag_id


def _definition(operator: str, config: dict) -> dict:
    return {
        "nodes": [
            {
                "id": "work",
                "display_name": "work",
                "operator": operator,
                "config": config,
            }
        ],
        "edges": [],
    }


def _run(client, dag_id: int) -> dict:
    queued = client.post(f"/dags/{dag_id}/trigger", json={})
    assert queued.status_code == 201, queued.text
    run_id = queued.json()["id"]
    assert poll_once() is not None
    return client.get(f"/runs/{run_id}").json()


def _attempts(body: dict) -> list[dict]:
    return [row for row in body["attempts"] if row["node_id"] == "work"]


def _content(client, run_id: int, attempt_id: int) -> str:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    return response.json()["content"]


def _ctx(
    *,
    operator: str,
    config: dict,
    log_path: Path,
    timeout_seconds: float | None = 5,
    preview: bool = False,
) -> AttemptCtx:
    return AttemptCtx(
        operator=operator,
        run_id=1,
        dag_id=1,
        attempt_id=1,
        node_id="work",
        config=config,
        visible=config,
        log_path=log_path,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=timeout_seconds,
        run_dir=Path("/tmp"),
        parents=set(),
        typed={},
        outgoing=(),
        preview=preview,
    )


class _SlowLaunch:
    hostname = "slow.example"
    port = 22
    username = None
    extra_note = None

    def start(self, _command: str, stdout, _budget) -> subprocess.Popen[bytes]:
        return subprocess.Popen(
            ["sleep", "5"],
            stdout=stdout,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )


class _BrokenSftp:
    def put(self, _local: Path, _remote: str) -> int:
        raise sftp_module.credentials.SftpError("timeout")

    def get(self, _remote: str, _local: Path) -> int:
        raise sftp_module.credentials.SftpError("timeout")

    def close(self) -> None:
        return None


class _BrokenSmtp:
    def send(self, _payload: bytes, _recipients) -> None:
        raise send_email_module.credentials.SmtpDeliveryError("timed out")

    def close(self) -> None:
        return None


class _RecordingSmtp:
    def __init__(self) -> None:
        self.sent: list[list[str]] = []
        self.closed = False

    def send(self, _payload: bytes, recipients) -> None:
        self.sent.append(list(recipients))

    def close(self) -> None:
        self.closed = True


@pytest.mark.parametrize(("operator", "config"), _OPERATOR_CONFIGS)
@pytest.mark.parametrize("value", _BAD_TIMEOUTS)
def test_check_operator_rejects_a_bad_timeout(operator, config, value):
    problem = check_operator(
        operator,
        {**config, "timeout_seconds": value},
        CheckEnv(parents=set(), scope=None),  # type: ignore[arg-type]
    )
    assert problem == f"{operator}: {_MESSAGE}"


@pytest.mark.parametrize(("operator", "config"), _OPERATOR_CONFIGS)
def test_timeout_helper_accepts_zero_null_blank_absent_and_the_maximum(operator, config):
    assert timeout_error(config) is None
    assert timeout_error({**config, "timeout_seconds": 0}) is None
    assert timeout_error({**config, "timeout_seconds": None}) is None
    assert timeout_error({**config, "timeout_seconds": ""}) is None
    assert timeout_error({**config, "timeout_seconds": "   "}) is None
    assert timeout_error({**config, "timeout_seconds": 86_400}) is None


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("30", None),
        ("", None),
        ("   ", None),
        (float("nan"), None),
        (float("inf"), None),
        (float("-inf"), None),
        (-1, None),
        (10**400, None),
        (1e308, 86_400.0),
        (0, None),
        (None, None),
    ],
)
def test_effective_timeout_is_defensive_for_old_snapshots(value, expected):
    assert effective_timeout({"timeout_seconds": value}) == expected


def test_effective_timeout_default_applies_only_when_the_key_is_omitted(monkeypatch):
    monkeypatch.setenv("NODE_DEFAULT_TIMEOUT_SECONDS", "7")
    get_settings.cache_clear()
    assert effective_timeout({}) == 7
    assert effective_timeout({"timeout_seconds": None}) is None
    assert effective_timeout({"timeout_seconds": ""}) is None
    assert effective_timeout({"timeout_seconds": "   "}) is None
    assert effective_timeout({"timeout_seconds": 0}) is None
    assert effective_timeout({"timeout_seconds": 12}) == 12


@pytest.mark.parametrize(("operator", "config"), _OPERATOR_CONFIGS)
def test_draft_save_rejects_a_bad_timeout(client, operator, config):
    created = client.post(
        "/dags", json={"name": f"c2-draft-{operator}", "concurrency": 1}
    )
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    response = client.put(
        f"/dags/{dag_id}/draft",
        json={
            "definition": _definition(operator, {**config, "timeout_seconds": 86_401})
        },
    )
    assert response.status_code == 400, response.text
    assert response.json()["detail"] == f"{operator}: {_MESSAGE}"


@pytest.mark.parametrize(("operator", "config"), _OPERATOR_CONFIGS)
def test_publish_rejects_a_bad_timeout(client, operator, config):
    created = client.post(
        "/dags", json={"name": f"c2-publish-{operator}", "concurrency": 1}
    )
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    response = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": _definition(operator, {**config, "timeout_seconds": -1})},
    )
    assert response.status_code == 400, response.text
    assert response.json()["detail"] == f"{operator}: {_MESSAGE}"


def test_publish_accepts_zero_null_blank_and_the_maximum(client):
    created = client.post("/dags", json={"name": "c2-publish-ok", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    for index, value in enumerate((0, 86_400, None, "", "   ")):
        draft = client.put(
            f"/dags/{dag_id}/draft",
            json={
                "definition": _definition(
                    "bash", {"command": "true", "timeout_seconds": value}
                )
            },
        )
        assert draft.status_code == 200, (index, draft.text)
        response = client.post(
            f"/dags/{dag_id}/versions",
            json={
                "definition": _definition(
                    "bash", {"command": "true", "timeout_seconds": value}
                )
            },
        )
        assert response.status_code == 201, (index, response.text)


@pytest.mark.parametrize(("operator", "config"), _OPERATOR_CONFIGS)
def test_debug_and_try_run_reject_a_bad_timeout(client, operator, config):
    created = client.post(
        "/dags", json={"name": f"c2-debug-{operator}", "concurrency": 1}
    )
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    bad = _definition(operator, {**config, "timeout_seconds": "30"})

    debugged = client.post(f"/dags/{dag_id}/debug", json={"definition": bad})
    assert debugged.status_code == 400, debugged.text
    assert debugged.json()["detail"] == f"{operator}: {_MESSAGE}"

    tried = client.post(
        f"/dags/{dag_id}/try-run",
        json={"node_id": "work", "definition": bad},
    )
    assert tried.status_code == 400, tried.text
    assert tried.json()["detail"] == f"{operator}: {_MESSAGE}"


def test_dry_run_reports_a_bad_timeout_through_check_operator(client):
    created = client.post("/dags", json={"name": "c2-dry-limit", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    response = client.post(
        f"/dags/{dag_id}/dry-run",
        json={
            "definition": _definition(
                "bash", {"command": "echo no", "timeout_seconds": 86_401}
            )
        },
    )
    assert response.status_code == 201, response.text
    body = client.get(f"/runs/{response.json()['id']}").json()
    assert body["status"] == "failed", body
    rows = _attempts(body)
    log = _content(client, body["id"], rows[0]["id"])
    assert f"dry-run: bash: {_MESSAGE}" in log


def test_old_snapshots_with_bad_timeouts_still_run(client):
    bad_ids = []
    for name, value in (
        ("c2-legacy-string", "30"),
        ("c2-legacy-negative", -1),
        ("c2-legacy-huge", 1e308),
    ):
        dag_id = _dag(
            client,
            name,
            "bash",
            {"command": f"echo {name}", "timeout_seconds": 5},
        )
        with get_session_factory()() as session:
            version = session.scalars(
                select(DagVersion).where(DagVersion.dag_id == dag_id)
            ).one()
            mutated = dict(version.definition)
            nodes = [dict(node) for node in mutated["nodes"]]
            nodes[0]["config"] = {**nodes[0]["config"], "timeout_seconds": value}
            mutated["nodes"] = nodes
            version.definition = mutated
            session.commit()
        bad_ids.append(dag_id)
    good_id = _dag(client, "c2-legacy-good", "bash", {"command": "echo good"})

    queued = [
        client.post(f"/dags/{dag_id}/trigger", json={}).json()["id"]
        for dag_id in [*bad_ids, good_id]
    ]
    for _ in queued:
        assert poll_once() is not None

    for run_id in queued:
        body = client.get(f"/runs/{run_id}").json()
        assert body["status"] == "success", body


@pytest.mark.parametrize(
    "operator,code", [("bash", "sleep 5"), ("python", "import time\ntime.sleep(5)\n")]
)
def test_a_real_timeout_is_not_retried(client, operator, code):
    key = "command" if operator == "bash" else "code"
    dag_id = _dag(
        client,
        f"c2-timeout-{operator}",
        operator,
        {key: code, "timeout_seconds": 1, "max_retries": 3},
    )
    body = _run(client, dag_id)

    assert body["status"] == "failed", body
    rows = _attempts(body)
    assert len(rows) == 1, rows
    assert rows[0]["status"] == "failed"
    log = _content(client, body["id"], rows[0]["id"])
    assert f"{operator} failed: timeout" in log


def test_python_and_ssh_timeout_outcomes_are_not_retryable(tmp_path):
    python_log = tmp_path / "python-timeout.log"
    python_outcome = python_module.run_python(
        source="import time\ntime.sleep(5)\n",
        log_path=python_log,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=0.2,
        cwd=str(tmp_path),
    )
    assert python_outcome.status == "failed"
    assert python_outcome.retryable is False

    ssh_log = tmp_path / "ssh-timeout.log"
    ssh_outcome = ssh_module.run_ssh(
        launch=_SlowLaunch(),  # type: ignore[arg-type]
        command="sleep 5",
        log_path=ssh_log,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=0.2,
    )
    assert ssh_outcome.status == "failed"
    assert ssh_outcome.retryable is False


def test_sftp_transfer_timeout_is_not_retryable(tmp_path, monkeypatch):
    config = {
        "host": "1",
        "direction": "put",
        "local_path": "payload.txt",
        "remote_path": "/incoming/payload.txt",
    }
    from app.services.run_files import run_dir_path

    run_dir = run_dir_path(1, 1)
    run_dir.mkdir(parents=True, exist_ok=True)
    (run_dir / "payload.txt").write_text("payload", encoding="utf-8")
    monkeypatch.setattr(
        sftp_module.credentials,
        "open_sftp_session",
        lambda *_args, **_kwargs: _BrokenSftp(),
    )

    outcome = sftp_module.execute(
        _ctx(operator="sftp", config=config, log_path=tmp_path / "sftp.log")
    )

    assert outcome.status == "failed"
    assert outcome.retryable is False


def test_send_email_timeout_is_not_retryable(tmp_path, monkeypatch):
    config = {
        "smtp_connection": "1",
        "to": "ada@example.com",
        "subject": "hello",
        "body_html": "<p>hello</p>",
    }
    monkeypatch.setattr(
        send_email_module.credentials,
        "resolve_smtp_connection",
        lambda *_args, **_kwargs: "notices@example.com",
    )
    monkeypatch.setattr(
        send_email_module.credentials,
        "open_smtp",
        lambda *_args, **_kwargs: _BrokenSmtp(),
    )

    outcome = send_email_module.execute(
        _ctx(operator="send_email", config=config, log_path=tmp_path / "mail.log")
    )

    assert outcome.status == "failed"
    assert outcome.retryable is False


def _smtp_connection(client, name: str) -> None:
    created = client.post(
        "/smtp-connections",
        json={
            "name": name,
            "host": "127.0.0.1",
            "port": 2525,
            "security": "none",
            "from_address": "notices@example.com",
        },
    )
    assert created.status_code == 201, created.text


def test_send_email_debug_preview_never_opens_smtp(client, monkeypatch):
    _smtp_connection(client, "preview")
    dag_id = _dag(
        client,
        "c2-mail-preview",
        "send_email",
        {
            "smtp_connection": "preview",
            "to": "ada@example.com, grace@example.com",
            "subject": "preview",
            "body_html": "<p>never sent</p>",
        },
    )
    smtp = _RecordingSmtp()
    calls: list[str] = []

    def _open(*_args, **_kwargs):
        calls.append("open")
        return smtp

    monkeypatch.setattr(send_email_module.credentials, "open_smtp", _open)

    debugged = client.post(f"/dags/{dag_id}/debug", json={})
    assert debugged.status_code == 201, debugged.text
    preview = debugged.json()
    assert preview["status"] == "success", preview
    assert calls == []
    rows = _attempts(preview)
    log = _content(client, preview["id"], rows[0]["id"])
    assert "preview: email not sent (2 recipients)" in log
    assert "never sent" not in log
    assert "ada@example.com" not in log
    assert "grace@example.com" not in log

    tried = client.post(f"/dags/{dag_id}/try-run", json={"node_id": "work"})
    assert tried.status_code == 201, tried.text
    tried_run_id = tried.json()["id"]
    assert poll_once() is not None
    attempt = client.get(f"/runs/{tried_run_id}").json()
    assert attempt["status"] == "success", attempt
    assert calls == []
    tried_log = _content(client, attempt["id"], _attempts(attempt)[0]["id"])
    assert "preview: email not sent (2 recipients)" in tried_log

    formal = client.post(f"/dags/{dag_id}/trigger", json={})
    assert formal.status_code == 201, formal.text
    assert poll_once() is not None
    final = client.get(f"/runs/{formal.json()['id']}").json()
    assert final["status"] == "success", final
    assert calls == ["open"]
    assert smtp.sent == [["ada@example.com", "grace@example.com"]]
    assert smtp.closed is True


def test_send_email_preview_still_refuses_a_missing_attachment(client, monkeypatch):
    _smtp_connection(client, "preview-missing")
    dag_id = _dag(
        client,
        "c2-mail-preview-missing",
        "send_email",
        {
            "smtp_connection": "preview-missing",
            "to": "ada@example.com",
            "attachments": "missing.bin",
        },
    )

    def _forbidden(*_args, **_kwargs):
        raise AssertionError("preview opened SMTP")

    monkeypatch.setattr(send_email_module.credentials, "open_smtp", _forbidden)

    response = client.post(f"/dags/{dag_id}/debug", json={})
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["status"] == "failed", body
    rows = _attempts(body)
    log = _content(client, body["id"], rows[0]["id"])
    assert "send_email failed: file is missing" in log
