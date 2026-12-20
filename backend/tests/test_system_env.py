"""Public GET /system/env: environment badge inference and safe response."""

from __future__ import annotations

import socket

import pytest

from app.config import (
    ENV_BANNER_LABEL_MAX_LENGTH,
    ENV_BANNER_TONES,
    Settings,
    get_settings,
    resolve_env_banner,
)


@pytest.fixture()
def env_override(monkeypatch):
    """Apply ENVIRONMENT / ENV_BANNER_* values and refresh cached settings."""

    def apply(**values: str) -> None:
        for key, value in values.items():
            monkeypatch.setenv(key, value)
        get_settings.cache_clear()

    yield apply
    get_settings.cache_clear()


@pytest.mark.parametrize(
    ("environment", "expected"),
    [
        ("production", {"label": "PROD", "tone": "red"}),
        ("PROD", {"label": "PROD", "tone": "red"}),
        (" prod ", {"label": "PROD", "tone": "red"}),
        ("uat", {"label": "UAT", "tone": "amber"}),
        ("UAT", {"label": "UAT", "tone": "amber"}),
        ("staging", {"label": "STAGING", "tone": "amber"}),
        ("stage", {"label": "UAT", "tone": "amber"}),
        ("preprod", {"label": "UAT", "tone": "amber"}),
        ("development", {"label": "DEV", "tone": "neutral"}),
        ("dev", {"label": "DEV", "tone": "neutral"}),
        ("local", {"label": "DEV", "tone": "neutral"}),
        ("test", {"label": "DEV", "tone": "neutral"}),
        ("ci", {"label": "DEV", "tone": "neutral"}),
        ("qa", {"label": "QA", "tone": "neutral"}),
        ("", {"label": "DEV", "tone": "neutral"}),
    ],
)
def test_badge_is_inferred_from_environment(environment: str, expected: dict[str, str]) -> None:
    assert resolve_env_banner(environment) == expected


def test_label_and_tone_overrides_win_over_inferred_defaults() -> None:
    assert resolve_env_banner("production", "STAGING-EU", "blue") == {
        "label": "STAGING-EU",
        "tone": "blue",
    }
    # A label-only override keeps the inferred tone; a tone-only override
    # keeps the inferred label. Case and surrounding spaces are ignored.
    assert resolve_env_banner("production", "  UAT  ") == {
        "label": "UAT",
        "tone": "red",
    }
    assert resolve_env_banner("development", "", " AMBER ") == {
        "label": "DEV",
        "tone": "amber",
    }
    assert resolve_env_banner("development", "   ", "") == {
        "label": "DEV",
        "tone": "neutral",
    }


def test_invalid_tone_falls_back_and_label_text_is_sanitized_and_bounded() -> None:
    assert resolve_env_banner("production", "Canary", "purple") == {
        "label": "Canary",
        "tone": "red",
    }
    assert resolve_env_banner("development", "Canary", "purple") == {
        "label": "Canary",
        "tone": "neutral",
    }
    assert resolve_env_banner("uat", "  UAT\n\tEU  ", "amber") == {
        "label": "UAT EU",
        "tone": "amber",
    }
    bounded = resolve_env_banner("production", "X" * 80, "red")
    assert bounded["label"] == "X" * ENV_BANNER_LABEL_MAX_LENGTH
    assert len(bounded["label"]) <= ENV_BANNER_LABEL_MAX_LENGTH


def test_settings_default_to_inferred_badge_and_read_env_overrides(monkeypatch) -> None:
    for name in ("ENVIRONMENT", "ENV_BANNER_LABEL", "ENV_BANNER_TONE"):
        monkeypatch.delenv(name, raising=False)
    defaults = Settings(_env_file=None)
    assert defaults.env_banner_label == ""
    assert defaults.env_banner_tone == ""
    assert defaults.env_banner() == {"label": "DEV", "tone": "neutral"}

    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("ENV_BANNER_LABEL", "PROD-EU")
    monkeypatch.setenv("ENV_BANNER_TONE", "blue")
    settings = Settings(_env_file=None)
    assert settings.env_banner_label == "PROD-EU"
    assert settings.env_banner_tone == "blue"
    assert settings.env_banner() == {"label": "PROD-EU", "tone": "blue"}


@pytest.mark.parametrize(
    ("environment", "expected"),
    [
        ("production", {"label": "PROD", "tone": "red"}),
        ("uat", {"label": "UAT", "tone": "amber"}),
        ("development", {"label": "DEV", "tone": "neutral"}),
    ],
)
def test_endpoint_returns_inferred_badge_without_authentication(
    client,
    env_override,
    environment: str,
    expected: dict[str, str],
) -> None:
    env_override(
        ENVIRONMENT=environment,
        ENV_BANNER_LABEL="",
        ENV_BANNER_TONE="",
    )
    client.headers.pop("Authorization", None)
    response = client.get("/system/env")
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == expected


def test_endpoint_honours_custom_badge_and_exposes_only_safe_metadata(
    client,
    env_override,
    monkeypatch,
) -> None:
    hostname = socket.gethostname()
    monkeypatch.setenv("SECRET_KEY", "super-secret-signing-key-material-9f3a")
    monkeypatch.setenv("METRICS_AUTH_TOKEN", "metrics-secret-token-7d2e")
    monkeypatch.setenv("LOCAL_ADMIN_PASSWORD", "local-admin-password-5c1b")
    env_override(
        ENVIRONMENT="production",
        ENV_BANNER_LABEL="  PROD\nEU  ",
        ENV_BANNER_TONE="blue",
    )
    client.headers.pop("Authorization", None)
    response = client.get("/system/env")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body == {"label": "PROD EU", "tone": "blue"}
    assert set(body) == {"label", "tone"}
    assert body["tone"] in ENV_BANNER_TONES
    serialized = response.text
    for sensitive in (
        "super-secret-signing-key-material-9f3a",
        "metrics-secret-token-7d2e",
        "local-admin-password-5c1b",
        "postgresql",
        "local-admin",
        hostname,
        "production",
    ):
        assert sensitive not in serialized


def test_endpoint_falls_back_to_inferred_tone_for_unknown_override(
    client,
    env_override,
) -> None:
    env_override(
        ENVIRONMENT="uat",
        ENV_BANNER_LABEL="",
        ENV_BANNER_TONE="purple",
    )
    client.headers.pop("Authorization", None)
    response = client.get("/system/env")
    assert response.status_code == 200, response.text
    assert response.json() == {"label": "UAT", "tone": "amber"}
