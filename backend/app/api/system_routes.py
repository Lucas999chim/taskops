"""Public environment identification badge for the TaskOps UI.

The response carries display metadata only: a short label and one of four
palette tones. It never includes secrets, hostnames, internal versions, or
the raw ENVIRONMENT value.
"""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Response
from pydantic import BaseModel

from app.config import get_settings

router = APIRouter()

EnvBannerTone = Literal["red", "amber", "blue", "neutral"]


class SystemEnvResponse(BaseModel):
    environment_label: str
    environment_tone: EnvBannerTone


@router.get(
    "/system/env",
    response_model=SystemEnvResponse,
    summary="Public environment display badge",
)
def system_env(response: Response) -> SystemEnvResponse:
    response.headers["Cache-Control"] = "no-store"
    return SystemEnvResponse.model_validate(get_settings().env_banner())


@router.head(
    "/system/env",
    include_in_schema=False,
)
def system_env_head() -> Response:
    """Public HEAD probe used by the BFF without transferring the badge body."""
    return Response(status_code=200, headers={"Cache-Control": "no-store"})
