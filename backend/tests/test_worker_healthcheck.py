"""The worker healthcheck reads this host's heartbeat, never a sibling's."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from app import worker_healthcheck
from app.database import get_session_factory
from app.models.worker_heartbeat import WorkerHeartbeat
from app.services.heartbeat import (
    current_hostname,
    current_worker_id,
    record_worker_heartbeat,
)

SIBLING = "sibling-replica:4321"


def _age(worker_id: str, seconds: float = 300) -> None:
    with get_session_factory()() as session:
        row = session.get(WorkerHeartbeat, worker_id)
        assert row is not None
        row.last_seen_at = datetime.now(timezone.utc) - timedelta(seconds=seconds)
        session.commit()


def test_healthcheck_passes_for_a_fresh_local_row(client):
    record_worker_heartbeat(current_worker_id())
    assert worker_healthcheck.main() == 0


def test_healthcheck_matches_a_legacy_plain_hostname_row(client):
    record_worker_heartbeat(current_hostname())
    assert worker_healthcheck.main() == 0


def test_healthcheck_uses_the_newest_row_for_this_host(client):
    record_worker_heartbeat(current_hostname())
    _age(current_hostname())
    record_worker_heartbeat(current_worker_id())
    assert worker_healthcheck.main() == 0


def test_healthcheck_fails_when_this_host_has_no_row(client):
    # A fresh sibling replica used to satisfy max(last_seen_at) globally.
    record_worker_heartbeat(SIBLING)
    assert worker_healthcheck.main() == 1


def test_healthcheck_fails_when_only_a_sibling_is_fresh(client):
    record_worker_heartbeat(current_worker_id())
    record_worker_heartbeat(SIBLING)
    _age(current_worker_id())
    assert worker_healthcheck.main() == 1


def test_healthcheck_reports_a_missing_local_row(client, capsys):
    record_worker_heartbeat(SIBLING)
    assert worker_healthcheck.main() == 1
    message = capsys.readouterr().out
    assert "no worker heartbeat" in message
    assert current_hostname() in message


def test_healthcheck_reports_an_empty_table(client, capsys):
    assert worker_healthcheck.main() == 1
    assert "worker_heartbeats is empty" in capsys.readouterr().out


def test_healthcheck_honours_the_hostname_override(client, monkeypatch):
    monkeypatch.setenv("WORKER_HOSTNAME", "worker-0")
    record_worker_heartbeat("worker-0:123")
    assert worker_healthcheck.main() == 0
