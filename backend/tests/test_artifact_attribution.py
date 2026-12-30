from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path

import pytest

from app.config import get_settings
from app.database import get_session_factory
from app.models.run import Run, RunStatus
from app.services.run_files import (
    ARTIFACT_POLICY_FILENAME,
    StagedRunDirectory,
    record_changed_run_artifacts,
    record_run_artifact_producer,
    run_artifact_producers,
    run_directory,
    set_run_artifact_downloadable,
    snapshot_run_artifacts,
)
from app.worker import poll_once
from tests.rbac_helpers import create_local_user, grant_task_acl, login

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


def _publish(client, name: str, definition: dict) -> tuple[int, int]:
    created = client.post("/dags", json={"name": name, "concurrency": 2})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id, int(version.json()["id"])


def _node(node_id: str, display_name: str, operator: str, config: dict) -> dict:
    return {
        "id": node_id,
        "display_name": display_name,
        "operator": operator,
        "config": config,
    }


def _drain(client, run_id: int, timeout: float = 60.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        body = client.get(f"/runs/{run_id}").json()
        if body["status"] in {"success", "failed", "cancelled"}:
            return body
        worked = poll_once()
        if not worked:
            time.sleep(0.05)
    raise AssertionError(f"run {run_id} did not finish: {body}")


def _trigger_and_drain(client, dag_id: int, inputs: dict | None = None) -> dict:
    body: dict = {} if inputs is None else {"inputs": inputs}
    triggered = client.post(f"/dags/{dag_id}/trigger", json=body)
    assert triggered.status_code == 201, triggered.text
    return _drain(client, int(triggered.json()["id"]))


def _artifacts(client, run_id: int, **params: object) -> dict:
    response = client.get(f"/runs/{run_id}/artifacts", params=params)
    assert response.status_code == 200, response.text
    return response.json()


def test_multi_node_run_attributes_files_and_preserves_shared_handoff(client):
    produce = "\n".join(
        [
            "import os",
            "from pathlib import Path",
            "root = Path(os.environ['TASKOPS_RUN_DIR'])",
            "(root / 'data.csv').write_text('id,value\\n1,21\\n2,21\\n', encoding='utf-8')",
        ]
    )
    summarize = "\n".join(
        [
            "import json, os",
            "from pathlib import Path",
            "root = Path(os.environ['TASKOPS_RUN_DIR'])",
            "rows = (root / 'data.csv').read_text(encoding='utf-8').splitlines()[1:]",
            "total = sum(int(row.split(',')[1]) for row in rows)",
            "(root / 'summary.csv').write_text(f'rows,total\\n{len(rows)},{total}\\n', encoding='utf-8')",
            "(root / 'reports').mkdir(exist_ok=True)",
            "(root / 'reports' / 'summary.json').write_text(json.dumps({'total': total}), encoding='utf-8')",
        ]
    )
    definition = {
        "nodes": [
            _node("extract", "Extract Data", "python", {"code": produce}),
            _node("summarize", "Summarize Data", "python", {"code": summarize}),
        ],
        "edges": [{"source": "extract", "target": "summarize"}],
    }
    dag_id, _version_id = _publish(client, "artifact-attribution", definition)

    finished = _trigger_and_drain(client, dag_id)

    assert finished["status"] == "success", finished
    run_id = int(finished["id"])
    root = run_directory(dag_id, run_id)
    assert (root / "data.csv").read_text(encoding="utf-8") == "id,value\n1,21\n2,21\n"
    assert (root / "summary.csv").read_text(encoding="utf-8") == "rows,total\n2,42\n"
    assert json.loads((root / "reports" / "summary.json").read_text()) == {"total": 42}

    listed = _artifacts(client, run_id)
    rows = {row["path"]: row for row in listed["artifacts"]}
    assert sorted(rows) == ["data.csv", "reports/summary.json", "summary.csv"]
    assert rows["data.csv"]["producer_node_id"] == "extract"
    assert rows["data.csv"]["producer_node_name"] == "Extract Data"
    assert rows["summary.csv"]["producer_node_id"] == "summarize"
    assert rows["summary.csv"]["producer_node_name"] == "Summarize Data"
    assert rows["reports/summary.json"]["producer_node_id"] == "summarize"
    assert rows["reports/summary.json"]["producer_node_name"] == "Summarize Data"

    extract_only = _artifacts(client, run_id, node_id="extract")
    assert [row["path"] for row in extract_only["artifacts"]] == ["data.csv"]
    assert extract_only["truncated"] is False
    summarize_only = _artifacts(client, run_id, node_id="summarize")
    assert [row["path"] for row in summarize_only["artifacts"]] == [
        "reports/summary.json",
        "summary.csv",
    ]


def test_downstream_overwrite_moves_producer_to_latest_writer(client):
    draft = "\n".join(
        [
            "import os",
            "from pathlib import Path",
            "root = Path(os.environ['TASKOPS_RUN_DIR'])",
            "(root / 'shared.csv').write_text('version\\nv1\\n', encoding='utf-8')",
        ]
    )
    finalize = "\n".join(
        [
            "import os",
            "from pathlib import Path",
            "root = Path(os.environ['TASKOPS_RUN_DIR'])",
            "assert (root / 'shared.csv').read_text(encoding='utf-8') == 'version\\nv1\\n'",
            "(root / 'shared.csv').write_text('version\\nv2-final\\n', encoding='utf-8')",
            "(root / 'final.txt').write_text('done', encoding='utf-8')",
        ]
    )
    definition = {
        "nodes": [
            _node("draft", "Draft File", "python", {"code": draft}),
            _node("finalize", "Finalize File", "python", {"code": finalize}),
        ],
        "edges": [{"source": "draft", "target": "finalize"}],
    }
    dag_id, _version_id = _publish(client, "artifact-overwrite", definition)

    finished = _trigger_and_drain(client, dag_id)

    assert finished["status"] == "success", finished
    run_id = int(finished["id"])
    assert (
        run_directory(dag_id, run_id) / "shared.csv"
    ).read_text(encoding="utf-8") == "version\nv2-final\n"
    rows = {row["path"]: row for row in _artifacts(client, run_id)["artifacts"]}
    assert rows["shared.csv"]["producer_node_id"] == "finalize"
    assert rows["shared.csv"]["producer_node_name"] == "Finalize File"
    assert rows["final.txt"]["producer_node_id"] == "finalize"
    assert _artifacts(client, run_id, node_id="draft")["artifacts"] == []
    assert [row["path"] for row in _artifacts(client, run_id, node_id="finalize")["artifacts"]] == [
        "final.txt",
        "shared.csv",
    ]
    assert _artifacts(client, run_id, node_id="missing-node")["artifacts"] == []


def test_legacy_artifacts_without_producer_are_listed_with_null_and_downloadable(client):
    definition = {
        "nodes": [_node("work", "Work", "bash", {"command": "true"})],
        "edges": [],
    }
    dag_id, version_id = _publish(client, "artifact-legacy", definition)
    with get_session_factory()() as session:
        run = Run(
            dag_id=dag_id,
            dag_version_id=version_id,
            status=RunStatus.SUCCESS,
            triggered_by="local-admin",
            inputs={},
        )
        session.add(run)
        session.commit()
        run_id = int(run.id)
    directory = run_directory(dag_id, run_id)
    (directory / "legacy.csv").write_text("id\n1\n", encoding="utf-8")
    # A pre-attribution manifest only carried hidden paths; no producers key.
    (directory / ARTIFACT_POLICY_FILENAME).write_text(
        json.dumps({"hidden": ["private.csv"]}), encoding="utf-8"
    )
    (directory / "private.csv").write_text("secret", encoding="utf-8")

    listed = _artifacts(client, run_id)
    assert [row["path"] for row in listed["artifacts"]] == ["legacy.csv"]
    legacy = listed["artifacts"][0]
    assert legacy["producer_node_id"] is None
    assert legacy["producer_node_name"] is None

    downloaded = client.get(f"/runs/{run_id}/artifacts/legacy.csv")
    assert downloaded.status_code == 200
    assert downloaded.content == b"id\n1\n"
    assert client.get(f"/runs/{run_id}/artifacts/private.csv").status_code == 404
    assert _artifacts(client, run_id, node_id="work")["artifacts"] == []

    # Unhiding a legacy manifest keeps producer attribution intact.
    record_run_artifact_producer(
        directory, "legacy.csv", node_id="work", node_name="Work"
    )
    set_run_artifact_downloadable(directory, "private.csv", True)
    rows = {row["path"]: row for row in _artifacts(client, run_id)["artifacts"]}
    assert sorted(rows) == ["legacy.csv", "private.csv"]
    assert rows["legacy.csv"]["producer_node_id"] == "work"
    assert rows["private.csv"]["producer_node_id"] is None
    assert client.get(f"/runs/{run_id}/artifacts/private.csv").status_code == 200


def test_artifact_producer_rbac_filter_and_allow_download_redline(client):
    code = "\n".join(
        [
            "import os",
            "from pathlib import Path",
            "root = Path(os.environ['TASKOPS_RUN_DIR'])",
            "(root / 'public.csv').write_text('ok\\n', encoding='utf-8')",
            "(root / 'private.csv').write_text('hidden\\n', encoding='utf-8')",
        ]
    )
    definition = {
        "nodes": [_node("emit", "Emit Files", "python", {"code": code})],
        "edges": [],
    }
    dag_id, _version_id = _publish(client, "artifact-rbac-producer", definition)
    finished = _trigger_and_drain(client, dag_id)
    assert finished["status"] == "success", finished
    run_id = int(finished["id"])
    directory = run_directory(dag_id, run_id)
    # Simulate allow_download=false after the synthetic write.
    set_run_artifact_downloadable(directory, "private.csv", False)

    admin_rows = {row["path"]: row for row in _artifacts(client, run_id)["artifacts"]}
    assert sorted(admin_rows) == ["public.csv"]
    assert admin_rows["public.csv"]["producer_node_id"] == "emit"
    assert admin_rows["public.csv"]["producer_node_name"] == "Emit Files"
    assert client.get(f"/runs/{run_id}/artifacts/private.csv").status_code == 404
    assert _artifacts(client, run_id, node_id="emit")["artifacts"][0]["path"] == "public.csv"

    # Viewer: task.view + task.download_artifacts, no log/XCom permissions.
    create_local_user(client, "artifact-viewer")
    grant_task_acl(client, dag_id, "artifact-viewer", "Viewer")
    viewer = login(client, "artifact-viewer")
    viewer_list = client.get(f"/runs/{run_id}/artifacts", headers=viewer)
    assert viewer_list.status_code == 200, viewer_list.text
    assert [row["path"] for row in viewer_list.json()["artifacts"]] == ["public.csv"]
    # Without task.view_dag a Viewer still lists and downloads artifacts but
    # their node attribution stays hidden.
    assert viewer_list.json()["artifacts"][0]["producer_node_id"] is None
    assert viewer_list.json()["artifacts"][0]["producer_node_name"] is None
    assert client.get(f"/runs/{run_id}/artifacts/public.csv", headers=viewer).status_code == 200
    assert client.get(f"/runs/{run_id}/artifacts/private.csv", headers=viewer).status_code == 404

    # Runner: task.view + task.download_artifacts + task.trigger, still no XCom/logs.
    create_local_user(client, "artifact-runner")
    grant_task_acl(client, dag_id, "artifact-runner", "Runner")
    runner = login(client, "artifact-runner")
    assert client.get(f"/runs/{run_id}/artifacts", headers=runner).status_code == 200
    assert client.get(f"/runs/{run_id}/xcom", headers=runner).status_code == 403

    # Custom role with task.view only cannot list or download artifacts.
    created_role = client.post(
        "/roles",
        json={"name": "Artifact View Only", "permissions": ["task.view"]},
    )
    assert created_role.status_code == 201, created_role.text
    role = created_role.json()
    create_local_user(client, "artifact-view-only")
    entries = client.get(f"/dags/{dag_id}/acls").json()["entries"]
    updated = client.put(
        f"/dags/{dag_id}/acls",
        json={
            "entries": [
                *[
                    {
                        "subject_type": entry["subject_type"],
                        "subject_id": entry["subject_id"],
                        "role_id": entry["role_id"],
                        "effect": entry["effect"],
                    }
                    for entry in entries
                ],
                {
                    "subject_type": "user",
                    "subject_id": "artifact-view-only",
                    "role_id": role["id"],
                    "effect": "allow",
                },
            ]
        },
    )
    assert updated.status_code == 200, updated.text
    view_only = login(client, "artifact-view-only")
    assert client.get(f"/runs/{run_id}", headers=view_only).status_code == 200
    assert client.get(f"/runs/{run_id}/artifacts", headers=view_only).status_code == 403
    denied = client.get(f"/runs/{run_id}/artifacts/public.csv", headers=view_only)
    assert denied.status_code == 403
    assert b"ok" not in denied.content
    assert client.put(f"/dags/{dag_id}/acls", json={"entries": []}).status_code == 200
    assert client.delete(f"/roles/{role['id']}").status_code in {200, 204}


def test_sql_export_records_producer_and_respects_allow_download(client, pg_target):
    created = client.post(
        "/data-sources",
        json={
            "name": "attribution-warehouse",
            "jdbc_url": pg_target.jdbc_url,
            "driver": "postgresql",
            "username": pg_target.username,
            "password": pg_target.password,
        },
    )
    assert created.status_code == 201, created.text
    pg_target.execute("CREATE TABLE orders(id INTEGER, total INTEGER)")
    pg_target.execute("INSERT INTO orders(id, total) VALUES (1, 10), (2, 32)")

    def export_node(allow_download: bool) -> dict:
        return _node(
            "export",
            "Export Orders",
            "sql_export",
            {
                "data_source": "attribution-warehouse",
                "format": "csv",
                "sql": "SELECT id, total FROM orders ORDER BY id",
                "filename": "orders.csv",
                "allow_download": allow_download,
            },
        )

    definition = {
        "nodes": [_node("only", "Only Export", "sql_export", export_node(True)["config"])],
        "edges": [],
    }
    dag_id, _version_id = _publish(client, "artifact-sql-export", definition)
    finished = _trigger_and_drain(client, dag_id)
    assert finished["status"] == "success", finished
    run_id = int(finished["id"])
    rows = _artifacts(client, run_id)["artifacts"]
    assert [row["path"] for row in rows] == ["orders.csv"]
    assert rows[0]["producer_node_id"] == "only"
    assert rows[0]["producer_node_name"] == "Only Export"

    hidden_def = {
        "nodes": [_node("only", "Only Export", "sql_export", export_node(False)["config"])],
        "edges": [],
    }
    hidden_dag_id, _hidden_version = _publish(client, "artifact-sql-export-hidden", hidden_def)
    hidden_run = _trigger_and_drain(client, hidden_dag_id)
    assert hidden_run["status"] == "success", hidden_run
    hidden_run_id = int(hidden_run["id"])
    assert _artifacts(client, hidden_run_id)["artifacts"] == []
    assert _artifacts(client, hidden_run_id, node_id="only")["artifacts"] == []
    assert client.get(f"/runs/{hidden_run_id}/artifacts/orders.csv").status_code == 404


def test_run_detail_inputs_keep_sensitive_values_masked(client):
    definition = {
        "nodes": [
            {
                **_node("start", "Start", "start", {}),
                "inputs": [
                    {"name": "region", "type": "string", "required": True},
                    {"name": "token", "type": "string", "required": True, "sensitive": True},
                ],
            },
            _node("work", "Work", "bash", {"command": "true"}),
        ],
        "edges": [{"source": "start", "target": "work"}],
    }
    dag_id, _version_id = _publish(client, "artifact-inputs-mask", definition)
    secret = "TOP-SECRET-INPUT-TOKEN-9f3a"
    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        json={"inputs": {"region": "eu-west", "token": secret}},
    )
    assert triggered.status_code == 201, triggered.text
    run_id = int(triggered.json()["id"])

    detail = client.get(f"/runs/{run_id}")
    assert detail.status_code == 200, detail.text
    assert secret not in detail.text
    assert "ciphertext" not in detail.text
    inputs = {row["name"]: row for row in detail.json()["inputs"]}
    assert inputs["region"]["sensitive"] is False
    assert inputs["region"]["value"] == "eu-west"
    assert inputs["token"] == {"name": "token", "type": "string", "sensitive": True}


