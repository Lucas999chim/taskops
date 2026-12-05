"""Phase 3 node executor: activation, claim, control lane, timeout, cancel.

Every test runs against a real PostgreSQL 16 schema from the ``client``
fixture. Node mode is enabled only inside the ``node_mode`` fixture, so the
existing suite continues to exercise the sequential path with the flag off.
"""

from __future__ import annotations

import os
import subprocess
import threading
import time

import pytest
from sqlalchemy import select, update

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.run import Run, RunStatus
from app.services import node_executor
from app.services.lifecycle import as_status
from app.services.node_executor import (
    activate_queued_node_run,
    claim_next_ready_executable_node,
    recover_stale_nodes,
    terminate_process_group,
)
from app.services.timeouts import effective_timeout
from app.worker import poll_once


@pytest.fixture()
def node_mode(monkeypatch):
    monkeypatch.setenv("NODE_LEVEL_CONCURRENCY", "1")
    monkeypatch.setenv("NODE_CANCEL_POLL_MS", "50")
    monkeypatch.setenv("CANCEL_KILL_GRACE_SECONDS", "0")
    monkeypatch.setenv("TIMEOUT_KILL_GRACE_SECONDS", "1")
    monkeypatch.setenv("NODE_LEASE_TTL_SECONDS", "60")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def _version(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 5})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int) -> int:
    response = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _attempt(client, run_id: int, node_id: str) -> dict:
    …t body["status"] == "success", body
    assert elapsed >= 1.1


def test_opt_in_timeout_kills_the_group_and_fails_the_run(client, node_mode, tmp_path):
    marker = tmp_path / "timeout.pid"
    dag_id = _version(
        client,
        "phase3-timeout",
        {
            "nodes": [
                {
                    "id": "slow",
                    "display_name": "slow",
                    "operator": "bash",
                    "config": {
                        "command": f"echo $$ > {marker}; sleep 30",
                        "timeout_seconds": 1,
                    },
                },
            ],
            "edges": [],
        },
    )
    run_id = _trigger(client, dag_id)
    thread = _start(poll_once)
    assert _wait_until(lambda: marker.exists() and marker.read_text().strip().isdigit())
    pid = int(marker.read_text().strip())
    thread.join(timeout=20)
    assert not thread.is_alive()

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    attempt = _db_attempt(_attempt(client, run_id, "slow")["id"])
    assert as_status(attempt.status) is RunStatus.FAILED
    assert attempt.failure_cause == "timeout"
    assert _wait_until(lambda: _gone(pid), timeout=5)


def test_terminate_process_group_kills_descendants(tmp_path):
    pid_file = tmp_path / "child.pid"
    process = subprocess.Popen(
        ["bash", "-c", f"sleep 100 & echo $! > {pid_file}; wait"],
        start_new_session=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        assert _wait_until(lambda: pid_file.exists() and pid_file.read_text().strip().isdigit())
        child_pid = int(pid_file.read_text().strip())
        assert not _gone(child_pid)

        terminate_process_group(process.pid, 0.2, process=process)

        assert process.poll() is not None
        assert _wait_until(lambda: _gone(child_pid), timeout=5)
        with pytest.raises(ProcessLookupError):
            os.killpg(process.pi…