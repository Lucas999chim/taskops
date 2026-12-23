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


def _env(
    monkeypatch, *, xcom: str = "30", logs: str = "30", runs: str = "0"
) -> None:
    monkeypatch.setenv("ATTEMPT_XCOM_RETENTION_DAYS", xcom)
    monkeypatch.setenv("ATTEMPT_LOG_RETENTION_DAYS", logs)
    monkeypatch.setenv("RUN_HISTORY_RETENTION_DAYS", runs)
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


def _age_run(run_id: int, *, days: int | None = 40) -> None:
    """Move a run's finished_at into the past (or clear it when days is None)."""
    from app.models.run import Run

    session = get_session_factory()()
    try:
        run = session.get(Run, run_id)
        assert run is not None
        run.finished_at = (
            None if days is None else utcnow() - timedelta(days=days)
        )
        session.commit()
    finally:
        session.close()


def _set_finished_at(run_id: int, moment) -> None:
    from app.models.run import Run

    session = get_session_factory()()
    try:
        run = session.get(Run, run_id)
        assert run is not None
        run.finished_at = moment
        session.commit()
    finally:
        session.close()


def _cancel_queued_run(run_id: int) -> None:
    from app.models.run import Run, RunStatus

    session = get_session_factory()()
    try:
        run = session.get(Run, run_id)
        assert run is not None
        run.status = RunStatus.CANCELLED
        session.commit()
    finally:
        session.close()


def _seed_children(dag_id: int, run_id: int, attempt_id: int) -> None:
    """Give one run a row in every table that has a foreign key to runs/attempts."""
    from app.models.connection_slot import ConnectionSlot
    from app.models.run_input_file import RunInputFile
    from app.models.run_node_dep import RunNodeDep
    from app.models.schedule_fire import ScheduleFire

    moment = utcnow() - timedelta(days=40)
    session = get_session_factory()()
    try:
        session.add(
            RunNodeDep(
                run_id=run_id,
                node_id="n",
                parent_node_id="parent",
                parent_is_branch=False,
                trigger_rule="all_success",
            )
        )
        session.add(RunInputFile(run_id=run_id, field="payload", data=b"hello"))
        session.add(
            ConnectionSlot(
                attempt_id=attempt_id,
                run_id=run_id,
                worker_id="ret-worker",
                connection_kind="data_source",
                connection_id=7,
                state="held",
                polled_at=moment,
            )
        )
        session.add(
            ScheduleFire(
                dag_id=dag_id,
                fire_key=f"retention-fire-{run_id}",
                kind="cron",
                scheduled_for=moment,
                run_id=run_id,
                created_at=moment,
            )
        )
        session.commit()
    finally:
        session.close()


def _row_count(model, column: str, value: int) -> int:
    from sqlalchemy import func

    session = get_session_factory()()
    try:
        return int(
            session.scalar(
                select(func.count()).select_from(model).where(getattr(model, column) == value)
            )
            or 0
        )
    finally:
        session.close()


def _run_exists(run_id: int) -> bool:
    from app.models.run import Run

    session = get_session_factory()()
    try:
        return session.get(Run, run_id) is not None
    finally:
        session.close()


def _all_audits() -> list[Audit]:
    session = get_session_factory()()
    try:
        return list(session.scalars(select(Audit)).all())
    finally:
        session.close()


def _assert_run_children_gone(run_id: int) -> None:
    from app.models.attempt import Attempt
    from app.models.connection_slot import ConnectionSlot
    from app.models.run_input_file import RunInputFile
    from app.models.run_node_dep import RunNodeDep
    from app.models.schedule_fire import ScheduleFire

    assert _row_count(Attempt, "run_id", run_id) == 0
    assert _row_count(AttemptXcom, "run_id", run_id) == 0
    assert _row_count(ConnectionSlot, "run_id", run_id) == 0
    assert _row_count(RunNodeDep, "run_id", run_id) == 0
    assert _row_count(RunInputFile, "run_id", run_id) == 0
    assert _row_count(ScheduleFire, "run_id", run_id) == 0


