from __future__ import annotations

import os
from pathlib import Path

import pytest

from app.config import get_settings
from app.database import get_session_factory
from app.models.run import Run, RunStatus
from app.services.execution import execute_claimed_run
from app.services.job_claim import claim_next_job
from app.services.run_files import (
    RunFileError,
    publish_file,
    remove_run_directory,
    resolve_run_file,
    run_directory,
    sweep_idle_run_directories,
)
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

_ESCAPES = (
    "",
    ".",
    "..",
    "../secret.txt",
    "a/../b",
    "/etc/passwd",
    "a\\b",
    "a/./b",
    "a//b",
    "a/",
    "C:foo",
    "c:/windows",
    "a/\x00/b",
)


def _dag(client) -> tuple[int, int]:
    created = client.post("/dags", json={"name": "run-files"})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "echo",
                        "display_name": "echo",
                        "operator": "bash",
                        "config": {"command": "echo ok"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    return dag_id, version.json()["id"]


def _add_run(dag_id: int, version_id: int, status: RunStatus) -> int:
    with get_session_factory()() as session:
        run = Run(dag_id=dag_id, dag_version_id=version_id, status=status, inputs={})
        session.add(run)
        session.commit()
        return int(run.id)


def test_a_relative_name_stays_inside_and_is_not_created(tmp_path):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    resolved = resolve_run_file(run_dir, "nested/out.csv", must_exist=False)
    assert resolved == Path(os.path.realpath(run_dir)) / "nested" / "out.csv"
    assert resolved.exists() is False


def test_an_existing_file_resolves_inside_the_run_directory(tmp_path):
    run_dir = tmp_path / "run"
    target = run_dir / "sub" / "out.csv"
    target.parent.mkdir(parents=True)
    target.write_text("a,b\n", encoding="utf-8")
    resolved = resolve_run_file(run_dir, "sub/out.csv", must_exist=True)
    assert resolved == target.resolve()
    assert resolved.read_text(encoding="utf-8") == "a,b\n"


def test_a_missing_file_is_rejected_and_not_created(tmp_path):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    with pytest.raises(RunFileError) as raised:
        resolve_run_file(run_dir, "missing.csv", must_exist=True)
    assert raised.value.reason == "file is missing"
    assert (run_dir / "missing.csv").exists() is False


@pytest.mark.parametrize("relative", _ESCAPES)
def test_a_path_that_escapes_is_rejected(tmp_path, relative: str):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    secret = tmp_path / "secret.txt"
    secret.write_text("nope", encoding="utf-8")
    with pytest.raises(RunFileError) as raised:
        resolve_run_file(run_dir, relative, must_exist=False)
    assert raised.value.reason == "path escapes the run directory"
    assert secret.read_text(encoding="utf-8") == "nope"


def test_a_symlink_that_leaves_the_run_directory_is_rejected(tmp_path):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    secret = outside / "secret.txt"
    secret.write_text("nope", encoding="utf-8")
    (run_dir / "link").symlink_to(outside, target_is_directory=True)
    (run_dir / "file").symlink_to(secret)
    (run_dir / "broken").symlink_to(tmp_path / "missing-outside.txt")
    for relative in ("link/secret.txt", "file", "broken"):
        with pytest.raises(RunFileError) as raised:
            resolve_run_file(run_dir, relative, must_exist=False)
        assert raised.value.reason == "path escapes the run directory"
    assert secret.read_text(encoding="utf-8") == "nope"
    assert (outside / "new.txt").exists() is False


def test_a_symlink_to_a_file_inside_the_run_directory_is_readable(tmp_path):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    target = run_dir / "real.csv"
    target.write_text("a,b\n", encoding="utf-8")
    (run_dir / "alias.csv").symlink_to(target)
    resolved = resolve_run_file(run_dir, "alias.csv", must_exist=True)
    assert resolved == target.resolve()
    assert resolved.read_text(encoding="utf-8") == "a,b\n"


def test_a_directory_is_not_a_file(tmp_path):
    run_dir = tmp_path / "run"
    (run_dir / "sub").mkdir(parents=True)
    with pytest.raises(RunFileError) as raised:
        resolve_run_file(run_dir, "sub", must_exist=True)
    assert raised.value.reason == "path is not a file"


def test_publish_renames_onto_the_final_name_and_can_replace_it(tmp_path):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    partial = run_dir / "export-1.csv.partial"
    final = run_dir / "export-1.csv"
    body = b"a,b\r\n1,2\r\n"
    partial.write_bytes(body)
    assert final.exists() is False
    assert publish_file(partial, final) == len(body)
    assert final.read_bytes() == body
    assert partial.exists() is False
    replacement = b"z"
    partial.write_bytes(replacement)
    assert publish_file(partial, final) == len(replacement)
    assert final.read_bytes() == replacement
    assert partial.exists() is False


def test_run_directory_refuses_a_symlink_out_of_the_workdir(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "safe.txt").write_text("safe", encoding="utf-8")
    root = get_settings().operator_workdir_path() / "files"
    root.mkdir(parents=True)
    (root / "4").symlink_to(outside, target_is_directory=True)
    with pytest.raises(RunFileError) as raised:
        run_directory(4, 8)
    assert raised.value.reason == "path escapes the run directory"
    assert (outside / "8").exists() is False
    assert (outside / "safe.txt").read_text(encoding="utf-8") == "safe"


def test_run_directory_is_created_and_removed(tmp_path):
    path = run_directory(4, 8)
    assert path == get_settings().operator_workdir_path() / "files" / "4" / "8"
    assert path.is_dir()
    assert run_directory(4, 8) == path
    (path / "a.txt").write_text("x", encoding="utf-8")
    remove_run_directory(4, 8)
    assert path.exists() is False
    remove_run_directory(4, 8)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "safe.txt").write_text("safe", encoding="utf-8")
    root = get_settings().operator_workdir_path() / "files" / "4"
    root.mkdir(parents=True, exist_ok=True)
    link = root / "9"
    link.symlink_to(outside, target_is_directory=True)
    remove_run_directory(4, 9)
    assert link.exists() is False
    assert (outside / "safe.txt").read_text(encoding="utf-8") == "safe"


