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


def test_run_loop_warns_only_in_legacy_sequential_mode(monkeypatch, caplog):
    import logging

    class _FakePool:
        def __init__(self, should_stop=None):
            self.slots = 4

        def close(self, grace):
            return True

    def _run_once(enabled: bool):
        caplog.clear()
        settings = SimpleNamespace(
            node_level_concurrency_enabled=enabled,
            worker_poll_interval_seconds=0.01,
            worker_retry_seconds=0.01,
            worker_stale_timeout_seconds=60,
            worker_heartbeat_interval_seconds=10,
            worker_shutdown_grace_seconds=1,
        )
        monkeypatch.setattr(worker, "get_settings", lambda: settings)
        monkeypatch.setattr(worker, "validate_secret_key", lambda _s: None)
        monkeypatch.setattr(worker, "log_insecure_cors_warning", lambda _s: None)
        monkeypatch.setattr(worker, "NodeSlotPool", _FakePool)
        monkeypatch.setattr(worker, "init_db", lambda: None)
        monkeypatch.setattr(worker, "_record_worker_heartbeat", lambda _p: None)
        monkeypatch.setattr(worker, "sweep_retention_logged", dict)
        monkeypatch.setattr(worker, "record_worker_heartbeat", lambda *a, **k: None)

        def _stop_after_one(_pool):
            worker._stop_event.set()

        monkeypatch.setattr(worker, "poll_once", _stop_after_one)
        try:
            with caplog.at_level(logging.WARNING, logger="task_orchestrator.worker"):
                worker.run_loop()
        finally:
            worker._stop_event.clear()
        return [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]

    legacy_warnings = _run_once(False)
    assert any(
        "NODE_LEVEL_CONCURRENCY=0" in m and "external_task_sensor" in m
        for m in legacy_warnings
    )

    node_warnings = _run_once(True)
    assert not any("NODE_LEVEL_CONCURRENCY=0" in m for m in node_warnings)
