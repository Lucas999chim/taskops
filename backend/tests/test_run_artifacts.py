from __future__ import annotations

from datetime import timedelta
from pathlib import Path
from urllib.parse import quote

import pytest

from app.config import get_settings
from app.database import get_session_factory
from app.models.run import Run, RunStatus
from app.services.lifecycle import utcnow
from app.services.retention import sweep_retention
from app.services.run_files import (
    ARTIFACT_POLICY_FILENAME,
    MAX_RUN_ARTIFACTS,
    RunFileError,
    list_run_artifacts,
    resolve_run_artifact,
    resolve_run_file,
    run_directory,
    run_dir_path,
    set_run_artifact_downloadable,
    set_run_artifacts_downloadable,
)
from app.worker import poll_once
from tests.rbac_helpers import create_local_user, grant_task_acl, login

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

_ESCAPES = (
    "",
    ".",
    "..",
    "../secret.txt",
    "sub/../../secret.txt",
    "/etc/passwd",
    "sub\\file.csv",
    "C:file.csv",
    "a//b.csv",
    "a/./b.csv",
    "a/\x00/b.csv",
    ".hidden",
    "sub/.hidden",
)


def _publish(client, name: str = "artifacts") -> tuple[int, int]:
    created = client.post("/dags", json={"name": name, "concurrency": 2})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "work",
                        "display_name": "work",
                        "operator": "bash",
                        "config": {"command": "true"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    return dag_id, int(version.json()["id"])


def _add_run(
    dag_id: int,
    version_id: int,
    *,
    status: RunStatus = RunStatus.SUCCESS,
    finished_at=None,
) -> int:
    with get_session_factory()() as session:
        run = Run(
            dag_id=dag_id,
            dag_version_id=version_id,
            status=status,
            triggered_by="local-admin",
            inputs={},
            finished_at=finished_at,
        )
        session.add(run)
        session.commit()
        return int(run.id)


def test_list_and_download_binary_xlsx_and_csv(client):
    dag_id, version_id = _publish(client, "artifact-list")
    run_id = _add_run(dag_id, version_id)
    directory = run_directory(dag_id, run_id)
    xlsx_bytes = b"PK\x03\x04" + bytes(range(256)) * 4
    csv_bytes = b"id,amount\r\n1,10.50\r\n2,7.25\r\n"
    (directory / "report.xlsx").write_bytes(xlsx_bytes)
    (directory / "nested").mkdir()
    (directory / "nested" / "orders.csv").write_bytes(csv_bytes)
    (directory / ".hidden").write_text("hidden", encoding="utf-8")
    (directory / "draft.csv.partial").write_text("partial", encoding="utf-8")

    listed = client.get(f"/runs/{run_id}/artifacts")
    assert listed.status_code == 200, listed.text
    body = listed.json()
    assert body["run_id"] == run_id
    assert body["truncated"] is False
    paths = [row["path"] for row in body["artifacts"]]
    assert paths == ["nested/orders.csv", "report.xlsx"]
    xlsx = body["artifacts"][1]
    assert xlsx["name"] == "report.xlsx"
    assert xlsx["size_bytes"] == len(xlsx_bytes)
    assert xlsx["content_type"] == (
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    assert xlsx["modified_at"]
    csv = body["artifacts"][0]
    assert csv["content_type"] == "text/csv"
    assert csv["size_bytes"] == len(csv_bytes)

    xlsx_download = client.get(f"/runs/{run_id}/artifacts/report.xlsx")
    assert xlsx_download.status_code == 200
    assert xlsx_download.content == xlsx_bytes
    assert xlsx_download.headers["x-content-type-options"] == "nosniff"
    assert xlsx_download.headers["content-disposition"] == (
        'attachment; filename="report.xlsx"'
    )
    assert xlsx_download.headers["content-type"].startswith(
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )

    csv_download = client.get(
        f"/runs/{run_id}/artifacts/{quote('nested/orders.csv')}"
    )
    assert csv_download.status_code == 200
    assert csv_download.content == csv_bytes
    assert csv_download.headers["x-content-type-options"] == "nosniff"
    assert csv_download.headers["content-disposition"] == (
        'attachment; filename="orders.csv"'
    )
    assert csv_download.headers["content-type"].startswith("text/csv")

    hidden = client.get(f"/runs/{run_id}/artifacts/.hidden")
    assert hidden.status_code == 400
    partial = client.get(f"/runs/{run_id}/artifacts/draft.csv.partial")
    assert partial.status_code == 400


def test_missing_run_directory_lists_empty_and_download_is_404(client):
    dag_id, version_id = _publish(client, "artifact-missing")
    run_id = _add_run(dag_id, version_id)
    assert not run_dir_path(dag_id, run_id).exists()

    listed = client.get(f"/runs/{run_id}/artifacts")
    assert listed.status_code == 200, listed.text
    assert listed.json() == {"run_id": run_id, "artifacts": [], "truncated": False}

    missing = client.get(f"/runs/{run_id}/artifacts/missing.csv")
    assert missing.status_code == 404
    assert missing.json()["detail"] == "artifact not found"


def test_list_caps_at_200_and_reports_truncation(client):
    dag_id, version_id = _publish(client, "artifact-cap")
    run_id = _add_run(dag_id, version_id)
    directory = run_directory(dag_id, run_id)
    for index in range(MAX_RUN_ARTIFACTS + 5):
        (directory / f"file-{index:03d}.txt").write_text(str(index), encoding="utf-8")

    listed = client.get(f"/runs/{run_id}/artifacts")
    assert listed.status_code == 200
    body = listed.json()
    assert len(body["artifacts"]) == MAX_RUN_ARTIFACTS
    assert body["truncated"] is True
    assert body["artifacts"][0]["path"] == "file-000.txt"
    assert body["artifacts"][-1]["path"] == "file-199.txt"


@pytest.mark.parametrize("relative", _ESCAPES)
def test_invalid_artifact_paths_are_rejected(tmp_path, relative: str):
    root = Path(get_settings().operator_workdir_path()) / "files"
    run_dir = root / "4" / "8"
    run_dir.mkdir(parents=True, exist_ok=True)
    secret = run_dir.parent / "secret.txt"
    secret.write_text("nope", encoding="utf-8")
    with pytest.raises(RunFileError) as raised:
        resolve_run_artifact(4, 8, relative)
    assert raised.value.reason == "path escapes the run directory"
    assert secret.read_text(encoding="utf-8") == "nope"


def test_http_path_traversal_and_symlink_escape_never_leak(client, tmp_path):
    dag_id, version_id = _publish(client, "artifact-escape")
    run_id = _add_run(dag_id, version_id)
    directory = run_directory(dag_id, run_id)
    secret = tmp_path / "secret.txt"
    secret.write_text("top-secret", encoding="utf-8")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "inside.txt").write_text("outside-secret", encoding="utf-8")
    (directory / "link-file.txt").symlink_to(secret)
    (directory / "link-dir").symlink_to(outside, target_is_directory=True)
    (directory / "inside.csv").write_text("ok", encoding="utf-8")
    (directory / "inside-link.csv").symlink_to(directory / "inside.csv")

    for encoded in (
        "..%2Fsecret.txt",
        "%2e%2e%2fsecret.txt",
        "sub%2F..%2F..%2Fsecret.txt",
        "..%5Csecret.txt",
        "%2Fetc%2Fpasswd",
        "link-file.txt",
        "link-dir%2Finside.txt",
        "inside-link.csv",
    ):
        response = client.get(f"/runs/{run_id}/artifacts/{encoded}")
        assert response.status_code in {400, 404}, (encoded, response.status_code, response.text)
        assert b"secret" not in response.content

    listed = client.get(f"/runs/{run_id}/artifacts").json()
    assert [row["path"] for row in listed["artifacts"]] == ["inside.csv"]

    assert resolve_run_artifact(dag_id, run_id, "inside.csv").read_text(encoding="utf-8") == "ok"
    for relative in ("link-file.txt", "link-dir/inside.txt", "inside-link.csv"):
        with pytest.raises(RunFileError):
            resolve_run_artifact(dag_id, run_id, relative)


def test_artifact_rbac_requires_task_download_artifacts(client):
    dag_id, version_id = _publish(client, "artifact-rbac")
    run_id = _add_run(dag_id, version_id)
    directory = run_directory(dag_id, run_id)
    (directory / "report.csv").write_text("a,b\n", encoding="utf-8")

    create_local_user(client, "artifact-outsider")
    outsider = login(client, "artifact-outsider")
    assert client.get(f"/runs/{run_id}/artifacts", headers=outsider).status_code == 403
    denied = client.get(f"/runs/{run_id}/artifacts/report.csv", headers=outsider)
    assert denied.status_code == 403, denied.text
    assert b"a,b" not in denied.content

    create_local_user(client, "artifact-viewer")
    grant_task_acl(client, dag_id, "artifact-viewer", "Viewer")
    viewer = login(client, "artifact-viewer")
    listed = client.get(f"/runs/{run_id}/artifacts", headers=viewer)
    assert listed.status_code == 200, listed.text
    assert [row["path"] for row in listed.json()["artifacts"]] == ["report.csv"]
    downloaded = client.get(f"/runs/{run_id}/artifacts/report.csv", headers=viewer)
    assert downloaded.status_code == 200
    assert downloaded.content == b"a,b\n"


def test_sql_export_style_and_python_files_survive_and_download(client):
    code = (
        "import os\n"
        "from pathlib import Path\n"
        "target = Path(os.environ['TASKOPS_RUN_DIR']) / 'generated.bin'\n"
        "target.write_bytes(b'\\x00\\x01\\x02binary')\n"
        "print('wrote', target)\n"
    )
    created = client.post("/dags", json={"name": "artifact-python", "concurrency": 2})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "make",
                        "display_name": "make",
                        "operator": "python",
                        "config": {"code": code},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = int(triggered.json()["id"])
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "success", body

    listed = client.get(f"/runs/{run_id}/artifacts")
    assert listed.status_code == 200, listed.text
    artifacts = listed.json()["artifacts"]
    assert [row["path"] for row in artifacts] == ["generated.bin"]
    assert artifacts[0]["size_bytes"] == len(b"\x00\x01\x02binary")
    downloaded = client.get(f"/runs/{run_id}/artifacts/generated.bin")
    assert downloaded.status_code == 200
    assert downloaded.content == b"\x00\x01\x02binary"
    assert downloaded.headers["x-content-type-options"] == "nosniff"


def test_retention_removes_expired_run_artifacts_but_keeps_live_runs(client, monkeypatch):
    monkeypatch.setenv("ATTEMPT_XCOM_RETENTION_DAYS", "0")
    monkeypatch.setenv("ATTEMPT_LOG_RETENTION_DAYS", "0")
    monkeypatch.setenv("RUN_HISTORY_RETENTION_DAYS", "30")
    get_settings.cache_clear()
    dag_id, version_id = _publish(client, "artifact-retention")
    now = utcnow()
    expired_id = _add_run(
        dag_id, version_id, finished_at=now - timedelta(days=40)
    )
    recent_id = _add_run(
        dag_id, version_id, finished_at=now - timedelta(days=1)
    )
    expired_dir = run_directory(dag_id, expired_id)
    recent_dir = run_directory(dag_id, recent_id)
    (expired_dir / "old.csv").write_text("old", encoding="utf-8")
    (recent_dir / "new.csv").write_text("new", encoding="utf-8")

    swept = sweep_retention(now=now)

    assert swept["deleted_runs"] == 1
    assert swept["run_dirs_removed"] == 1
    assert expired_dir.exists() is False
    assert (recent_dir / "new.csv").read_text(encoding="utf-8") == "new"
    assert client.get(f"/runs/{recent_id}/artifacts").json()["artifacts"][0]["path"] == "new.csv"

    second = sweep_retention(now=now)
    assert second["deleted_runs"] == 0
    assert second["run_dirs_removed"] == 0
    assert (recent_dir / "new.csv").exists()


def test_retention_default_zero_keeps_run_artifacts(client, monkeypatch):
    monkeypatch.setenv("ATTEMPT_XCOM_RETENTION_DAYS", "0")
    monkeypatch.setenv("ATTEMPT_LOG_RETENTION_DAYS", "0")
    monkeypatch.setenv("RUN_HISTORY_RETENTION_DAYS", "0")
    get_settings.cache_clear()
    dag_id, version_id = _publish(client, "artifact-retention-default")
    run_id = _add_run(dag_id, version_id, finished_at=utcnow() - timedelta(days=400))
    directory = run_directory(dag_id, run_id)
    (directory / "keep.csv").write_text("keep", encoding="utf-8")

    swept = sweep_retention()

    assert swept["deleted_runs"] == 0
    assert swept["run_dirs_removed"] == 0
    assert (directory / "keep.csv").read_text(encoding="utf-8") == "keep"
    assert list_run_artifacts(dag_id, run_id)["artifacts"][0]["path"] == "keep.csv"


def test_artifact_policy_manifest_hides_and_unhides_and_blocks_reserved_metadata(client):
    dag_id, version_id = _publish(client, "artifact-policy")
    run_id = _add_run(dag_id, version_id)
    directory = run_directory(dag_id, run_id)
    (directory / "raw.csv").write_text("id\n1\n", encoding="utf-8")
    (directory / "nested").mkdir()
    (directory / "nested" / "bundle.zip").write_bytes(b"PK\x03\x04zip")
    (directory / ".taskops-extra.json").write_text("{}", encoding="utf-8")

    set_run_artifact_downloadable(directory, "raw.csv", False)
    # Downstream node file resolution is completely unaffected.
    assert resolve_run_file(directory, "raw.csv", must_exist=True).read_text(encoding="utf-8") == "id\n1\n"

    listed = client.get(f"/runs/{run_id}/artifacts")
    assert listed.status_code == 200
    assert [row["path"] for row in listed.json()["artifacts"]] == ["nested/bundle.zip"]

    assert client.get(f"/runs/{run_id}/artifacts/raw.csv").status_code == 404
    assert client.get(f"/runs/{run_id}/artifacts/{ARTIFACT_POLICY_FILENAME}").status_code == 404
    assert client.get(f"/runs/{run_id}/artifacts/.taskops-extra.json").status_code == 404
    assert client.get(f"/runs/{run_id}/artifacts/nested/bundle.zip").status_code == 200

    # Batch hide & unhide: marking raw.csv downloadable again restores access.
    set_run_artifacts_downloadable(directory, ["raw.csv", "nested/bundle.zip"], True)
    listed_after = client.get(f"/runs/{run_id}/artifacts")
    assert [row["path"] for row in listed_after.json()["artifacts"]] == ["nested/bundle.zip", "raw.csv"]
    assert client.get(f"/runs/{run_id}/artifacts/raw.csv").status_code == 200
    assert not (directory / ARTIFACT_POLICY_FILENAME).exists()