def test_run_history_retention_default_zero_keeps_finished_runs(client, monkeypatch):
    _env(monkeypatch, xcom="0", logs="0")
    done = _run(client, "ret-runs-default", finish="success")
    _age_run(done[1], days=400)
    _seed(done[1], done[2], days=400)
    _log_file(*done, days=400)
    _seed_children(*done)

    swept = sweep_retention()

    assert swept["deleted_runs"] == 0
    assert swept["run_history_cutoff"] is None
    assert swept["xcom_rows"] == 0
    assert swept["log_files"] == 0
    assert _run_exists(done[1])
    assert len(_xcom_rows(done[1])) == 1
    assert attempt_log_file(*done).exists()
    assert _sweep_audits() == []


def test_run_history_retention_deletes_expired_finished_runs_and_children(
    client, monkeypatch
):
    from app.models.attempt import Attempt
    from app.models.attempt_xcom import AttemptXcom as XcomModel
    from app.models.connection_slot import ConnectionSlot
    from app.models.run_input_file import RunInputFile
    from app.models.run_node_dep import RunNodeDep
    from app.models.schedule_fire import ScheduleFire

    _env(monkeypatch, xcom="0", logs="0", runs="30")

    old_ok = _run(client, "ret-runs-old-ok", finish="success")
    old_failed = _run(client, "ret-runs-old-failed", finish="failed")
    recent = _run(client, "ret-runs-recent", finish="success")
    unfinished = _run(client, "ret-runs-unfinished", finish="success")
    # Claim a running run before any other queued run exists.
    running = _run(client, "ret-runs-running", finish="running")
    cancelled = _run(client, "ret-runs-cancelled", finish="queued")
    _cancel_queued_run(cancelled[1])
    queued = _run(client, "ret-runs-queued", finish="queued")

    _age_run(old_ok[1], days=40)
    _age_run(old_failed[1], days=45)
    _age_run(recent[1], days=10)
    _age_run(unfinished[1], days=None)
    _age_run(running[1], days=60)
    _age_run(cancelled[1], days=40)
    _age_run(queued[1], days=60)

    for dag_id, run_id, attempt_id in (old_ok, old_failed, cancelled):
        _seed(run_id, attempt_id, days=40)
        _log_file(dag_id, run_id, attempt_id, days=40)
        _seed_children(dag_id, run_id, attempt_id)
        # A stray file directly under the run log directory must go too.
        stray = attempt_log_file(dag_id, run_id, attempt_id).parent / "leftover.txt"
        stray.write_text("stray", encoding="utf-8")
    for dag_id, run_id, attempt_id in (recent, unfinished, running, queued):
        _seed(run_id, attempt_id)
        _log_file(dag_id, run_id, attempt_id)
        _seed_children(dag_id, run_id, attempt_id)

    # A blocked schedule fire with no run stays; only fires of deleted runs go.
    session = get_session_factory()()
    try:
        session.add(
            ScheduleFire(
                dag_id=old_ok[0],
                fire_key="retention-blocked-fire",
                kind="cron",
                scheduled_for=utcnow() - timedelta(days=40),
                run_id=None,
                created_at=utcnow() - timedelta(days=40),
            )
        )
        session.commit()
    finally:
        session.close()

    audits_before = _all_audits()
    swept = sweep_retention()

    assert swept["deleted_runs"] == 3
    assert swept["run_history_cutoff"] is not None
    assert swept["xcom_rows"] == 0
    assert swept["log_files"] == 0
    for deleted in (old_ok, old_failed, cancelled):
        assert not _run_exists(deleted[1])
        _assert_run_children_gone(deleted[1])
        assert not attempt_log_file(*deleted).parent.exists()

    for kept in (recent, unfinished, running, queued):
        assert _run_exists(kept[1])
        assert len(_xcom_rows(kept[1])) > 0
        assert attempt_log_file(*kept).exists()
        assert _row_count(RunNodeDep, "run_id", kept[1]) == 1
        assert _row_count(RunInputFile, "run_id", kept[1]) == 1
        assert _row_count(ConnectionSlot, "run_id", kept[1]) == 1
        assert _row_count(XcomModel, "run_id", kept[1]) > 0
        assert _row_count(Attempt, "run_id", kept[1]) > 0

    session = get_session_factory()()
    try:
        keys = set(session.scalars(select(ScheduleFire.fire_key)).all())
    finally:
        session.close()
    assert "retention-blocked-fire" in keys
    assert all(key not in keys for key in (
        f"retention-fire-{old_ok[1]}",
        f"retention-fire-{old_failed[1]}",
        f"retention-fire-{cancelled[1]}",
    ))

    # Audit rows are kept; only the sweep audit is appended.
    audits_after = _all_audits()
    assert len(audits_after) == len(audits_before) + 1
    sweep = _sweep_audits()
    assert len(sweep) == 1
    detail = sweep[0].detail
    assert detail["deleted_runs"] == 3
    assert detail["run_history_cutoff"] is not None
    assert detail["xcom_rows_deleted"] == 0
    assert detail["log_files_deleted"] == 0

    # Idempotent: a second sweep deletes nothing and writes no audit.
    second = sweep_retention()
    assert second["deleted_runs"] == 0
    assert len(_all_audits()) == len(audits_after)


