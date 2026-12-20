"""Shipped defaults for the node-level concurrency flag.

RFC-1 PR #3 flips ``NODE_LEVEL_CONCURRENCY`` to 1 so a fresh deployment gets
node mode out of the box. Zero stays supported as the emergency rollback to
the legacy sequential executor.
"""

from __future__ import annotations

from app.config import Settings


def test_node_level_concurrency_defaults_to_one(monkeypatch):
    monkeypatch.delenv("NODE_LEVEL_CONCURRENCY", raising=False)
    settings = Settings(_env_file=None)
    assert settings.node_level_concurrency == 1
    assert settings.node_level_concurrency_enabled is True


def test_node_level_concurrency_zero_rolls_back(monkeypatch):
    monkeypatch.setenv("NODE_LEVEL_CONCURRENCY", "0")
    settings = Settings(_env_file=None)
    assert settings.node_level_concurrency == 0
    assert settings.node_level_concurrency_enabled is False


def test_run_history_retention_defaults_to_zero(monkeypatch):
    monkeypatch.delenv("RUN_HISTORY_RETENTION_DAYS", raising=False)
    settings = Settings(_env_file=None)
    assert settings.run_history_retention_days == 0


def test_run_history_retention_rejects_negative_days(monkeypatch):
    from pydantic import ValidationError

    monkeypatch.setenv("RUN_HISTORY_RETENTION_DAYS", "-1")
    try:
        Settings(_env_file=None)
    except ValidationError:
        return
    raise AssertionError("RUN_HISTORY_RETENTION_DAYS=-1 must be rejected")
