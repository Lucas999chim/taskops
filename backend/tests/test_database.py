"""Database engine configuration tests."""

from __future__ import annotations

from sqlalchemy import create_engine as real_create_engine

from app import database


def test_get_engine_enables_pool_pre_ping(monkeypatch) -> None:
    captured: list[dict] = []

    def spy_create_engine(url, **kwargs):
        captured.append(kwargs)
        return real_create_engine(url, **kwargs)

    monkeypatch.setattr(database, "create_engine", spy_create_engine)
    database.reset_engine()
    try:
        engine = database.get_engine()
        assert len(captured) == 1
        assert captured[0]["pool_pre_ping"] is True
        assert getattr(engine.pool, "_pre_ping", None) is True
    finally:
        database.reset_engine()
