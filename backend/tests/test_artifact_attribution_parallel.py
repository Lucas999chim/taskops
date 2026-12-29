"""Parallel-node artifact attribution regression tests.

The trace makes each node claim only files its own process tree wrote, even
when another node is still running in the shared run directory.
"""

from __future__ import annotations

import time

import pytest

from app.config import get_settings
from app.services.run_files import run_directory
from app.worker import poll_once


@pytest.fixture()
def node_env(monkeypatch):
    values = {
        "NODE_LEVEL_CONCURRENCY": "1",
        "NODE_CANCEL_POLL_MS": "50",
        "CANCEL_KILL_GRACE_SECONDS": "0",
        "TIMEOUT_KILL_GRACE_SECONDS": "1",
        "NODE_LEASE_TTL_SECONDS": "60",
        "NODE_MAX_PARALLEL_PER_RUN": "4",
        "WORKER_NODE_SLOTS": "4",
        "NODE_MAX_PARALLEL_GLOBAL": "16",
    }
    for key, value in values.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def _publish(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 2})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _node(node_id: str, display_name: str, operator: str, config: dict) -> dict:
    return {
        "id": node_id,
        "display_name": display_name,
        "operator": operator,
        "config": config,
    }


def _trigger_and_drain(client, dag_id: int, timeout: float = 60.0) -> dict:
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = int(triggered.json()["id"])
    deadline = time.monotonic() + timeout
    body: dict = {}
    while time.monotonic() < deadline:
        body = client.get(f"/runs/{run_id}").json()
        if body["status"] in {"success", "failed", "cancelled"}:
            return body
        if not poll_once():
            time.sleep(0.05)
    raise AssertionError(f"run {run_id} did not finish: {body}")


def test_parallel_nodes_keep_their_own_artifacts(client, node_env):
    writer_b = "\n".join(
        [
            "import os, time",
            "from pathlib import Path",
            "root = Path(os.environ['TASKOPS_RUN_DIR'])",
            "(root / 'b.csv').write_text('b\\n', encoding='utf-8')",
            "print('B wrote b.csv', flush=True)",
            "time.sleep(2.0)",
        ]
    )
    writer_a = "\n".join(
        [
            "import os, time",
            "from pathlib import Path",
            "time.sleep(0.5)",
            "root = Path(os.environ['TASKOPS_RUN_DIR'])",
            "(root / 'a.csv').write_text('a\\n', encoding='utf-8')",
            "print('A wrote a.csv', flush=True)",
        ]
    )
    definition = {
        "nodes": [
            _node("writer_b", "Writer B", "python", {"code": writer_b}),
            _node("writer_a", "Writer A", "python", {"code": writer_a}),
            _node(
                "writer_sh",
                "Writer Shell",
                "bash",
                {
                    "command": (
                        "sleep 0.2; printf 's\\n' > \"$TASKOPS_RUN_DIR/s.csv\"; "
                        "printf 'sh\\n' > \"$TASKOPS_RUN_DIR/nested.tmp.csv\"; "
                        "mv \"$TASKOPS_RUN_DIR/nested.tmp.csv\" \"$TASKOPS_RUN_DIR/sh.csv\""
                    )
                },
            ),
        ],
        "edges": [],
    }
    dag_id = _publish(client, "artifact-parallel-attribution", definition)
    finished = _trigger_and_drain(client, dag_id)
    assert finished["status"] == "success", finished
    run_id = int(finished["id"])
    root = run_directory(dag_id, run_id)
    assert (root / "a.csv").read_text(encoding="utf-8") == "a\n"
    assert (root / "b.csv").read_text(encoding="utf-8") == "b\n"
    assert (root / "sh.csv").read_text(encoding="utf-8") == "sh\n"

    response = client.get(f"/runs/{run_id}/artifacts")
    assert response.status_code == 200, response.text
    rows = {row["path"]: row for row in response.json()["artifacts"]}
    assert sorted(rows) == ["a.csv", "b.csv", "s.csv", "sh.csv"]
    expected = {
        "a.csv": ("writer_a", "Writer A"),
        "b.csv": ("writer_b", "Writer B"),
        "s.csv": ("writer_sh", "Writer Shell"),
        "sh.csv": ("writer_sh", "Writer Shell"),
    }
    for path, (node_id, node_name) in expected.items():
        assert rows[path]["producer_node_id"] == node_id, rows[path]
        assert rows[path]["producer_node_name"] == node_name, rows[path]
    filtered = client.get(f"/runs/{run_id}/artifacts", params={"node_id": "writer_a"})
    assert filtered.status_code == 200, filtered.text
    assert [row["path"] for row in filtered.json()["artifacts"]] == ["a.csv"]
