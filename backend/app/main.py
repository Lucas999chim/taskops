"""FastAPI app: health check plus the run trigger slice."""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.auth_routes import router as auth_router
from app.api.integration_docs import mount_integration_docs
from app.api.routes import router
from app.config import get_settings
from app.database import init_db
from app.services.access import AccessDenied, bootstrap_rbac
from app.services.auth import bootstrap_local_admin
from app.services.heartbeat import recover_stale_runs
from app.services.session_retention import maybe_purge_expired_sessions

logger = logging.getLogger("task_orchestrator.api")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    bootstrap_local_admin()
    bootstrap_rbac()
    try:
        maybe_purge_expired_sessions()
    except Exception:
        logger.exception("session purge failed")
    recover_stale_runs(actor="api")
    yield


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title="task-orchestrator",
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list(),
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.exception_handler(AccessDenied)
    async def access_denied_handler(_request: Request, exc: AccessDenied):
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})

    app.include_router(auth_router)
    app.include_router(router)
    mount_integration_docs(app)
    return app


app = create_app()
