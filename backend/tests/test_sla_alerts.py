"""Duration SLA warnings: validation, atomic claim, delivery, audit, portability."""

from __future__ import annotations

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.run import Run, RunStatus
from app.services.lifecycle import utcnow
from app.services.sla_alerts import _candidates, format_sla_duration, sweep_sla_alerts
from app.worker import poll_once
from tests.test_failure_alerts import (
    HTTP_PASSWORD,
    SMTP_PASSWORD,
    CaptureServer,
    SmtpSink,
    _alert_body,
    _audits,
    _http_connection,
    _parsed,
    _publish,
    _put_alerts,
    _smtp_connection,
    _task,
    allow_loopback,  # noqa: F401 - imported pytest fixture
)

def _simple_definition() -> dict:
    return {
        "nodes": [
            {
                "id": "work",
                "display_name": "Work",
                "operator": "bash",
                "config": {"command": "echo sla"},
            }
        ],
        "edges": [],
    }


def _wait_definition(node_id: str = "wait", seconds: int = 3600) -> dict:
    return {
        "nodes": [
            {
                "id": node_id,
                "display_name": "Wait",
                "operator": "timedelta",
                "config": {"seconds": seconds},
            }
        ],
        "edges": [],
    }


def _version_id(client, dag_id: int) -> int:
    detail = client.get(f"/dags/{dag_id}").json()
    return int(detail["active_version_id"])


def _insert_run(
    dag_id: int,
    version_id: int,
    *,
    status: RunStatus = RunStatus.RUNNING,
    started_ago: float | None = 300.0,
    triggered_by: str = "sla-tester",
    **overrides: object,
) -> int:
    now = utcnow()
    started_at = None if started_ago is None else now - timedelta(seconds=started_ago)
    values: dict = {
        "dag_id": dag_id,
        "dag_version_id": version_id,
        "status": status,
        "triggered_by": triggered_by,
        "scheduled": False,
        "debug": False,
        "dry_run": False,
        "try_node_id": None,
        "node_mode": True,
        "started_at": started_at,
        "heartbeat_at": now if status is RunStatus.RUNNING else None,
        "worker_id": "sla-worker" if status is RunStatus.RUNNING else None,
    }
    values.update(overrides)
    with get_session_factory()() as session:
        run = Run(**values)
        session.add(run)
        session.commit()
        return int(run.id)


def _update_run(run_id: int, **values: object) -> None:
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        assert run is not None
        for key, value in values.items():
            setattr(run, key, value)
        session.commit()


def _add_attempt(run_id: int, node_id: str, status: object, **values: object) -> None:
    with get_session_factory()() as session:
        session.add(
            Attempt(
                run_id=run_id,
                node_id=node_id,
                attempt_number=1,
                status=status,
                **values,
            )
        )
        session.commit()


def _run_row(run_id: int) -> Run:
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        assert run is not None
        session.expunge(run)
        return run


def _sla_setup(client, name: str, smtp_port: int, http_base: str) -> tuple[dict, dict, int]:
    smtp = _smtp_connection(client, f"{name} SMTP", smtp_port)
    http = _http_connection(client, f"{name} Hook", http_base, with_auth=True)
    dag_id = _task(client, name)
    _publish(client, dag_id, _simple_definition())
    return smtp, http, dag_id


