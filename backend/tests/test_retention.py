"""Retention sweep: expired XCom rows and attempt log files of finished runs.

Scope is only those two. Queued and running runs are never cleaned, 0 keeps
everything forever, a second sweep deletes nothing more, and empty folders
are pruned only below the log root.
"""

from __future__ import annotations

import os
from datetime import timedelta, timezone

from sqlalchemy import select

import pytest

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt_xcom import AttemptXcom
from app.models.audit import Audit
from app.services.lifecycle import utcnow
from app.services.logs import attempt_log_file, log_root
from app.services.retention import FINISHED_STATUSES, sweep_retention
from app.services.xcom_store import store_attempt_xcom
from app.worker import main as worker_main, poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

_OK = {
    "nodes": [
        {"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "true"}}
    ],
    "edges": [],
}
_FAIL = {
    "nodes": [
        {"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "false"}}
    ],
    "edges": [],
}


def _env(monkeypatch, *, xcom: str = "30", logs: str = "30") -> None:
    monkeypatch.setenv("ATTEMPT_XCOM_RETENTION_DAYS", xcom)
    monkeypatch.setenv("ATTEMPT_LOG_RETENTION_DAYS", logs)
    get_settings.cache_clear()


def _run(client, name: str, *, finish: str = "success") -> tuple[int, int, int]:
    """One run of a one-node graph: dag id, run id, first attempt id."""
    definition = _FAIL if finish == "failed" else _OK
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    queued = client.post(f"/dags/{dag_id}/trigger", json={})
    assert queued.status_code == 201, queued.text
    body = queued.json()
    run_id = body["id"]
    attempt_id = body["attempts"][0]["id"]
    if finish == "queued":
        return dag_id, run_id, attempt_id
    if finish == "running":
        from app.services.job_claim import claim_next_job

        assert claim_next_job() == run_id
        return dag_id, run_id, attempt_id
    assert poll_once() == run_id
    return dag_id, run_id, attempt_id


def _seed(run_id: int, attempt_id: int, *, days: int = 0) -> None:
    store_attempt_xcom(
        run_id=run_id,
        node_id="n",
        attempt_id=attempt_id,
        values={"token": "t"},
        typed={"token": "t"},
    )
    if days:
        session = get_session_factory()()
        try:
            for row in session.scalars(
                select(AttemptXcom).where(AttemptXcom.run_id == run_id)
            ):
                row.created_at = utcnow() - timedelta(days=days)
            session.commit()
        finally:
            session.close()


def _log_file(dag_id: int, run_id: int, attempt_id: int, *, days: int = 0) -> None:
    path = attempt_log_file(dag_id, run_id, attempt_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("[2026-10-16T05:55:01.123Z] INFO - done\n", encoding="utf-8")
    if days:
        old = (utcnow() - timedelta(days=days)).replace(tzinfo=timezone.utc).timestamp()
        os.utime(path, (old, old))


def _xcom_rows(run_id: int) -> list[AttemptXcom]:
    session = get_session_factory()()
    try:
        return list(
            session.scalars(select(AttemptXcom).where(AttemptXcom.run_id == run_id)).all()
        )
    finally:
        session.close()


def _sweep_audits() -> list[Audit]:
    session = get_session_factory()()
    try:
        return list(
            session.scalars(select(Audit).where(Audit.action == "retention_sweep")).all()
        )
    finally:
        session.close()


def test_sweep_deletes_expired_rows_and_files_of_finished_runs(client, monkeypatch):
    _env(monkeypatch)
    old = _run(client, "ret-old", finish="success")
    _seed(old[1], old[2], days=40)
    _log_file(*old, days=40)
    kept = _run(client, "ret-kept", finish="success")
    _seed(kept[1], kept[2])
    _log_file(*kept)
    failed = _run(client, "ret-failed", finish="failed")
    _seed(failed[1], failed[2], days=40)
    _log_file(*failed, days=40)

    swept = sweep_retention()

    assert swept["xcom_rows"] == 2
    assert swept["log_files"] == 2
    assert _xcom_rows(old[1]) == []
    assert _xcom_rows(failed[1]) == []
    assert [row.key for row in _xcom_rows(kept[1])] == ["token"]
    assert not attempt_log_file(*old).exists()
    assert not attempt_log_file(*failed).exists()
    assert attempt_log_file(*kept).exists()

    audits = _sweep_audits()
    assert len(audits) == 1
    assert audits[0].actor == "worker"
    detail = audits[0].detail
    assert detail["xcom_rows_deleted"] == 2
    assert detail["log_files_deleted"] == 2
    assert detail["xcom_cutoff"] is not None
    assert detail["log_cutoff"] is not None


def test_sweep_never_touches_queued_or_running_runs(client, monkeypatch):
    _env(monkeypatch)
    running = _run(client, "ret-running", finish="running")
    _seed(running[1], running[2], days=40)
    _log_file(*running, days=40)
    queued = _run(client, "ret-queued", finish="queued")
    _seed(queued[1], queued[2], days=40)
    _log_file(*queued, days=40)

    swept = sweep_retention()

    assert swept["xcom_rows"] == 0
    assert swept["log_files"] == 0
    assert swept["log_dirs_removed"] == 0
    assert len(_xcom_rows(queued[1])) == 1
    assert len(_xcom_rows(running[1])) == 1
    assert attempt_log_file(*queued).exists()
    assert attempt_log_file(*running).exists()
    assert _sweep_audits() == []


def test_zero_days_keeps_everything(client, monkeypatch):
    _env(monkeypatch, xcom="0", logs="0")
    done = _run(client, "ret-zero", finish="success")
    _seed(done[1], done[2], days=400)
    _log_file(*done, days=400)

    swept = sweep_retention()

    assert swept["xcom_rows"] == 0
    assert swept["log_files"] == 0
    assert swept["xcom_cutoff"] is None
    assert swept["log_cutoff"] is None
    assert len(_xcom_rows(done[1])) == 1
    assert attempt_log_file(*done).exists()
    assert _sweep_audits() == []


def test_second_sweep_deletes_nothing_and_writes_no_audit(client, monkeypatch):
    _env(monkeypatch)
    done = _run(client, "ret-twice", finish="success")
    _seed(done[1], done[2], days=40)
    _log_file(*done, days=40)

    first = sweep_retention()
    assert first["xcom_rows"] == 1
    assert first["log_files"] == 1
    assert len(_sweep_audits()) == 1

    second = sweep_retention()
    assert second["xcom_rows"] == 0
    assert second["log_files"] == 0
    assert second["log_dirs_removed"] == 0
    assert len(_sweep_audits()) == 1


def test_cli_flag_runs_one_sweep(client, monkeypatch):
    _env(monkeypatch)
    done = _run(client, "ret-cli", finish="success")
    _seed(done[1], done[2], days=40)
    _log_file(*done, days=40)

    worker_main(["--sweep-retention"])

    assert _xcom_rows(done[1]) == []
    assert not attempt_log_file(*done).exists()
    assert len(_sweep_audits()) == 1


def test_empty_dirs_are_pruned_only_below_the_log_root(client, monkeypatch):
    _env(monkeypatch)
    done = _run(client, "ret-dirs", finish="success")
    _seed(done[1], done[2], days=40)
    _log_file(*done, days=40)
    root = log_root()
    # The worker already wrote the node attempt's log; age every file in the
    # run directory so the sweep empties it completely.
    run_dir = attempt_log_file(*done).parent
    for entry in run_dir.iterdir():
        if entry.is_file():
            old = (utcnow() - timedelta(days=40)).replace(tzinfo=timezone.utc).timestamp()
            os.utime(entry, (old, old))
    junk = root / "999999" / "888888"
    junk.mkdir(parents=True, exist_ok=True)
    outside = root.parent / "kept-elsewhere"
    outside.mkdir(parents=True, exist_ok=True)

    swept = sweep_retention()

    # The placeholder attempt's log and the node attempt's log.
    assert swept["log_files"] == 2
    # Only the finished run's own dir; the dag dir is not a run dir and the
    # run 888888 has no row, so both stay.
    assert swept["log_dirs_removed"] == 1
    assert not run_dir.exists()
    assert (root / str(done[0])).is_dir()
    assert list((root / str(done[0])).iterdir()) == []
    assert junk.is_dir()
    assert (root / "999999").is_dir()
    assert root.is_dir()
    assert outside.is_dir()


def test_queued_run_empty_dir_is_kept(client, monkeypatch):
    _env(monkeypatch)
    queued = _run(client, "ret-queued-dir", finish="queued")
    queued_dir = log_root() / str(queued[0]) / str(queued[1])
    queued_dir.mkdir(parents=True, exist_ok=True)

    swept = sweep_retention()

    assert swept["log_dirs_removed"] == 0
    assert queued_dir.is_dir()
    assert _sweep_audits() == []


def test_running_run_empty_dir_is_kept(client, monkeypatch):
    _env(monkeypatch)
    running = _run(client, "ret-running-dir", finish="running")
    running_dir = log_root() / str(running[0]) / str(running[1])
    running_dir.mkdir(parents=True, exist_ok=True)

    swept = sweep_retention()

    assert swept["log_dirs_removed"] == 0
    assert running_dir.is_dir()
    assert _sweep_audits() == []


def test_dirs_without_a_resolvable_run_are_kept(client, monkeypatch):
    _env(monkeypatch)
    done = _run(client, "ret-unknown-dirs", finish="success")
    root = log_root()
    unreadable = root / str(done[0]) / "not-a-run-id"
    unreadable.mkdir(parents=True, exist_ok=True)
    missing = root / "456" / "789"
    missing.mkdir(parents=True, exist_ok=True)

    swept = sweep_retention()

    assert swept["log_dirs_removed"] == 0
    assert unreadable.is_dir()
    assert missing.is_dir()


def test_a_live_run_dir_is_never_pruned(client, monkeypatch):
    _env(monkeypatch)
    live = _run(client, "ret-live-dir", finish="running")
    _log_file(*live, days=40)

    swept = sweep_retention()

    assert swept["log_files"] == 0
    assert swept["log_dirs_removed"] == 0
    assert attempt_log_file(*live).exists()
    assert _sweep_audits() == []


def test_pruning_only_empty_dirs_writes_no_audit(client, monkeypatch):
    _env(monkeypatch)
    done = _run(client, "ret-only-dirs", finish="success")
    _seed(done[1], done[2])
    # Empty the finished run's dir by hand so the sweep only prunes a dir.
    run_dir = attempt_log_file(*done).parent
    for entry in run_dir.iterdir():
        os.remove(entry)

    swept = sweep_retention()

    assert swept["xcom_rows"] == 0
    assert swept["log_files"] == 0
    assert swept["log_dirs_removed"] == 1
    assert not run_dir.exists()
    assert len(_xcom_rows(done[1])) == 1
    assert _sweep_audits() == []


def test_finished_statuses_are_exactly_the_terminal_three():
    from app.models.run import RunStatus

    assert set(FINISHED_STATUSES) == {
        RunStatus.SUCCESS,
        RunStatus.FAILED,
        RunStatus.CANCELLED,
    }
