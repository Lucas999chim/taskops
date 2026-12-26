"""Public environment badge and custom brand icon for the TaskOps UI.

The response carries display metadata only: a short label and one of four
palette tones. It never includes secrets, hostnames, internal versions, or
the raw ENVIRONMENT value.
"""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_db
from app.services.brand_icon import brand_icon, brand_icon_version
from app.services.system_settings import (
    DEFAULT_WORKSPACE_NAME,
    DEFAULT_WORKSPACE_TAGLINE,
    appearance_settings,
)

router = APIRouter()

EnvBannerTone = Literal["red", "amber", "blue", "neutral"]


class SystemEnvResponse(BaseModel):
    environment_label: str
    environment_tone: EnvBannerTone
    brand_icon_version: str | None = None
    workspace_name: str = DEFAULT_WORKSPACE_NAME
    workspace_tagline: str = DEFAULT_WORKSPACE_TAGLINE


@router.get(
    "/system/env",
    response_model=SystemEnvResponse,
    summary="Public environment display badge and workspace appearance",
)
def system_env(
    response: Response, session: Session = Depends(get_db)
) -> SystemEnvResponse:
    response.headers["Cache-Control"] = "no-store"
    payload = get_settings().env_banner()
    appearance = appearance_settings(session)
    return SystemEnvResponse.model_validate(
        {
            **payload,
            "brand_icon_version": brand_icon_version(session),
            **appearance,
        }
    )


@router.head(
    "/system/env",
    include_in_schema=False,
)
def system_env_head() -> Response:
    """Public HEAD probe used by the BFF without transferring the badge body."""
    return Response(status_code=200, headers={"Cache-Control": "no-store"})


def _brand_icon_response(session: Session, *, include_body: bool) -> Response:
    icon = brand_icon(session)
    if icon is None:
        raise HTTPException(status_code=404, detail="brand icon not found")
    headers = {
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
    }
    return Response(
        content=icon.data if include_body else None,
        media_type=icon.content_type,
        headers=headers,
    )


@router.get(
    "/system/brand-icon",
    summary="Public custom brand icon",
    responses={
        200: {
            "description": "Raw raster icon bytes",
            "content": {
                "image/png": {},
                "image/webp": {},
                "image/jpeg": {},
                "image/x-icon": {},
            },
        },
        404: {"description": "No custom brand icon is configured"},
    },
)
def system_brand_icon(session: Session = Depends(get_db)) -> Response:
    return _brand_icon_response(session, include_body=True)


@router.head(
    "/system/brand-icon",
    include_in_schema=False,
)
def system_brand_icon_head(session: Session = Depends(get_db)) -> Response:
    return _brand_icon_response(session, include_body=False)
