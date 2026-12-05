"""Environment settings.

Roles stay viewer, operator, developer, and admin. LOCAL_ADMIN_USERNAME is
the single local emergency admin and is not a fifth role.
"""

from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_ROOT = Path(__file__).resolve().parents[1]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(BACKEND_ROOT / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    database_url: str = (
        "postgresql+psycopg://orchestrator:change-me@127.0.0.1:5432/orchestrator"
    )
    api_host: str = "0.0.0.0"
    api_port: int = 8765
    cors_origins: str = "http://127.0.0.1:43123,http://localhost:43123"
    # ARCHITECTURE-LOCK requires a 1–2s poll. 2s is the concrete default:
    # a whole number of seconds, and still well under the heartbeat interval.
    worker_poll_interval_seconds: float = 2
    worker_retry_seconds: float = 5
    # How often a live worker refreshes heartbeat_at while it executes a run.
    # Keep this shorter than worker_stale_timeout_seconds.
    worker_heartbeat_interval_seconds: float = 5
    # A running run with no heartbeat, or an older heartbeat, is stale.
    worker_stale_timeout_seconds: float = 60
    log_dir: str = "logs"
    # Retention for finished runs only (success, failed, cancelled). Days,
    # default 30; 0 keeps that side forever. The worker sweeps once at
    # startup and at most once an hour after that.
    attempt_xcom_retention_days: int = Field(default=30, ge=0)
    attempt_log_retention_days: int = Field(default=30, ge=0)
    # Fernet key. Empty means the process creates backend/data/credential.key.
    # Operators never read this value.
    credential_key: str = ""
    # Legacy fallback deadline in all modes. 0 means no deadline: an operator
    # runs until it finishes or its node s…