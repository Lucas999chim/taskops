"""Request bodies for the run slice."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, field_validator

from app.models.dag import DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM


class DagCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    description: str | None = None
    single_run: bool = False
    pass_output_to_downstream: bool = DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM


class DagVersionCreate(BaseModel):
    definition: dict = Field(default_factory=lambda: {"nodes": [], "edges": []})


class TriggerCreate(BaseModel):
    # Caller label when the body omits one. This is not a RoleName assignment.
    triggered_by: str = Field(default="developer", min_length=1, max_length=255)

    @field_validator("triggered_by")
    @classmethod
    def strip_actor(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("triggered_by is required")
        return stripped


class CompleteCreate(BaseModel):
    status: Literal["success", "failed"]
