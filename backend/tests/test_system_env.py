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
        ("production", {"environment_label": "PROD", "environment_tone": "red"}),
        ("PROD", {"environment_label": "PROD", "environment_tone": "red"}),
        (" prod ", {"environment_label": "PROD", "environment_tone": "red"}),
        ("uat", {"environment_label": "UAT", "environment_tone": "amber"}),
        ("UAT", {"environment_label": "UAT", "environment_tone": "amber"}),
        ("staging", {"environment_label": "STAGING", "environment_tone": "amber"}),
        ("stage", {"environment_label": "UAT", "environment_tone": "amber"}),
        ("preprod", {"environment_label": "UAT", "environment_tone": "amber"}),
        ("development", {"environment_label": "DEV", "environment_tone": "neutral"}),
        ("dev", {"environment_label": "DEV", "environment_tone": "neutral"}),
        ("local", {"environment_label": "DEV", "environment_tone": "neutral"}),
        ("test", {"environment_label": "DEV", "environment_tone": "neutral"}),
        ("ci", {"environment_label": "DEV", "environment_tone": "neutral"}),
        ("qa", {"environment_label": "QA", "environment_tone": "neutral"}),
        ("", {"environment_label": "DEV", "environment_tone": "neutral"}),
    ],
)
def test_badge_is_inferred_from_environment(environment: str, expected: dict[str, str]) -> None:
    assert resolve_env_banner(environment) == expected


def test_label_and_tone_overrides_win_over_inferred_defaults() -> None:
    assert resolve_env_banner("production", "STAGING-EU", "blue") == {
        "environment_label": "STAGING-EU",
        "environment_tone": "blue",
    }
    # A label-only override keeps the inferred tone; a tone-only override
    # keeps the inferred label. Case and surrounding spaces are ignored.
    assert resolve_env_banner("production", "  UAT  ") == {
        "environment_label": "UAT",
        "environment_tone": "red",
    }
    assert resolve_env_banner("development", "", " AMBER ") == {
        "environment_label": "DEV",
        "environment_tone": "amber",
    }
    assert resolve_env_banner("development", "   ", "") == {
        "environment_label": "DEV",
        "environment_tone": "neutral",
    }


def test_invalid_tone_falls_back_and_label_text_is_sanitized_and_bounded() -> None:
    assert resolve_env_banner("production", "Canary", "purple") == {
        "environment_label": "Canary",
        "environment_tone": "red",
    }
    assert resolve_env_banner("development", "Canary", "purple") == {
        "environment_label": "Canary",
        "environment_tone": "neutral",
    }
    assert resolve_env_banner("uat", "  UAT\n\tEU  ", "amber") == {
        "environment_label": "UAT EU",
        "environment_tone": "amber",
    }
    bounded = resolve_env_banner("production", "X" * 80, "red")
    assert bounded["environment_label"] == "X" * ENV_BANNER_LABEL_MAX_LENGTH
    assert len(bounded["environment_label"]) <= ENV_BANNER_LABEL_MAX_LENGTH


def test_settings_default_to_inferred_badge_and_read_env_overrides(monkeypatch) -> None:
    for name in ("ENVIRONMENT", "ENV_BANNER_LABEL", "ENV_BANNER_TONE"):
        monkeypatch.delenv(name, raising=False)
    defaults = Settings(_env_file=None)
    assert defaults.env_banner_label == ""
    assert defaults.env_banner_tone == ""
    assert defaults.env_banner() == {"environment_label": "DEV", "environment_tone": "neutral"}

    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("ENV_BANNER_LABEL", "PROD-EU")
    monkeypatch.setenv("ENV_BANNER_TONE", "blue")
    settings = Settings(_env_file=None)
    assert settings.env_banner_label == "PROD-EU"
    assert settings.env_banner_tone == "blue"
    assert settings.env_banner() == {"environment_label": "PROD-EU", "environment_tone": "blue"}


@pytest.mark.parametrize(
    ("environment", "expected"),
    [
        ("production", {"environment_label": "PROD", "environment_tone": "red"}),
        ("uat", {"environment_label": "UAT", "environment_tone": "amber"}),
        ("development", {"environment_label": "DEV", "environment_tone": "neutral"}),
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
    assert response.json() == {
        **expected,
        "brand_icon_version": None,
        "workspace_name": "TaskOps",
        "workspace_tagline": "Task control plane",
    }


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
    assert body == {
        "environment_label": "PROD EU",
        "environment_tone": "blue",
        "brand_icon_version": None,
        "workspace_name": "TaskOps",
        "workspace_tagline": "Task control plane",
    }
    assert set(body) == {
        "environment_label",
        "environment_tone",
        "brand_icon_version",
        "workspace_name",
        "workspace_tagline",
    }
    assert body["environment_tone"] in ENV_BANNER_TONES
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
    assert response.json() == {
        "environment_label": "UAT",
        "environment_tone": "amber",
        "brand_icon_version": None,
        "workspace_name": "TaskOps",
        "workspace_tagline": "Task control plane",
    }


def test_endpoint_supports_public_head_probe(client) -> None:
    client.headers.pop("Authorization", None)
    response = client.head("/system/env")
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    assert response.content == b""


def test_admin_updates_appearance_settings_and_system_env_reflects_immediately(client) -> None:
    from tests.rbac_helpers import create_local_user, login

    updated = client.patch(
        "/admin/settings/appearance",
        json={
            "workspace_name": "  Acme\n\tOps  ",
            "workspace_tagline": "  Internal\tautomation hub  ",
        },
    )
    assert updated.status_code == 200, updated.text
    assert updated.json() == {
        "workspace_name": "Acme Ops",
        "workspace_tagline": "Internal automation hub",
    }

    # Public /system/env returns sanitized values immediately without auth.
    auth = client.headers.pop("Authorization", None)
    env = client.get("/system/env")
    assert env.status_code == 200
    assert env.json()["workspace_name"] == "Acme Ops"
    assert env.json()["workspace_tagline"] == "Internal automation hub"
    if auth:
        client.headers["Authorization"] = auth

    # Audited.
    audits = client.get("/audits", params={"action": "appearance_updated"}).json()
    assert audits["total"] == 1
    assert audits["items"][0]["detail"]["to"]["workspace_name"] == "Acme Ops"

    # Validation limits.
    assert (
        client.patch("/admin/settings/appearance", json={"workspace_name": "   "}).status_code
        == 422
    )
    assert (
        client.patch(
            "/admin/settings/appearance", json={"workspace_name": "A" * 41}
        ).status_code
        == 422
    )
    assert (
        client.patch(
            "/admin/settings/appearance", json={"workspace_tagline": "T" * 81}
        ).status_code
        == 422
    )
    assert (
        client.patch(
            "/admin/settings/appearance", json={"unknown_field": "x"}
        ).status_code
        == 422
    )

    # Empty tagline is permitted and persists cleanly.
    cleared = client.patch(
        "/admin/settings/appearance", json={"workspace_tagline": "   "}
    )
    assert cleared.status_code == 200
    assert cleared.json() == {"workspace_name": "Acme Ops", "workspace_tagline": ""}

    # Non-admin users are forbidden.
    create_local_user(client, "non-admin-appearance")
    user_headers = login(client, "non-admin-appearance")
    assert (
        client.patch(
            "/admin/settings/appearance",
            json={"workspace_name": "Nope"},
            headers=user_headers,
        ).status_code
        == 403
    )