def test_sweep_keeps_retained_runs_and_drops_orphans(client, tmp_path):
    dag_id, version_id = _dag(client)
    running_id = _add_run(dag_id, version_id, RunStatus.RUNNING)
    finished_id = _add_run(dag_id, version_id, RunStatus.SUCCESS)
    root = get_settings().operator_workdir_path() / "files" / str(dag_id)
    kept = root / str(running_id)
    kept.mkdir(parents=True)
    (kept / "keep.txt").write_text("a", encoding="utf-8")
    retained = root / str(finished_id)
    retained.mkdir(parents=True)
    (retained / "drop.txt").write_text("b", encoding="utf-8")
    orphan = root / "999999"
    orphan.mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "safe.txt").write_text("safe", encoding="utf-8")
    link = root / "1000001"
    link.symlink_to(outside, target_is_directory=True)
    sweep_idle_run_directories()
    assert (kept / "keep.txt").read_text(encoding="utf-8") == "a"
    assert (retained / "drop.txt").read_text(encoding="utf-8") == "b"
    assert orphan.exists() is False
    assert link.exists() is False
    assert (outside / "safe.txt").read_text(encoding="utf-8") == "safe"


def test_worker_poll_keeps_a_finished_run_directory(client):
    dag_id, version_id = _dag(client)
    finished_id = _add_run(dag_id, version_id, RunStatus.SUCCESS)
    directory = run_directory(dag_id, finished_id)
    (directory / "old.txt").write_text("z", encoding="utf-8")
    assert poll_once() is None
    assert (directory / "old.txt").read_text(encoding="utf-8") == "z"


def test_a_finished_claim_keeps_the_run_directory(client):
    dag_id, _version_id = _dag(client)
    queued = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"})
    assert queued.status_code == 201, queued.text
    run_id = queued.json()["id"]
    assert claim_next_job() == run_id
    directory = run_directory(dag_id, run_id)
    (directory / "left.txt").write_text("x", encoding="utf-8")
    assert execute_claimed_run(run_id) == "success"
    assert (directory / "left.txt").read_text(encoding="utf-8") == "x"
