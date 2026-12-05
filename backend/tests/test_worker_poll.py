from types import SimpleNamespace

from app import worker


def test_poll_once_does_not_run_schema_migrations(monkeypatch):
    """The worker poll must never take DDL locks on every tick.

    ``init_db`` used to run on each two-second poll. Its ALTER TABLE /
    CREATE INDEX statements take AccessExclusiveLock on ``runs`` and
    ``attempts``, which deadlocked API trigger inserts under load (main CI
    run 47530457026). Schema work belongs to startup only.
    """

    def forbidden() -> None:
        raise AssertionError("poll_once must not run init_db")

    monkeypatch.setattr(worker, "init_db", forbidden)
    monkeypatch.setattr(
        worker,
        "get_settings",
        lambda: SimpleNamespace(node_level_concurrency_enabled=False),
    )
    monkeypatch.setattr(worker, "tick_schedules", lambda: None)
    monkeypatch.setattr(worker, "node_mode_work_pending", lambda: False)
    monkeypatch.setattr(worker, "recover_stale_runs", lambda: None)
    monkeypatch.setattr(worker, "sweep_idle_run_directories", lambda: None)
    monkeypatch.setattr(worker, "claim_next_job", lambda: None)

    assert worker.poll_once() is None


def test_sweep_retention_does_not_run_schema_migrations(monkeypatch):
    def forbidden() -> None:
        raise AssertionError("sweep_retention_logged must not run init_db")

    monkeypatch.setattr(worker, "init_db", forbidden)
    monkeypatch.setattr(worker, "sweep_retention", lambda: {"xcom_rows": 0, "log_files": 0})

    assert worker.sweep_retention_logged() == {"xcom_rows": 0, "log_files": 0}
