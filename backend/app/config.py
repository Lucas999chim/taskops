"""Environment settings.

Authentication is not implemented. LOCAL_ADMIN_USERNAME only records the
locked rule that there is a single local admin besides LDAP users.
Roles stay viewer, operator, developer, and admin.
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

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
    worker_poll_interval_seconds: float = 5
    worker_retry_seconds: float = 5
    log_dir: str = "logs"
    # Fernet key. Empty means the process creates backend/data/credential.key.
    # Operators never read this value.
    credential_key: str = ""
    operator_timeout_seconds: float = 60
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


@lru_cache
def get_settings() -> Settings:
    return Settings()
