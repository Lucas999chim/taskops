"""Production startup fail-fast for SECRET_KEY and wildcard CORS warnings."""

from __future__ import annotations

import asyncio
import logging

import pytest
from fastapi.testclient import TestClient

from app import worker
from app.config import (
    LOCAL_ENVIRONMENTS,
    Settings,
    get_settings,
    validate_secret_key,
)

LONG_SECRET = "9f2c7d4a1b8e6f03c5d2a7b9e4f1c8d6"  # 32 random-looking characters


def test_compose_maps_environment_and_secret_key_to_api_and_worker():
    """The official Compose stack must give both services the same settings."""
    from pathlib import Path

    compose = (
        Path(__file__).resolve().parents[2] / "docker-compose.yml"
    ).read_text(encoding="utf-8")
    for service, next_service in (("api", "worker"), ("worker", "frontend")):
        block = compose.split(f"\n  {service}:", 1)[1].split(
            f"\n  {next_service}:", 1
        )[0]
        environment = block.split("\n    environment:\n", 1)[1].split(
            "\n    volumes:\n", 1
        )[0]
        assert "ENVIRONMENT: ${ENVIRONMENT:-development}" in environment
        assert "SECRET_KEY: ${SECRET_KEY:-dev-secret}" in environment


@pytest.mark.parametrize("environment", sorted(LOCAL_ENVIRONMENTS))
@pytest.mark.parametrize("secret_key", ["", "dev-secret", "change-me", "short"])
def test_local_environments_keep_development_defaults(environment, secret_key):
    settings = Settings(environment=environment, secret_key=secret_key)
    assert settings.is_development_environment() is True
    assert settings.insecure_secret_key() is False
    validate_secret_key(settings)


@pytest.mark.parametrize(
    "environment",
    ["production", "PRODUCTION", " staging ", "prod"],
)
@pytest.mark.parametrize(
    "secret_key",
    ["", "   ", "dev-secret", "DEV-SECRET", "change-me", "Change-Me", "a" * 31],
)
def test_non_development_rejects_insecure_secret_keys(environment, secret_key):
    settings = Settings(environment=environment, secret_key=secret_key)
    assert settings.is_development_environment() is False
    assert settings.insecure_secret_key() is True
    with pytest.raises(RuntimeError, match="SECRET_KEY"):
        validate_secret_key(settings)


def test_non_development_accepts_long_random_secret():
    settings = Settings(environment="production", secret_key=LONG_SECRET)
    assert len(LONG_SECRET) == 32
    assert settings.insecure_secret_key() is False
    validate_secret_key(settings)


async def _enter_lifespan() -> None:
    from app.main import app, lifespan

    async with lifespan(app):
        return None


def test_api_lifespan_fails_fast_for_insecure_production_secret(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("SECRET_KEY", "change-me")
    get_settings.cache_clear()
    try:
        with pytest.raises(RuntimeError, match="SECRET_KEY"):
            asyncio.run(_enter_lifespan())
    finally:
        get_settings.cache_clear()


def test_worker_entrypoints_fail_fast_for_insecure_production_secret(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("SECRET_KEY", "dev-secret")
    get_settings.cache_clear()
    try:
        with pytest.raises(RuntimeError, match="SECRET_KEY"):
            worker.run_loop()
        with pytest.raises(RuntimeError, match="SECRET_KEY"):
            worker.main(["--once"])
        with pytest.raises(RuntimeError, match="SECRET_KEY"):
            worker.main(["--sweep-retention"])
        with pytest.raises(RuntimeError, match="SECRET_KEY"):
            worker.main([])
    finally:
        get_settings.cache_clear()


def test_api_starts_with_long_secret_in_production(client, monkeypatch):
    from app.main import app

    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("SECRET_KEY", LONG_SECRET)
    monkeypatch.setenv("CORS_ORIGINS", "https://orchestrator.example.com")
    get_settings.cache_clear()
    try:
        with TestClient(app) as production_client:
            assert production_client.get("/health").status_code == 200
    finally:
        get_settings.cache_clear()


def test_production_startup_warns_for_wildcard_cors(client, monkeypatch, caplog):
    from app.main import app

    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("SECRET_KEY", LONG_SECRET)
    monkeypatch.setenv("CORS_ORIGINS", "*")
    get_settings.cache_clear()
    try:
        with caplog.at_level(logging.WARNING):
            with TestClient(app) as production_client:
                assert production_client.get("/health").status_code == 200
    finally:
        get_settings.cache_clear()
    assert any(
        "CORS_ORIGINS" in record.getMessage() and "*" in record.getMessage()
        for record in caplog.records
    )