def test_parallel_overlapping_nodes_keep_own_artifact_attribution(
    client, monkeypatch, tmp_path: Path
):
    node_env = {
        "NODE_LEVEL_CONCURRENCY": "1",
        "NODE_CANCEL_POLL_MS": "50",
        "CANCEL_KILL_GRACE_SECONDS": "0",
        "TIMEOUT_KILL_GRACE_SECONDS": "1",
        "NODE_LEASE_TTL_SECONDS": "60",
        "NODE_MAX_PARALLEL_PER_RUN": "4",
        "WORKER_NODE_SLOTS": "4",
        "NODE_MAX_PARALLEL_GLOBAL": "16",
    }
    for key, value in node_env.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    sync = tmp_path / "sync"
    sync.mkdir()
    writer_a = "\n".join(
        [
            "import os, time",
            "from pathlib import Path",
            f"sync = Path({str(sync)!r})",
            "root = Path(os.environ['TASKOPS_RUN_DIR'])",
            "(sync / 'a_started').write_text('1', encoding='utf-8')",
            "deadline = time.monotonic() + 20",
            "while not (sync / 'b_written').exists():",
            "    if time.monotonic() > deadline:",
            "        raise RuntimeError('timed out waiting for b_written')",
            "    time.sleep(0.02)",
            "(root / 'a.csv').write_text('a\\n', encoding='utf-8')",
        ]
    )
    writer_b = "\n".join(
        [
            "import os, time",
            "from pathlib import Path",
            f"sync = Path({str(sync)!r})",
            "root = Path(os.environ['TASKOPS_RUN_DIR'])",
            "deadline = time.monotonic() + 20",
            "while not (sync / 'a_started').exists():",
            "    if time.monotonic() > deadline:",
            "        raise RuntimeError('timed out waiting for a_started')",
            "    time.sleep(0.02)",
            "(root / 'b.csv').write_text('b\\n', encoding='utf-8')",
            "(sync / 'b_written').write_text('1', encoding='utf-8')",
            "deadline = time.monotonic() + 20",
            "while not (sync / 'release_b').exists():",
            "    if time.monotonic() > deadline:",
            "        raise RuntimeError('timed out waiting for release_b')",
            "    time.sleep(0.02)",
        ]
    )
    definition = {
        "nodes": [
            _node("start", "Start", "start", {}),
            _node("writer_a", "Writer A", "python", {"code": writer_a}),
            _node("writer_b", "Writer B", "python", {"code": writer_b}),
        ],
        "edges": [
            {"source": "start", "target": "writer_a"},
            {"source": "start", "target": "writer_b"},
        ],
    }
    dag_id, _version_id = _publish(client, "artifact-parallel-overlap", definition)
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = int(triggered.json()["id"])
    stop = threading.Event()
    errors: list[BaseException] = []

    def drive() -> None:
        try:
            while not stop.is_set():
                worked = poll_once()
                if stop.is_set():
                    break
                if not worked:
                    time.sleep(0.02)
        except BaseException as exc:  # noqa: BLE001 - surfaced below
            errors.append(exc)

    driver = threading.Thread(target=drive, daemon=True)
    driver.start()
    released = False
    finished: dict = {}
    body: dict = {}
    deadline = time.monotonic() + 45
    try:
        while time.monotonic() < deadline:
            body = client.get(f"/runs/{run_id}").json()
            assert body["node_mode"] is True
            statuses = {row["node_id"]: row["status"] for row in body["attempts"]}
            if statuses.get("writer_a") == "success":
                assert statuses.get("writer_b") == "running", statuses
                (sync / "release_b").write_text("1", encoding="utf-8")
                released = True
                break
            if body["status"] in {"success", "failed", "cancelled"}:
                break
            time.sleep(0.02)
        assert released, f"writer_a did not finish while writer_b ran: {body}"
        while time.monotonic() < deadline:
            body = client.get(f"/runs/{run_id}").json()
            if body["status"] in {"success", "failed", "cancelled"}:
                finished = body
                break
            time.sleep(0.02)
        assert finished, f"run {run_id} did not finish: {body}"
    finally:
        if not released:
            (sync / "release_b").write_text("1", encoding="utf-8")
        stop.set()
        driver.join(timeout=15)
    assert not driver.is_alive(), "poll_once driver did not stop"
    assert not errors, errors[0]
    assert finished["status"] == "success", finished
    root = run_directory(dag_id, run_id)
    assert (root / "a.csv").read_text(encoding="utf-8") == "a\n"
    assert (root / "b.csv").read_text(encoding="utf-8") == "b\n"
    rows = {row["path"]: row for row in _artifacts(client, run_id)["artifacts"]}
    assert sorted(rows) == ["a.csv", "b.csv"]
    assert rows["a.csv"]["producer_node_id"] == "writer_a"
    assert rows["a.csv"]["producer_node_name"] == "Writer A"
    assert rows["b.csv"]["producer_node_id"] == "writer_b"
    assert rows["b.csv"]["producer_node_name"] == "Writer B"
    flat = sorted(
        path.relative_to(root).as_posix()
        for path in root.rglob("*")
        if path.is_file() and not path.name.startswith(".taskops-")
    )
    assert flat == ["a.csv", "b.csv"]
    assert [path.name for path in root.iterdir() if path.is_dir()] == []
    assert list(get_settings().operator_workdir_path().glob("to-run-stage-*")) == []


