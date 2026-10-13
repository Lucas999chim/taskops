"""Environment settings.

Authentication is not implemented. The product role is fixed as developer.
``local_admin_username`` is unused configuration from the scaffold.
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
    # 未使用。本产品方向角色固定为 developer，不实现 LDAP 登录。
    local_admin_username: str = "admin"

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
