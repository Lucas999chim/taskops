"""Environment settings.

Roles stay viewer, operator, developer, and admin. LOCAL_ADMIN_USERNAME is
the single local emergency admin and is not a fifth role.
"""

from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_ROOT = Path(__file__).resolve().parents[1]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(BACKEND_ROOT / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    database_url: str = "sqlite:///./data/task_orchestrator.db"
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
    # When true, the first stale timeout puts that run back on the queue once.
    # The next stale timeout marks it failed. When false, the first timeout fails it.
    worker_stale_requeue: bool = True
    log_dir: str = "logs"
    # Fernet key. Empty means the process creates backend/data/credential.key.
    # Operators never read this value.
    credential_key: str = ""
    operator_timeout_seconds: float = 60
    operator_timeout_max_seconds: float = Field(default=3600, gt=0)
    operator_rlimit_as_bytes: int = Field(default=1073741824, gt=0)
    operator_rlimit_nproc: int = Field(default=64, gt=0)
    operator_rlimit_nofile: int = Field(default=256, gt=0)
    operator_rlimit_fsize_bytes: int = Field(default=33554432, gt=0)
    operator_log_max_bytes: int = Field(default=10485760, gt=0)
    operator_workdir_root: str = Field(default="data/work", min_length=1)
    # Seats per Data Source or Host when its max_concurrency is unset.
    connection_max_concurrency_default: int = 10
    # Signs session token hashes. Change this outside local development.
    secret_key: str = "dev-secret"
    # Exactly one local emergency admin. The password is hashed on first boot.
    local_admin_username: str = "admin"
    local_admin_password: str = ""
    # Empty LDAP_URL disables directory login. Group values must match
    # RoleMapping.ldap_group exactly. Unmapped groups are denied.
    ldap_url: str = ""
    ldap_base_dn: str = ""
    ldap_user_dn_template: str = "uid={username},{base}"
    ldap_group_attribute: str = "memberOf"
    ldap_bind_dn: str = ""
    ldap_bind_password: str = ""

    def cors_origin_list(self) -> list[str]:
        return [item.strip() for item in self.cors_origins.split(",") if item.strip()]

    def sqlalchemy_url(self) -> str:
        marker = "sqlite:///./"
        if self.database_url.startswith(marker):
            relative = self.database_url[len(marker) :]
            absolute = (BACKEND_ROOT / relative).resolve()
            return "sqlite:///" + absolute.as_posix()
        return self.database_url

    def operator_workdir_path(self) -> Path:
        """The real path of the workdir root. Callers create it."""
        root = Path(self.operator_workdir_root)
        if not root.is_absolute():
            root = BACKEND_ROOT / root
        return Path(os.path.realpath(root))


@lru_cache
def get_settings() -> Settings:
    return Settings()