def test_staged_run_directory_protects_shared_inode_and_preserves_hidden_policy(
    tmp_path: Path,
):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    existing = run_dir / "shared.csv"
    existing.write_text("v1\n", encoding="utf-8")
    original_inode = existing.stat().st_ino
    set_run_artifact_downloadable(run_dir, "shared.csv", False)

    with StagedRunDirectory(run_dir, node_id="node_b", node_name="Node B") as staged:
        assert staged != run_dir
        assert not (staged / ARTIFACT_POLICY_FILENAME).exists()
        (staged / "shared.csv").write_text("v2\n", encoding="utf-8")
        (staged / "new.csv").write_text("new\n", encoding="utf-8")
        (staged / "escape.csv").symlink_to(tmp_path / "outside.txt")
        # The shared file, inode, and policy manifest stay untouched while the
        # node is still running.
        assert existing.read_text(encoding="utf-8") == "v1\n"
        assert existing.stat().st_ino == original_inode
        manifest = json.loads(
            (run_dir / ARTIFACT_POLICY_FILENAME).read_text(encoding="utf-8")
        )
        assert manifest["hidden"] == ["shared.csv"]

    assert existing.read_text(encoding="utf-8") == "v2\n"
    assert existing.stat().st_ino != original_inode
    assert (run_dir / "new.csv").read_text(encoding="utf-8") == "new\n"
    assert (run_dir / "escape.csv").is_symlink()
    assert os.readlink(run_dir / "escape.csv") == str(tmp_path / "outside.txt")
    assert not (tmp_path / "outside.txt").exists()
    assert not staged.exists()
    manifest = json.loads(
        (run_dir / ARTIFACT_POLICY_FILENAME).read_text(encoding="utf-8")
    )
    assert manifest["hidden"] == ["shared.csv"]
    assert manifest["producers"]["shared.csv"]["node_id"] == "node_b"
    assert manifest["producers"]["new.csv"]["node_id"] == "node_b"


