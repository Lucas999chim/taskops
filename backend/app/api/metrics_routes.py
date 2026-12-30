"""Prometheus operational metrics endpoint with strict bearer-token auth.

Authentication is never skipped:

1. A configured ``METRICS_AUTH_TOKEN`` accepts a matching ``Authorization:
   Bearer <token>`` header, compared in constant time.
2. Otherwise the bearer token is authenticated as a normal session or
   service-account token. Only a Global Admin session or an authorized
   service account may scrape; other signed-in users receive 403.
"""

from __future__ import annotations

import hmac

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response

from app.api.deps import bearer_token
from app.config import get_settings
from app.database import get_session_factory
from app.services.access import is_global_admin, is_service_account
from app.services.auth import SessionDenied, authenticate_token
from app.services.metrics import (
    PROMETHEUS_CONTENT_TYPE,
    collect_metrics,
    render_prometheus,
)

router = APIRouter()

_UNAUTHORIZED_HEADERS = {"WWW-Authenticate": "Bearer"}


def _static_metrics_token_matches(token: str | None) -> bool:
    configured = get_settings().metrics_auth_token
    if not configured or token is None:
        return False
    return hmac.compare_digest(token.encode("utf-8"), configured.encode("utf-8"))


def _authenticate_metrics_request(request: Request):
    """Allow the static metrics token, a Global Admin, or a service account."""
    token = bearer_token(request)
    if _static_metrics_token_matches(token):
        return None
    if token is None:
        raise HTTPException(
            status_code=401,
            detail="not authenticated",
            headers=_UNAUTHORIZED_HEADERS,
        )
    session = get_session_factory()()
    try:
        try:
            actor = authenticate_token(session, token)
        except SessionDenied as exc:
            raise HTTPException(
                status_code=401,
                detail=exc.reason.value,
                headers=_UNAUTHORIZED_HEADERS,
            ) from None
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()
    if not (is_global_admin(actor) or is_service_account(actor)):
        raise HTTPException(status_code=403, detail="forbidden")
    return actor


@router.get("/metrics", summary="Prometheus operational metrics")
def metrics(request: Request) -> Response:
    actor = _authenticate_metrics_request(request)
    if actor is not None:
        request.state.actor = actor
    body = render_prometheus(collect_metrics())
    return Response(
        content=body,
        media_type=PROMETHEUS_CONTENT_TYPE,
        headers={"Cache-Control": "no-store"},
    )
