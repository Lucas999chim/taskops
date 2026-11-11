"""Per-process limits on bash, python, and the local ssh client."""

from __future__ import annotations

import time

from app.config import get_settings
from app.worker import poll_once


def _run_one(client, name: str, node: dict) -> tuple[dict, str]:
    created = client.post("/dags", json={"name": name})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": {"nodes": [node], "edges": []}},
    )
    assert version.status_code == 201, version.text
    triggered = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    attempt = next(row for row in body["attempts"] if row["node_id"] == node["id"])
    log = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log").json()["content"]
    return attempt, log


def _limit(monkeypatch, name: str, value: str) -> None:
    monkeypatch.setenv(name, value)
    get_settings.cache_clear()


def test_a_node_timeout_above_the_clamp_runs_with_the_clamp(client, monkeypatch):
    _limit(monkeypatch, "OPERATOR_TIMEOUT_MAX_SECONDS", "1.5")
    began = time.monotonic()
    attempt, log = _run_one(
        client,
        "clamped",
        {
            "id": "slow",
            "display_name": "slow",
            "operator": "bash",
            "config": {"command": "sleep 30", "timeout_seconds": 600},
        },
    )
    assert attempt["status"] == "failed"
    assert "bash failed: timeout; process group killed" in log
    assert time.monotonic() - began < 15