def test_staged_run_directory_promotes_failed_attempt_artifacts(tmp_path: Path):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    with pytest.raises(RuntimeError, match="boom"):
        with StagedRunDirectory(
            run_dir, node_id="node_fail", node_name="Node Fail"
        ) as staged:
            (staged / "debug.txt").write_text("partial\n", encoding="utf-8")
            raise RuntimeError("boom")
    assert (run_dir / "debug.txt").read_text(encoding="utf-8") == "partial\n"
    assert run_artifact_producers(run_dir)["debug.txt"] == {
        "node_id": "node_fail",
        "node_name": "Node Fail",
    }


def test_scan_attribution_deduplicates_overlapping_node_windows(tmp_path: Path):
    root = tmp_path / "run"
    root.mkdir()
    before = snapshot_run_artifacts(root)
    assert before == {}

    (root / "a.csv").write_text("first", encoding="utf-8")
    record_run_artifact_producer(root, "a.csv", node_id="node_a", node_name="Node A")
    (root / "b.csv").write_text("second", encoding="utf-8")

    # Node B's window also saw node A's file appear, but the recorded
    # fingerprint already identifies it as node A's output.
    record_changed_run_artifacts(root, before, node_id="node_b", node_name="Node B")
    manifest = json.loads((root / ARTIFACT_POLICY_FILENAME).read_text(encoding="utf-8"))
    assert manifest["producers"]["a.csv"]["node_id"] == "node_a"
    assert manifest["producers"]["b.csv"]["node_id"] == "node_b"
    assert manifest["producers"]["a.csv"]["node_name"] == "Node A"

    # A downstream overwrite with new bytes moves attribution to the latest writer.
    (root / "a.csv").write_text("rewritten by b", encoding="utf-8")
    record_changed_run_artifacts(root, before, node_id="node_b", node_name="Node B")
    manifest = json.loads((root / ARTIFACT_POLICY_FILENAME).read_text(encoding="utf-8"))
    assert manifest["producers"]["a.csv"]["node_id"] == "node_b"
    assert manifest["producers"]["a.csv"]["node_name"] == "Node B"
    assert manifest["producers"]["b.csv"]["node_id"] == "node_b"

    # Unchanged files stay untouched on a later node's scan.
    after_b = snapshot_run_artifacts(root)
    record_changed_run_artifacts(root, after_b, node_id="node_c", node_name="Node C")
    manifest = json.loads((root / ARTIFACT_POLICY_FILENAME).read_text(encoding="utf-8"))
    assert manifest["producers"]["a.csv"]["node_id"] == "node_b"
    assert manifest["producers"]["b.csv"]["node_id"] == "node_b"

    # Hidden paths survive producer updates in the shared manifest.
    set_run_artifact_downloadable(root, "b.csv", False)
    (root / "c.txt").write_text("third", encoding="utf-8")
    record_run_artifact_producer(root, "c.txt", node_id="node_c", node_name="Node C")
    manifest = json.loads((root / ARTIFACT_POLICY_FILENAME).read_text(encoding="utf-8"))
    assert manifest["hidden"] == ["b.csv"]
    assert manifest["producers"]["c.txt"]["node_id"] == "node_c"
    assert manifest["producers"]["a.csv"]["node_id"] == "node_b"