def test_run_history_retention_purges_orphan_unpublished_debug_versions(
    client, monkeypatch
):
    from sqlalchemy import update

    from app.models.dag import Dag
    from app.models.dag_version import DagVersion
    from app.models.run import Run, RunStatus

    _env(monkeypatch, xcom="0", logs="0", runs="30")
    created = client.post("/dags", json={"name": "ret-debug-snapshots", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": _OK})
    assert published.status_code == 201, published.text
    published_version_id = int(published.json()["id"])

    old = utcnow() - timedelta(days=40)
    recent = utcnow() - timedelta(days=1)
    session = get_session_factory()()
    try:
        orphan = DagVersion(
            dag_id=dag_id, version=2, definition=_OK, published=False
        )
        shared = DagVersion(
            dag_id=dag_id, version=3, definition=_OK, published=False
        )
        active = DagVersion(
            dag_id=dag_id, version=4, definition=_OK, published=False
        )
        session.add_all([orphan, shared, active])
        session.flush()
        orphan_id, shared_id, active_id = orphan.id, shared.id, active.id
        session.add_all(
            [
                # Expired try/debug runs whose snapshots become orphaned.
                Run(
                    dag_id=dag_id,
                    dag_version_id=orphan_id,
                    status=RunStatus.SUCCESS,
                    debug=True,
                    dry_run=False,
                    try_node_id="n",
                    started_at=old,
                    finished_at=old,
                ),
                # One expired run plus one live run share a snapshot: keep it.
                Run(
                    dag_id=dag_id,
                    dag_version_id=shared_id,
                    status=RunStatus.SUCCESS,
                    debug=True,
                    dry_run=False,
                    started_at=old,
                    finished_at=old,
                ),
                Run(
                    dag_id=dag_id,
                    dag_version_id=shared_id,
                    status=RunStatus.SUCCESS,
                    debug=True,
                    dry_run=False,
                    started_at=recent,
                    finished_at=recent,
                ),
                # An unpublished snapshot pinned as the active version stays.
                Run(
                    dag_id=dag_id,
                    dag_version_id=active_id,
                    status=RunStatus.SUCCESS,
                    debug=True,
                    dry_run=False,
                    started_at=old,
                    finished_at=old,
                ),
                # A published formal snapshot is never removed by retention.
                Run(
                    dag_id=dag_id,
                    dag_version_id=published_version_id,
                    status=RunStatus.SUCCESS,
                    debug=False,
                    dry_run=False,
                    started_at=old,
                    finished_at=old,
                ),
            ]
        )
        session.execute(
            update(Dag).where(Dag.id == dag_id).values(active_version_id=active_id)
        )
        session.commit()
    finally:
        session.close()

    swept = sweep_retention()

    assert swept["deleted_runs"] == 4
    assert swept["deleted_dag_versions"] == 1
    session = get_session_factory()()
    try:
        remaining_versions = set(
            session.scalars(
                select(DagVersion.id).where(DagVersion.dag_id == dag_id)
            ).all()
        )
        remaining_runs = set(
            session.scalars(select(Run.id).where(Run.dag_id == dag_id)).all()
        )
    finally:
        session.close()
    assert orphan_id not in remaining_versions
    assert remaining_versions == {published_version_id, shared_id, active_id}
    assert len(remaining_runs) == 1
    assert swept["deleted_runs"] + len(remaining_runs) == 5
    sweep = _sweep_audits()
    assert len(sweep) == 1
    assert sweep[0].detail["dag_versions_deleted"] == 1

    # Idempotent: nothing left to delete and no second audit row.
    second = sweep_retention()
    assert second["deleted_runs"] == 0
    assert second["deleted_dag_versions"] == 0
    assert len(_sweep_audits()) == 1


def test_run_history_retention_cutoff_is_strictly_older(client, monkeypatch):
    _env(monkeypatch, xcom="0", logs="0", runs="30")
    moment = utcnow().replace(microsecond=0)
    boundary = _run(client, "ret-boundary", finish="success")
    older = _run(client, "ret-boundary-older", finish="success")
    _set_finished_at(boundary[1], moment - timedelta(days=30))
    _set_finished_at(older[1], moment - timedelta(days=30, seconds=1))

    swept = sweep_retention(now=moment)

    assert swept["deleted_runs"] == 1
    assert _run_exists(boundary[1])
    assert not _run_exists(older[1])


def test_run_history_retention_deletes_in_batches_over_200(client, monkeypatch):
    from app.models.run import Run, RunStatus

    _env(monkeypatch, xcom="0", logs="0", runs="30")
    created = client.post("/dags", json={"name": "ret-batch", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "n",
                        "display_name": "n",
                        "operator": "bash",
                        "config": {"command": "true"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    version_id = version.json()["id"]
    old = utcnow() - timedelta(days=40)
    session = get_session_factory()()
    try:
        session.add_all(
            [
                Run(
                    dag_id=dag_id,
                    dag_version_id=version_id,
                    status=RunStatus.SUCCESS,
                    finished_at=old,
                )
                for _ in range(205)
            ]
        )
        session.commit()
        total = len(session.scalars(select(Run.id).where(Run.dag_id == dag_id)).all())
    finally:
        session.close()
    assert total == 205

    swept = sweep_retention()

    assert swept["deleted_runs"] == 205
    session = get_session_factory()()
    try:
        assert session.scalars(select(Run.id).where(Run.dag_id == dag_id)).all() == []
    finally:
        session.close()


def test_run_history_retention_sweeps_preexisting_legacy_orphan_versions(
    client, monkeypatch
):
    from sqlalchemy import update

    from app.models.dag import Dag
    from app.models.dag_version import DagVersion
    from app.models.run import Run, RunStatus

    _env(monkeypatch, xcom="0", logs="0", runs="30")
    created = client.post("/dags", json={"name": "ret-legacy-versions", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": _OK})
    assert published.status_code == 201, published.text
    published_version_id = int(published.json()["id"])

    old = utcnow() - timedelta(days=40)
    recent = utcnow() - timedelta(days=1)
    session = get_session_factory()()
    try:
        orphan = DagVersion(
            dag_id=dag_id, version=2, definition=_OK, published=False, created_at=old
        )
        recent_orphan = DagVersion(
            dag_id=dag_id, version=3, definition=_OK, published=False, created_at=recent
        )
        referenced = DagVersion(
            dag_id=dag_id, version=4, definition=_OK, published=False, created_at=old
        )
        active = DagVersion(
            dag_id=dag_id, version=5, definition=_OK, published=False, created_at=old
        )
        published_orphan = DagVersion(
            dag_id=dag_id, version=6, definition=_OK, published=True, created_at=old
        )
        session.add_all([orphan, recent_orphan, referenced, active, published_orphan])
        session.flush()
        orphan_id = orphan.id
        recent_id = recent_orphan.id
        referenced_id = referenced.id
        active_id = active.id
        published_orphan_id = published_orphan.id
        # A kept running run still references its old debug snapshot.
        session.add(
            Run(
                dag_id=dag_id,
                dag_version_id=referenced_id,
                status=RunStatus.RUNNING,
                debug=True,
                dry_run=False,
                started_at=old,
            )
        )
        session.execute(
            update(Dag).where(Dag.id == dag_id).values(active_version_id=active_id)
        )
        session.commit()
    finally:
        session.close()

    swept = sweep_retention()

    assert swept["deleted_runs"] == 0
    assert swept["deleted_dag_versions"] == 1
    session = get_session_factory()()
    try:
        remaining_versions = set(
            session.scalars(
                select(DagVersion.id).where(DagVersion.dag_id == dag_id)
            ).all()
        )
    finally:
        session.close()
    assert orphan_id not in remaining_versions
    assert remaining_versions == {
        published_version_id,
        recent_id,
        referenced_id,
        active_id,
        published_orphan_id,
    }
    sweep = _sweep_audits()
    assert len(sweep) == 1
    assert sweep[0].detail["dag_versions_deleted"] == 1
    assert sweep[0].detail["deleted_runs"] == 0

    # Idempotent: nothing left to delete and no second audit row.
    second = sweep_retention()
    assert second["deleted_runs"] == 0
    assert second["deleted_dag_versions"] == 0
    assert len(_sweep_audits()) == 1


def test_run_history_retention_default_zero_keeps_legacy_orphan_versions(
    client, monkeypatch
):
    from app.models.dag_version import DagVersion

    _env(monkeypatch, xcom="0", logs="0", runs="0")
    created = client.post("/dags", json={"name": "ret-legacy-default", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": _OK})
    assert published.status_code == 201, published.text
    old = utcnow() - timedelta(days=40)
    session = get_session_factory()()
    try:
        orphan = DagVersion(
            dag_id=dag_id, version=2, definition=_OK, published=False, created_at=old
        )
        session.add(orphan)
        session.commit()
        orphan_id = orphan.id
    finally:
        session.close()

    swept = sweep_retention()

    assert swept["deleted_dag_versions"] == 0
    assert swept["run_history_cutoff"] is None
    session = get_session_factory()()
    try:
        assert session.get(DagVersion, orphan_id) is not None
    finally:
        session.close()
    assert _sweep_audits() == []


def test_run_history_retention_sweeps_legacy_versions_in_batches(client, monkeypatch):
    from app.models.dag_version import DagVersion

    _env(monkeypatch, xcom="0", logs="0", runs="30")
    created = client.post("/dags", json={"name": "ret-legacy-batch", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": _OK})
    assert published.status_code == 201, published.text
    published_version_id = int(published.json()["id"])
    old = utcnow() - timedelta(days=40)
    session = get_session_factory()()
    try:
        session.add_all(
            [
                DagVersion(
                    dag_id=dag_id,
                    version=2 + index,
                    definition=_OK,
                    published=False,
                    created_at=old,
                )
                for index in range(205)
            ]
        )
        session.commit()
    finally:
        session.close()

    swept = sweep_retention()

    assert swept["deleted_runs"] == 0
    assert swept["deleted_dag_versions"] == 205
    session = get_session_factory()()
    try:
        remaining = session.scalars(
            select(DagVersion.id).where(DagVersion.dag_id == dag_id)
        ).all()
    finally:
        session.close()
    assert list(remaining) == [published_version_id]
    sweep = _sweep_audits()
    assert len(sweep) == 1
    assert sweep[0].detail["dag_versions_deleted"] == 205
    assert sweep_retention()["deleted_dag_versions"] == 0