def test_sla_settings_validation_api_and_audit(client):
    smtp = _smtp_connection(client, "SLA Settings SMTP", 2525)
    http = _http_connection(client, "SLA Settings Hook", "https://hooks.example/base")
    dag_id = _task(client, "SLA Settings Task")

    defaults = client.get(f"/dags/{dag_id}/failure-alerts")
    assert defaults.status_code == 200, defaults.text
    assert defaults.json()["sla_seconds"] is None
    assert client.get(f"/dags/{dag_id}").json()["failure_alerts"]["sla_seconds"] is None

    channels = {
        "email_enabled": True,
        "email_to": ["ops@example.com"],
        "smtp_connection_id": smtp["id"],
    }
    for invalid in (59, 0, -1, 604801, 999_999, True, 300.5, "300"):
        response = client.put(
            f"/dags/{dag_id}/failure-alerts",
            json=_alert_body(sla_seconds=invalid, **channels),
        )
        assert response.status_code == 422, (invalid, response.status_code, response.text)

    # An SLA with no delivery channel is refused with a clear message.
    for body in (
        _alert_body(sla_seconds=300),
        _alert_body(sla_seconds=300, alert_on_failure=True),
    ):
        response = client.put(f"/dags/{dag_id}/failure-alerts", json=body)
        assert response.status_code == 422, response.text
        assert "enable email or webhook alerts" in response.json()["detail"]

    # Channel requirements still apply when SLA is set.
    missing_smtp = client.put(
        f"/dags/{dag_id}/failure-alerts",
        json=_alert_body(sla_seconds=300, email_enabled=True, email_to=["ops@example.com"]),
    )
    assert missing_smtp.status_code == 422
    assert "smtp_connection_id" in missing_smtp.json()["detail"]

    # Webhook-only channel works with the failure-alert master switch off.
    webhook_only = _put_alerts(
        client,
        dag_id,
        alert_on_failure=False,
        webhook_enabled=True,
        http_connection_id=http["id"],
        webhook_path="/hooks/sla",
        sla_seconds=300,
    )
    assert webhook_only.status_code == 200, webhook_only.text
    saved = webhook_only.json()
    assert saved["sla_seconds"] == 300
    assert saved["alert_on_failure"] is False
    assert saved["webhook_enabled"] is True
    assert client.get(f"/dags/{dag_id}/failure-alerts").json() == saved
    assert client.get(f"/dags/{dag_id}").json()["failure_alerts"] == saved
    assert SMTP_PASSWORD not in webhook_only.text and HTTP_PASSWORD not in webhook_only.text

    audits = _audits(client, "failure_alerts_updated")
    assert len(audits) == 1
    audit = audits[0]
    assert audit["resource_type"] == "dag"
    assert audit["resource_id"] == str(dag_id)
    assert audit["detail"]["sla_seconds"] == 300
    assert "sla_seconds" in audit["detail"]["changed_fields"]
    assert SMTP_PASSWORD not in json.dumps(audit) and HTTP_PASSWORD not in json.dumps(audit)

    # Boundaries are accepted; changing only the SLA records the changed field.
    for boundary in (60, 604800):
        response = _put_alerts(
            client,
            dag_id,
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/hooks/sla",
            sla_seconds=boundary,
        )
        assert response.status_code == 200, (boundary, response.text)
        assert response.json()["sla_seconds"] == boundary

    # Combined email + webhook channels and clearing the threshold.
    combined = _put_alerts(
        client,
        dag_id,
        alert_on_failure=True,
        email_enabled=True,
        email_to=["ops@example.com"],
        smtp_connection_id=smtp["id"],
        webhook_enabled=True,
        http_connection_id=http["id"],
        webhook_path="/hooks/sla",
        sla_seconds=600,
    )
    assert combined.status_code == 200, combined.text
    assert combined.json()["sla_seconds"] == 600
    cleared = _put_alerts(
        client,
        dag_id,
        alert_on_failure=True,
        email_enabled=True,
        email_to=["ops@example.com"],
        smtp_connection_id=smtp["id"],
        sla_seconds=None,
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["sla_seconds"] is None
    cleared_audit = _audits(client, "failure_alerts_updated")[0]
    assert cleared_audit["detail"]["sla_seconds"] is None
    assert "sla_seconds" in cleared_audit["detail"]["changed_fields"]

    # Removing every channel while an SLA is still submitted is refused.
    no_channel = _put_alerts(
        client,
        dag_id,
        alert_on_failure=False,
        sla_seconds=300,
    )
    assert no_channel.status_code == 422

    # The live test endpoint accepts the same payload shape including SLA.
    test_response = client.post(
        f"/dags/{dag_id}/failure-alerts/test",
        json=_alert_body(
            alert_on_failure=False,
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/hooks/sla",
            sla_seconds=300,
        ),
    )
    assert test_response.status_code == 200, test_response.text


def test_formal_run_sla_alert_email_webhook_once_and_audit(
    client, allow_loopback, monkeypatch
):
    sink = SmtpSink()
    capture = CaptureServer()
    try:
        monkeypatch.setenv("PUBLIC_BASE_URL", "https://taskops.example/app/")
        get_settings.cache_clear()
        smtp, http, dag_id = _sla_setup(client, "Nightly SLA", sink.port, capture.base_url)
        version_id = _version_id(client, dag_id)
        saved = _put_alerts(
            client,
            dag_id,
            alert_on_failure=False,
            email_enabled=True,
            email_to=["ops@example.com"],
            email_cc=["cc@example.com"],
            email_bcc=["bcc@example.com"],
            smtp_connection_id=smtp["id"],
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/hooks/sla",
            sla_seconds=300,
        )
        assert saved.status_code == 200, saved.text

        run_id = _insert_run(dag_id, version_id, started_ago=420)
        _add_attempt(run_id, "done", RunStatus.SUCCESS)
        _add_attempt(run_id, "extract", RunStatus.RUNNING)
        _add_attempt(
            run_id,
            "wait_sensor",
            AttemptStatus.RESCHEDULED,
            reschedule_at=utcnow() + timedelta(hours=1),
        )
        _add_attempt(run_id, "old_history", RunStatus.RUNNING, read_only=True)
        _add_attempt(run_id, "failed_node", RunStatus.FAILED)

        assert sweep_sla_alerts() == [run_id]

        row = _run_row(run_id)
        assert row.status is RunStatus.RUNNING
        assert row.finished_at is None
        assert row.sla_alerted_at is not None

        assert len(sink.deliveries) == 1
        recipients, raw = sink.deliveries[0]
        assert recipients == ["ops@example.com", "cc@example.com", "bcc@example.com"]
        message = _parsed(raw)
        assert message["From"] == "alerts@example.com"
        assert message["To"] == "ops@example.com"
        assert message["Cc"] == "cc@example.com"
        assert message["Bcc"] is None
        assert message["Subject"] == (
            f'[TaskOps SLA Warning] Task "Nightly SLA" Run {run_id} exceeded 5 minutes'
        )
        text = message.get_content()
        assert "Task: Nightly SLA" in text
        assert f"Run ID: {run_id}" in text
        assert "Trigger: manual" in text
        assert "Started at: " in text and "Z" in text
        assert "Elapsed: 7 minutes (420 seconds)" in text
        assert "SLA threshold: 5 minutes (300 seconds)" in text
        assert "Active nodes: extract, wait_sensor" in text
        assert f"Run URL: https://taskops.example/app/runs/{run_id}" in text
        assert SMTP_PASSWORD not in text

        assert len(capture.requests) == 1
        posted = capture.requests[0]
        assert posted["path"] == "/hooks/sla"
        assert posted["headers"]["authorization"].startswith("Basic ")
        payload = json.loads(posted["body"])
        assert set(payload) == {
            "event",
            "task_id",
            "task_name",
            "run_id",
            "status",
            "trigger_type",
            "started_at",
            "elapsed_seconds",
            "sla_seconds",
            "active_nodes",
            "run_url",
        }
        assert payload["event"] == "run_sla_exceeded"
        assert payload["task_id"] == dag_id
        assert payload["task_name"] == "Nightly SLA"
        assert payload["run_id"] == run_id
        assert payload["status"] == "running"
        assert payload["trigger_type"] == "manual"
        assert payload["started_at"].endswith("Z")
        assert payload["elapsed_seconds"] == 420
        assert payload["sla_seconds"] == 300
        assert payload["active_nodes"] == ["extract", "wait_sensor"]
        assert payload["run_url"] == f"https://taskops.example/app/runs/{run_id}"
        assert SMTP_PASSWORD not in posted["body"].decode()
        assert HTTP_PASSWORD not in posted["body"].decode()

        sent = [
            row
            for row in _audits(client, "sla_alert_sent")
            if row["resource_id"] == str(run_id)
        ]
        assert len(sent) == 1
        audit = sent[0]
        assert audit["actor"] == "worker"
        assert audit["resource_type"] == "run"
        assert audit["resource_id"] == str(run_id)
        detail = audit["detail"]
        assert detail["status"] == "sent"
        assert detail["channels"] == ["email", "webhook"]
        assert detail["failed_channels"] == []
        assert detail["results"]["email"] == {"ok": True, "error": None}
        assert detail["results"]["webhook"] == {"ok": True, "error": None}
        assert detail["task_id"] == dag_id
        assert detail["run_id"] == run_id
        assert detail["trigger_type"] == "manual"
        assert detail["sla_seconds"] == 300
        assert detail["elapsed_seconds"] == 420
        assert detail["active_nodes"] == ["extract", "wait_sensor"]
        assert detail["error_summary"] is None
        assert SMTP_PASSWORD not in json.dumps(audit)
        assert HTTP_PASSWORD not in json.dumps(audit)
        assert _audits(client, "sla_alert_failed") == []

        # Repeated sweeps never send the same run's warning again.
        assert sweep_sla_alerts() == []
        assert sweep_sla_alerts() == []
        assert len(sink.deliveries) == 1
        assert len(capture.requests) == 1
        assert len([row for row in _audits(client, "sla_alert_sent") if row["resource_id"] == str(run_id)]) == 1

        # A second formal run has its own one-time claim.
        second_id = _insert_run(dag_id, version_id, started_ago=600)
        assert sweep_sla_alerts() == [second_id]
        assert len(sink.deliveries) == 2
        assert len(capture.requests) == 2
        assert _run_row(second_id).status is RunStatus.RUNNING
        second_sent = [
            row
            for row in _audits(client, "sla_alert_sent")
            if row["resource_id"] == str(second_id)
        ]
        assert len(second_sent) == 1
    finally:
        sink.close()
        capture.close()


def test_rescheduled_sensor_run_warns_once_on_worker_poll_and_stays_running(
    client, allow_loopback, monkeypatch
):
    monkeypatch.setenv("NODE_LEVEL_CONCURRENCY", "1")
    monkeypatch.setenv("NODE_CANCEL_POLL_MS", "50")
    monkeypatch.setenv("NODE_LEASE_TTL_SECONDS", "60")
    monkeypatch.setenv("PUBLIC_BASE_URL", "")
    get_settings.cache_clear()
    sink = SmtpSink()
    try:
        smtp = _smtp_connection(client, "Sensor SLA SMTP", sink.port)
        dag_id = _task(client, "Parked Sensor SLA")
        _publish(client, dag_id, _wait_definition("wait_sensor", seconds=3600))
        saved = _put_alerts(
            client,
            dag_id,
            alert_on_failure=False,
            email_enabled=True,
            email_to=["ops@example.com"],
            smtp_connection_id=smtp["id"],
            sla_seconds=60,
        )
        assert saved.status_code == 200, saved.text

        triggered = client.post(f"/dags/{dag_id}/trigger", json={})
        assert triggered.status_code == 201, triggered.text
        run_id = int(triggered.json()["id"])
        assert poll_once() is not None

        parked = client.get(f"/runs/{run_id}").json()
        assert parked["status"] == "running", parked
        wait = next(row for row in parked["attempts"] if row["node_id"] == "wait_sensor")
        assert wait["status"] == "rescheduled"
        assert wait["reschedule_at"] is not None
        assert sink.deliveries == []

        # Age the active run past its SLA while the sensor stays parked.
        _update_run(run_id, started_at=utcnow() - timedelta(seconds=125))
        poll_once()

        after = client.get(f"/runs/{run_id}").json()
        assert after["status"] == "running", after
        assert after["finished_at"] is None
        assert _run_row(run_id).sla_alerted_at is not None
        wait_after = next(row for row in after["attempts"] if row["node_id"] == "wait_sensor")
        assert wait_after["status"] == "rescheduled"

        assert len(sink.deliveries) == 1
        message = _parsed(sink.deliveries[0][1])
        assert message["Subject"] == (
            f'[TaskOps SLA Warning] Task "Parked Sensor SLA" Run {run_id} exceeded 1 minute'
        )
        text = message.get_content()
        assert "Active nodes: wait_sensor" in text
        assert "Elapsed: 125 seconds" in text
        assert "SLA threshold: 1 minute (60 seconds)" in text
        assert "Run URL:" not in text

        # More polls and direct sweeps do not duplicate or disturb the run.
        for _ in range(2):
            poll_once()
        assert sweep_sla_alerts() == []
        assert len(sink.deliveries) == 1
        final = client.get(f"/runs/{run_id}").json()
        assert final["status"] == "running"
        wait_final = next(row for row in final["attempts"] if row["node_id"] == "wait_sensor")
        assert wait_final["status"] == "rescheduled"
        sent = [
            row
            for row in _audits(client, "sla_alert_sent")
            if row["resource_id"] == str(run_id)
        ]
        assert len(sent) == 1
        assert _audits(client, "sla_alert_failed") == []
    finally:
        sink.close()


def test_sla_sweep_filters_non_formal_queued_and_unbreached_runs(
    client, allow_loopback, monkeypatch
):
    sink = SmtpSink()
    capture = CaptureServer()
    try:
        monkeypatch.setenv("PUBLIC_BASE_URL", "")
        get_settings.cache_clear()
        smtp, http, dag_id = _sla_setup(client, "SLA Filters", sink.port, capture.base_url)
        version_id = _version_id(client, dag_id)
        assert _put_alerts(
            client,
            dag_id,
            alert_on_failure=False,
            email_enabled=True,
            email_to=["ops@example.com"],
            smtp_connection_id=smtp["id"],
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/hook",
            sla_seconds=60,
        ).status_code == 200

        breached = _insert_run(dag_id, version_id, started_ago=61)
        young = _insert_run(dag_id, version_id, started_ago=30)
        queued = _insert_run(dag_id, version_id, status=RunStatus.QUEUED, started_ago=600)
        unstarted = _insert_run(dag_id, version_id, started_ago=None)
        already_claimed = _insert_run(
            dag_id, version_id, started_ago=600, sla_alerted_at=utcnow()
        )
        debug = _insert_run(dag_id, version_id, started_ago=600, debug=True)
        try_run = _insert_run(
            dag_id, version_id, started_ago=600, debug=True, try_node_id="work"
        )
        dry = _insert_run(dag_id, version_id, started_ago=600, dry_run=True)

        assert sweep_sla_alerts() == [breached]
        assert len(sink.deliveries) == 1
        assert len(capture.requests) == 1
        payload = json.loads(capture.requests[0]["body"])
        assert payload["run_id"] == breached
        assert payload["run_url"] is None
        assert payload["active_nodes"] == []

        # Sweep again: the claimed run stays silent and nothing else fires.
        assert sweep_sla_alerts() == []
        assert len(sink.deliveries) == 1

        for run_id in (young, queued, unstarted, already_claimed, debug, try_run, dry):
            row = _run_row(run_id)
            if run_id != already_claimed:
                assert row.sla_alerted_at is None, run_id
            else:
                assert row.sla_alerted_at is not None
        assert _run_row(debug).status is RunStatus.RUNNING
        assert _run_row(dry).status is RunStatus.RUNNING

        # Clearing the task threshold disables SLA warnings for active runs.
        assert _put_alerts(
            client,
            dag_id,
            alert_on_failure=False,
            email_enabled=True,
            email_to=["ops@example.com"],
            smtp_connection_id=smtp["id"],
            sla_seconds=None,
        ).status_code == 200
        unmonitored = _insert_run(dag_id, version_id, started_ago=600)
        assert sweep_sla_alerts() == []
        assert _run_row(unmonitored).sla_alerted_at is None
        assert len(sink.deliveries) == 1

        # Restoring the threshold re-enables warnings for active runs.
        assert _put_alerts(
            client,
            dag_id,
            alert_on_failure=False,
            email_enabled=True,
            email_to=["ops@example.com"],
            smtp_connection_id=smtp["id"],
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/hook",
            sla_seconds=60,
        ).status_code == 200
        _update_run(young, started_at=utcnow() - timedelta(seconds=120))
        # The run that started while the task had no SLA is picked up too.
        assert sweep_sla_alerts() == [unmonitored, young]
        assert len(sink.deliveries) == 3
        assert len(capture.requests) == 3
        sent_ids = {row["resource_id"] for row in _audits(client, "sla_alert_sent")}
        assert sent_ids == {str(breached), str(young), str(unmonitored)}
        assert _audits(client, "sla_alert_failed") == []
    finally:
        sink.close()
        capture.close()


def test_sla_sweep_not_starved_by_older_unbreached_runs(
    client, allow_loopback, monkeypatch
):
    capture = CaptureServer()
    try:
        monkeypatch.setenv("PUBLIC_BASE_URL", "")
        get_settings.cache_clear()
        http = _http_connection(
            client, "SLA Starvation Hook", capture.base_url, with_auth=True
        )

        waiting_dag = _task(client, "SLA Starvation Waiting")
        _publish(client, waiting_dag, _wait_definition())
        waiting_version = _version_id(client, waiting_dag)
        assert _put_alerts(
            client,
            waiting_dag,
            alert_on_failure=False,
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/waiting",
            sla_seconds=604800,
        ).status_code == 200
        # More than one full candidate batch of older runs, none breached yet.
        fillers = [
            _insert_run(waiting_dag, waiting_version, started_ago=7200)
            for _ in range(60)
        ]

        victim_dag = _task(client, "SLA Starvation Victim")
        _publish(client, victim_dag, _simple_definition())
        victim_version = _version_id(client, victim_dag)
        assert _put_alerts(
            client,
            victim_dag,
            alert_on_failure=False,
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/victim",
            sla_seconds=60,
        ).status_code == 200
        victim = _insert_run(victim_dag, victim_version, started_ago=180)
        # Pin the sweep clock before inserting the just-under-threshold run so
        # its start time is always relative to a clock at least as new as the
        # sweep; a slow insert can then never cross the 60s boundary.
        sweep_now = utcnow()
        almost = _insert_run(victim_dag, victim_version, started_ago=59)
        assert victim > max(fillers)
        assert sweep_sla_alerts(now=sweep_now) == [victim]
        assert len(capture.requests) == 1
        assert capture.requests[0]["path"].endswith("/victim")
        payload = json.loads(capture.requests[0]["body"])
        assert payload["event"] == "run_sla_exceeded"
        assert payload["run_id"] == victim
        assert payload["sla_seconds"] == 60
        assert [row["resource_id"] for row in _audits(client, "sla_alert_sent")] == [
            str(victim)
        ]
        assert _audits(client, "sla_alert_failed") == []
        assert all(_run_row(filler).sla_alerted_at is None for filler in fillers)
        assert _run_row(almost).sla_alerted_at is None

        # Repeated polls keep the fillers and the just-under-threshold run silent.
        assert sweep_sla_alerts(now=sweep_now) == []
        assert len(capture.requests) == 1
    finally:
        capture.close()


def test_sla_sweep_dispatch_limit_skips_unbreached_and_progresses(
    client, allow_loopback, monkeypatch
):
    capture = CaptureServer()
    try:
        monkeypatch.setenv("PUBLIC_BASE_URL", "")
        get_settings.cache_clear()
        http = _http_connection(
            client, "SLA Batch Hook", capture.base_url, with_auth=True
        )

        waiting_dag = _task(client, "SLA Batch Waiting")
        _publish(client, waiting_dag, _wait_definition())
        waiting_version = _version_id(client, waiting_dag)
        assert _put_alerts(
            client,
            waiting_dag,
            alert_on_failure=False,
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/waiting",
            sla_seconds=604800,
        ).status_code == 200
        fillers = [
            _insert_run(waiting_dag, waiting_version, started_ago=7200)
            for _ in range(60)
        ]

        breached_dag = _task(client, "SLA Batch Breached")
        _publish(client, breached_dag, _simple_definition())
        breached_version = _version_id(client, breached_dag)
        assert _put_alerts(
            client,
            breached_dag,
            alert_on_failure=False,
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/breached",
            sla_seconds=60,
        ).status_code == 200
        breached = [
            _insert_run(
                breached_dag, breached_version, started_ago=200 - offset * 5
            )
            for offset in range(12)
        ]

        # One poll dispatches at most SLA_SWEEP_DISPATCH_LIMIT breached runs,
        # oldest first, and never spends the budget on unbreached fillers.
        assert sweep_sla_alerts() == breached[:10]
        assert sweep_sla_alerts() == breached[10:]
        assert sweep_sla_alerts() == []
        delivered = [json.loads(request["body"])["run_id"] for request in capture.requests]
        # Claim order is deterministic; concurrent delivery may arrive in any order.
        assert sorted(delivered) == sorted(breached)
        assert len(delivered) == len(breached)
        assert all(request["path"].endswith("/breached") for request in capture.requests)
        assert all(_run_row(filler).sla_alerted_at is None for filler in fillers)
        sent_ids = {row["resource_id"] for row in _audits(client, "sla_alert_sent")}
        assert sent_ids == {str(run_id) for run_id in breached}
        assert _audits(client, "sla_alert_failed") == []
    finally:
        capture.close()


def test_sla_delivery_failure_writes_failed_audit_and_keeps_worker_alive(
    client, allow_loopback, monkeypatch
):
    sink = SmtpSink(reject=True)
    capture = CaptureServer(status=500)
    try:
        monkeypatch.setenv("PUBLIC_BASE_URL", "")
        get_settings.cache_clear()
        smtp, http, dag_id = _sla_setup(client, "SLA Broken Channels", sink.port, capture.base_url)
        version_id = _version_id(client, dag_id)
        assert _put_alerts(
            client,
            dag_id,
            alert_on_failure=False,
            email_enabled=True,
            email_to=["ops@example.com"],
            smtp_connection_id=smtp["id"],
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/hook",
            sla_seconds=60,
        ).status_code == 200

        run_id = _insert_run(dag_id, version_id, started_ago=120)
        assert sweep_sla_alerts() == [run_id]

        row = _run_row(run_id)
        assert row.status is RunStatus.RUNNING
        assert row.finished_at is None
        assert row.sla_alerted_at is not None
        failed_rows = [
            item
            for item in _audits(client, "sla_alert_failed")
            if item["resource_id"] == str(run_id)
        ]
        assert len(failed_rows) == 1
        detail = failed_rows[0]["detail"]
        assert failed_rows[0]["actor"] == "worker"
        assert detail["status"] == "failed"
        assert set(detail["failed_channels"]) == {"email", "webhook"}
        assert detail["results"]["email"]["ok"] is False
        assert "refused" in detail["results"]["email"]["error"]
        assert detail["results"]["webhook"] == {
            "ok": False,
            "error": "unexpected status 500",
        }
        assert detail["error_summary"]
        assert detail["sla_seconds"] == 60
        assert detail["active_nodes"] == []
        assert SMTP_PASSWORD not in json.dumps(failed_rows)
        assert HTTP_PASSWORD not in json.dumps(failed_rows)
        assert _audits(client, "sla_alert_sent") == []

        assert len(capture.requests) == 1

        # Later sweeps never duplicate the failed alert.
        assert sweep_sla_alerts() == []
        assert len(capture.requests) == 1
        repeated_failed = [
            item
            for item in _audits(client, "sla_alert_failed")
            if item["resource_id"] == str(run_id)
        ]
        assert len(repeated_failed) == 1
        assert _run_row(run_id).status is RunStatus.RUNNING

        # One healthy channel plus one failing channel still records a failure.
        sink.reject = False
        capture.status = 500
        sink.deliveries.clear()
        capture.requests.clear()
        partial_run = _insert_run(dag_id, version_id, started_ago=120)
        assert sweep_sla_alerts() == [partial_run]
        assert len(sink.deliveries) == 1
        assert len(capture.requests) == 1
        partial_failed = [
            item
            for item in _audits(client, "sla_alert_failed")
            if item["resource_id"] == str(partial_run)
        ]
        assert len(partial_failed) == 1
        partial_detail = partial_failed[0]["detail"]
        assert partial_detail["failed_channels"] == ["webhook"]
        assert partial_detail["results"]["email"] == {"ok": True, "error": None}
        assert partial_detail["results"]["webhook"] == {
            "ok": False,
            "error": "unexpected status 500",
        }
        assert partial_detail["error_summary"] == "unexpected status 500"
        assert _run_row(partial_run).status is RunStatus.RUNNING
        assert _run_row(partial_run).sla_alerted_at is not None
    finally:
        sink.close()
        capture.close()


def test_sla_delivery_timeout_is_bounded_and_audited(client, monkeypatch):
    import app.services.failure_alerts as alert_service

    smtp = _smtp_connection(client, "Slow SLA SMTP", 2525)
    dag_id = _task(client, "Slow SLA Task")
    _publish(client, dag_id, _simple_definition())
    version_id = _version_id(client, dag_id)
    assert _put_alerts(
        client,
        dag_id,
        alert_on_failure=False,
        email_enabled=True,
        email_to=["ops@example.com"],
        smtp_connection_id=smtp["id"],
        sla_seconds=60,
    ).status_code == 200

    def slow_email(*_args, **_kwargs):
        time.sleep(0.8)
        return {"ok": True, "error": None}

    monkeypatch.setattr(alert_service, "send_alert_email", slow_email)
    monkeypatch.setattr(alert_service, "ALERT_TIMEOUT_SECONDS", 0.15)

    run_id = _insert_run(dag_id, version_id, started_ago=120)
    started = time.monotonic()
    assert sweep_sla_alerts() == [run_id]
    elapsed = time.monotonic() - started
    assert elapsed < 0.6

    failed_rows = [
        item
        for item in _audits(client, "sla_alert_failed")
        if item["resource_id"] == str(run_id)
    ]
    assert len(failed_rows) == 1
    detail = failed_rows[0]["detail"]
    assert detail["results"]["email"]["ok"] is False
    assert detail["results"]["email"]["error"] == "alert delivery timed out"
    assert detail["error_summary"] == "alert delivery timed out"
    assert _run_row(run_id).status is RunStatus.RUNNING
    assert _run_row(run_id).sla_alerted_at is not None


def test_sla_sweep_dispatches_ten_timing_out_alerts_concurrently_within_budget(
    client, monkeypatch
):
    import app.services.sla_alerts as sla_service

    smtp = _smtp_connection(client, "Bounded Sweep SMTP", 2525)
    dag_id = _task(client, "Bounded Sweep Task")
    _publish(client, dag_id, _simple_definition())
    version_id = _version_id(client, dag_id)
    assert _put_alerts(
        client,
        dag_id,
        alert_on_failure=False,
        email_enabled=True,
        email_to=["ops@example.com"],
        smtp_connection_id=smtp["id"],
        sla_seconds=60,
    ).status_code == 200

    runs = [
        _insert_run(dag_id, version_id, started_ago=200 - offset * 5)
        for offset in range(10)
    ]
    lock = threading.Lock()
    in_flight = 0
    max_in_flight = 0

    def delivery_that_times_out(**_kwargs):
        nonlocal in_flight, max_in_flight
        with lock:
            in_flight += 1
            max_in_flight = max(max_in_flight, in_flight)
        time.sleep(10.0)
        with lock:
            in_flight -= 1
        return {
            "email": {"ok": False, "error": "alert delivery timed out", "enabled": True},
            "webhook": {
                "ok": False,
                "error": "webhook alerts are not enabled",
                "enabled": False,
            },
        }

    monkeypatch.setattr(sla_service, "run_alert_channels", delivery_that_times_out)
    started = time.monotonic()
    dispatched = sweep_sla_alerts()
    elapsed = time.monotonic() - started

    assert dispatched == runs
    assert elapsed < 15.0, f"sweep stalled for {elapsed:.1f}s"
    assert max_in_flight == len(runs), "alerts were not dispatched concurrently"
    failed = _audits(client, "sla_alert_failed")
    assert {row["resource_id"] for row in failed} == {str(run_id) for run_id in runs}
    assert len(failed) == len(runs)
    for run_id in runs:
        row = _run_row(run_id)
        assert row.status is RunStatus.RUNNING
        assert row.sla_alerted_at is not None
    assert _audits(client, "sla_alert_sent") == []


def test_sla_alert_at_most_once_across_concurrent_workers(
    client, allow_loopback, monkeypatch
):
    sink = SmtpSink()
    capture = CaptureServer()
    try:
        smtp, http, dag_id = _sla_setup(client, "SLA Concurrent", sink.port, capture.base_url)
        version_id = _version_id(client, dag_id)
        assert _put_alerts(
            client,
            dag_id,
            alert_on_failure=False,
            email_enabled=True,
            email_to=["ops@example.com"],
            smtp_connection_id=smtp["id"],
            webhook_enabled=True,
            http_connection_id=http["id"],
            webhook_path="/hook",
            sla_seconds=60,
        ).status_code == 200
        run_id = _insert_run(dag_id, version_id, started_ago=120)

        workers = 4
        barrier = threading.Barrier(workers)

        def sweep() -> list[int]:
            barrier.wait(timeout=5)
            return sweep_sla_alerts()

        with ThreadPoolExecutor(max_workers=workers) as pool:
            results = list(pool.map(lambda _index: sweep(), range(workers)))

        flattened = [run for batch in results for run in batch]
        assert flattened == [run_id]
        assert len(sink.deliveries) == 1
        assert len(capture.requests) == 1
        sent = [
            row
            for row in _audits(client, "sla_alert_sent")
            if row["resource_id"] == str(run_id)
        ]
        assert len(sent) == 1
        assert _audits(client, "sla_alert_failed") == []

        # Repeated later polls stay silent on every replica.
        for _ in range(3):
            assert sweep_sla_alerts() == []
        assert len(sink.deliveries) == 1
        assert len(capture.requests) == 1
        assert _run_row(run_id).status is RunStatus.RUNNING
    finally:
        sink.close()
        capture.close()


def test_sla_alert_wrapper_never_raises_into_worker(client, monkeypatch):
    import app.services.sla_alerts as sla_service

    def explode(*_args, **_kwargs):
        raise RuntimeError("boom")

    monkeypatch.setattr(sla_service, "_sweep_sla_alerts", explode)
    assert sweep_sla_alerts() == []

    # Even a broken sweep hook cannot break the worker poll loop.
    import app.worker as worker_module

    monkeypatch.setattr(worker_module, "sweep_sla_alerts", explode)
    assert poll_once() is None


def test_export_import_clone_preserves_sla_seconds(client):
    smtp = _smtp_connection(client, "SLA Portable SMTP", 2525)
    http = _http_connection(
        client, "SLA Portable Hook", "https://hooks.example/base"
    )
    source_id = _task(client, "SLA Portable Source")
    _publish(client, source_id, _simple_definition())
    saved = _put_alerts(
        client,
        source_id,
        alert_on_failure=True,
        email_enabled=True,
        email_to=["ops@example.com"],
        smtp_connection_id=smtp["id"],
        webhook_enabled=True,
        http_connection_id=http["id"],
        webhook_path="/alerts/sla",
        sla_seconds=600,
    )
    assert saved.status_code == 200, saved.text

    exported_response = client.get(f"/dags/{source_id}/export")
    assert exported_response.status_code == 200, exported_response.text
    exported = exported_response.json()
    assert exported["failure_alerts"]["sla_seconds"] == 600
    assert set(exported["failure_alerts"]) == {
        "alert_on_failure",
        "email_enabled",
        "email_to",
        "email_cc",
        "email_bcc",
        "webhook_enabled",
        "webhook_path",
        "sla_seconds",
        "smtp_connection",
        "http_connection",
    }

    cloned = client.post(
        f"/dags/{source_id}/clone",
        json={"name": "SLA Portable Clone", "folder_id": None, "source": "active"},
    )
    assert cloned.status_code == 201, cloned.text
    clone_body = cloned.json()
    assert clone_body["failure_alerts"]["sla_seconds"] == 600
    clone_id = int(clone_body["id"])
    clone_alerts = client.get(f"/dags/{clone_id}/failure-alerts").json()
    assert clone_alerts["sla_seconds"] == 600
    assert clone_alerts["alert_on_failure"] is True
    assert clone_alerts["smtp_connection_id"] == smtp["id"]

    # Recreate the connections under new ids and import the export.
    assert client.delete(f"/dags/{source_id}").status_code == 204
    assert client.delete(f"/dags/{clone_id}").status_code == 204
    assert client.delete(f"/smtp-connections/{smtp['id']}").status_code == 204
    assert client.delete(f"/http-connections/{http['id']}").status_code == 204
    new_smtp = _smtp_connection(client, "SLA Portable SMTP", 2526)
    new_http = _http_connection(
        client, "SLA Portable Hook", "https://hooks.example/new-base"
    )
    assert new_smtp["id"] != smtp["id"] and new_http["id"] != http["id"]

    preview = client.post(
        "/dags/import",
        json={"document": exported, "name": "SLA Imported", "dry_run": True},
    )
    assert preview.status_code == 200, preview.text
    assert preview.json()["failure_alerts"]["sla_seconds"] == 600
    assert preview.json()["failure_alerts"]["smtp_connection_id"] == new_smtp["id"]

    committed = client.post(
        "/dags/import",
        json={"document": exported, "name": "SLA Imported", "dry_run": False},
    )
    assert committed.status_code == 201, committed.text
    assert committed.json()["failure_alerts"]["sla_seconds"] == 600
    imported_id = int(committed.json()["id"])
    imported_alerts = client.get(f"/dags/{imported_id}/failure-alerts").json()
    assert imported_alerts["sla_seconds"] == 600
    assert imported_alerts["alert_on_failure"] is True
    assert imported_alerts["smtp_connection_id"] == new_smtp["id"]
    assert imported_alerts["http_connection_id"] == new_http["id"]
    imported_audit = [
        row
        for row in _audits(client, "task_imported")
        if row["resource_id"] == str(imported_id)
    ]
    assert len(imported_audit) == 1
    assert imported_audit[0]["detail"]["failure_alerts"]["sla_seconds"] == 600

    # Older exports without sla_seconds import with SLA disabled.
    legacy_document = json.loads(json.dumps(exported))
    legacy_document["failure_alerts"].pop("sla_seconds")
    legacy = client.post(
        "/dags/import",
        json={"document": legacy_document, "name": "SLA Legacy Import", "dry_run": False},
    )
    assert legacy.status_code == 201, legacy.text
    legacy_alerts = client.get(
        f"/dags/{int(legacy.json()['id'])}/failure-alerts"
    ).json()
    assert legacy_alerts["sla_seconds"] is None
    assert legacy_alerts["alert_on_failure"] is True

    # Out-of-range or non-integer SLA values in JSON are rejected cleanly.
    for bad in (59, 604801, "600", True):
        bad_document = json.loads(json.dumps(exported))
        bad_document["failure_alerts"]["sla_seconds"] = bad
        rejected = client.post(
            "/dags/import",
            json={"document": bad_document, "name": f"SLA Bad {bad}", "dry_run": True},
        )
        assert rejected.status_code == 422, (bad, rejected.status_code, rejected.text)
        assert "failure_alerts.sla_seconds" in rejected.json()["detail"]

    # A hand-edited export that sets an SLA with zero enabled channels is refused.
    no_channel_document = json.loads(json.dumps(exported))
    no_channel_document["failure_alerts"]["email_enabled"] = False
    no_channel_document["failure_alerts"]["webhook_enabled"] = False
    no_channel = client.post(
        "/dags/import",
        json={"document": no_channel_document, "name": "SLA No Channel", "dry_run": True},
    )
    assert no_channel.status_code == 422, no_channel.text
    assert "sla_seconds requires email or webhook" in no_channel.json()["detail"]

    # When no alert channel can be bound, the SLA is cleared with the channel.
    missing_smtp_document = json.loads(json.dumps(exported))
    missing_smtp_document["failure_alerts"]["webhook_enabled"] = False
    missing_smtp_document["failure_alerts"]["http_connection"] = None
    missing_smtp_document["failure_alerts"]["smtp_connection"] = {
        "kind": "smtp_connection",
        "name": "Missing SLA SMTP",
    }
    orphan_preview = client.post(
        "/dags/import",
        json={"document": missing_smtp_document, "name": "SLA Orphan", "dry_run": True},
    )
    assert orphan_preview.status_code == 200, orphan_preview.text
    orphan_body = orphan_preview.json()
    assert orphan_body["failure_alerts"]["sla_seconds"] is None
    assert orphan_body["failure_alerts"]["email_enabled"] is False
    assert orphan_body["failure_alerts"]["webhook_enabled"] is False
    assert orphan_body["warnings"]["missing_connections"]

    # Cloning without access to the bound channel also drops the SLA.
    orphan_committed = client.post(
        "/dags/import",
        json={"document": missing_smtp_document, "name": "SLA Orphan", "dry_run": False},
    )
    assert orphan_committed.status_code == 201, orphan_committed.text
    orphan_id = int(orphan_committed.json()["id"])
    orphan_clone = client.post(
        f"/dags/{orphan_id}/clone",
        json={"name": "SLA Orphan Clone", "folder_id": None, "source": "draft"},
    )
    assert orphan_clone.status_code == 201, orphan_clone.text
    orphan_clone_alerts = client.get(
        f"/dags/{int(orphan_clone.json()['id'])}/failure-alerts"
    ).json()
    assert orphan_clone_alerts["sla_seconds"] is None
    assert orphan_clone_alerts["email_enabled"] is False
    assert orphan_clone_alerts["webhook_enabled"] is False


def test_sla_sweep_not_starved_by_older_unbreached_active_runs(
    client, allow_loopback, monkeypatch
):
    sink = SmtpSink()
    capture = CaptureServer()
    try:
        monkeypatch.setenv("PUBLIC_BASE_URL", "")
        get_settings.cache_clear()
        smtp = _smtp_connection(client, "Starvation SMTP", sink.port)
        http = _http_connection(client, "Starvation Hook", capture.base_url)
        long_id = _task(client, "Long SLA Task")
        _publish(client, long_id, _simple_definition())
        long_version = _version_id(client, long_id)
        short_id = _task(client, "Short SLA Task")
        _publish(client, short_id, _simple_definition())
        short_version = _version_id(client, short_id)
        for dag_id, sla in ((long_id, 604800), (short_id, 60)):
            saved = _put_alerts(
                client,
                dag_id,
                alert_on_failure=False,
                email_enabled=True,
                email_to=["ops@example.com"],
                smtp_connection_id=smtp["id"],
                webhook_enabled=True,
                http_connection_id=http["id"],
                webhook_path="/hook",
                sla_seconds=sla,
            )
            assert saved.status_code == 200, saved.text

        # 55 older active formal runs with a 7-day threshold have not breached;
        # they must not crowd out the newer run whose 60s threshold elapsed.
        for hours in range(55, 0, -1):
            _insert_run(long_id, long_version, started_ago=hours * 3600)
        breached = _insert_run(short_id, short_version, started_ago=120)

        assert sweep_sla_alerts() == [breached]
        assert len(sink.deliveries) == 1
        assert len(capture.requests) == 1
        payload = json.loads(capture.requests[0]["body"])
        assert payload["run_id"] == breached
        assert payload["task_id"] == short_id
        sent = _audits(client, "sla_alert_sent")
        assert [row["resource_id"] for row in sent] == [str(breached)]
        assert _audits(client, "sla_alert_failed") == []
        assert _run_row(breached).status is RunStatus.RUNNING
        assert _run_row(breached).sla_alerted_at is not None

        # The older unbreached runs stay unclaimed and alert nothing.
        with get_session_factory()() as session:
            older = session.scalars(select(Run).where(Run.dag_id == long_id)).all()
            assert len(older) == 55
            assert all(row.sla_alerted_at is None for row in older)

        assert sweep_sla_alerts() == []
        assert len(sink.deliveries) == 1
        assert len(capture.requests) == 1
    finally:
        sink.close()
        capture.close()


def test_sla_candidates_sql_pushdown_on_sqlite(tmp_path):
    """The breach predicate filters in SQLite's dialect too (no starvation)."""
    engine = create_engine(f"sqlite:///{tmp_path / 'sla-candidates.sqlite3'}")
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "CREATE TABLE dags ("
                    "id INTEGER PRIMARY KEY, "
                    "name VARCHAR(255) NOT NULL, "
                    "sla_seconds INTEGER)"
                )
            )
            connection.execute(
                text(
                    "CREATE TABLE runs ("
                    "id INTEGER PRIMARY KEY, "
                    "dag_id INTEGER NOT NULL, "
                    "dag_version_id INTEGER NOT NULL, "
                    "status VARCHAR(32) NOT NULL, "
                    "debug BOOLEAN NOT NULL DEFAULT 0, "
                    "dry_run BOOLEAN NOT NULL DEFAULT 0, "
                    "started_at DATETIME, "
                    "sla_alerted_at DATETIME)"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO dags (id, name, sla_seconds) VALUES "
                    "(1, 'long-sla', 604800), (2, 'short-sla', 60)"
                )
            )
        now = utcnow()
        with Session(engine) as session:
            for hours in range(55, 0, -1):
                session.execute(
                    text(
                        "INSERT INTO runs (dag_id, dag_version_id, status, started_at) "
                        "VALUES (1, 1, 'running', :started)"
                    ),
                    {
                        "started": (now - timedelta(hours=hours)).strftime(
                            "%Y-%m-%d %H:%M:%S.%f"
                        )
                    },
                )
            breached = session.execute(
                text(
                    "INSERT INTO runs (dag_id, dag_version_id, status, started_at) "
                    "VALUES (2, 1, 'running', :started) RETURNING id"
                ),
                {
                    "started": (now - timedelta(seconds=120)).strftime(
                        "%Y-%m-%d %H:%M:%S.%f"
                    )
                },
            ).scalar_one()
            # A queued, a debug, and an already-claimed run stay filtered out.
            session.execute(
                text(
                    "INSERT INTO runs (dag_id, dag_version_id, status, started_at) "
                    "VALUES (2, 1, 'queued', :started)"
                ),
                {"started": (now - timedelta(seconds=600)).strftime("%Y-%m-%d %H:%M:%S.%f")},
            )
            session.execute(
                text(
                    "INSERT INTO runs (dag_id, dag_version_id, status, debug, started_at) "
                    "VALUES (2, 1, 'running', 1, :started)"
                ),
                {"started": (now - timedelta(seconds=600)).strftime("%Y-%m-%d %H:%M:%S.%f")},
            )
            session.execute(
                text(
                    "INSERT INTO runs (dag_id, dag_version_id, status, started_at, sla_alerted_at) "
                    "VALUES (2, 1, 'running', :started, :claimed)"
                ),
                {
                    "started": (now - timedelta(seconds=600)).strftime("%Y-%m-%d %H:%M:%S.%f"),
                    "claimed": now.strftime("%Y-%m-%d %H:%M:%S.%f"),
                },
            )
            session.commit()
            assert _candidates(session, now) == [int(breached)]
    finally:
        engine.dispose()


def test_format_sla_duration_labels():
    assert format_sla_duration(60) == "1 minute"
    assert format_sla_duration(300) == "5 minutes"
    assert format_sla_duration(3600) == "1 hour"
    assert format_sla_duration(5400) == "90 minutes"
    assert format_sla_duration(86400) == "1 day"
    assert format_sla_duration(604800) == "7 days"
    assert format_sla_duration(90) == "90 seconds"
    assert format_sla_duration(0) == "0 seconds"
    assert format_sla_duration(1) == "1 second"
