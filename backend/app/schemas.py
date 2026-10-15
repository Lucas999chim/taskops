"""Request bodies for the run slice."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator

from app.models.dag import DEFAULT_CONCURRENCY, DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM
from app.models.run import CLEAR_CASCADE_DEFAULT
from app.services.jdbc_url import require_jdbc_url


class DagCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    description: str | None = None
    concurrency: int = Field(default=DEFAULT_CONCURRENCY, ge=1)
    pass_output_to_downstream: bool = DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM


class DagUpdate(BaseModel):
    concurrency: int = Field(ge=1)


class DagVersionCreate(BaseModel):
    definition: dict = Field(default_factory=lambda: {"nodes": [], "edges": []})


class DebugCreate(BaseModel):
    definition: dict | None = None
    dag_version_id: int | None = Field(default=None, ge=1)


class DryRunCreate(DebugCreate):
    """Same version choice as debug: canvas, a version id, or the latest published."""


class TryRunCreate(BaseModel):
    node_id: str = Field(min_length=1, max_length=255)
    definition: dict | None = None
    dag_version_id: int | None = Field(default=None, ge=1)


class ScheduleWrite(BaseModel):
    enabled: bool = False
    cron: str | None = Field(default=None, max_length=128)
    daily_time: str | None = Field(default=None, max_length=8)
    timezone: str | None = Field(default=None, max_length=64)


class TriggerCreate(BaseModel):
    # Ignored. The stored actor is the logged-in user.
    triggered_by: str | None = Field(default=None, max_length=255)
    dag_version_id: int | None = Field(default=None, ge=1)

    @field_validator("triggered_by")
    @classmethod
    def strip_actor(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = value.strip()
        return stripped or None


class CompleteCreate(BaseModel):
    status: Literal["success", "failed"]


class DataSourceCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    jdbc_url: str = Field(min_length=1, max_length=1024)
    driver: str | None = Field(default=None, max_length=255)
    username: str | None = Field(default=None, max_length=255)
    # Accepted on write, encrypted before insert, never returned.
    password: str | None = Field(default=None, max_length=1024)

    @field_validator("jdbc_url")
    @classmethod
    def check_jdbc_url(cls, value: str) -> str:
        return require_jdbc_url(value)


class HostCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    hostname: str = Field(min_length=1, max_length=255)
    port: int = Field(default=22, ge=1, le=65535)
    username: str | None = Field(default=None, max_length=255)
    # Accepted on write, encrypted before insert, never returned.
    password: str | None = Field(default=None, max_length=8192)
    private_key: str | None = Field(default=None, max_length=65536)


class LoginCreate(BaseModel):
    username: str = Field(min_length=1, max_length=255)
    password: str = Field(min_length=1, max_length=1024)


class RoleMappingCreate(BaseModel):
    ldap_group: str = Field(min_length=1, max_length=512)
    role: Literal["viewer", "operator", "developer", "admin"]


class AuditPurgeCreate(BaseModel):
    # Rows with created_at strictly earlier than this instant are removed.
    before: datetime


class ClearCreate(BaseModel):
    confirm_text: str
    cascade: bool = CLEAR_CASCADE_DEFAULT
    node_id: str | None = None
    actor: str = Field(default="developer", min_length=1, max_length=255)

    @field_validator("actor")
    @classmethod
    def strip_actor(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("actor is required")
        return stripped
