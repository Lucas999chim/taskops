"""FastAPI app: health check plus the run trigger slice."""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from urllib.parse import quote

from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import text
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.api.auth_routes import router as auth_router
from app.api.integration_docs import mount_integration_docs
from app.api.metrics_routes import router as metrics_router
from app.api.routes import router
from app.api.system_routes import router as system_router
from app.config import (
    get_settings,
    log_insecure_cors_warning,
    validate_secret_key,
)
from app.database import get_session_factory, init_db
from app.services.access import AccessDenied, bootstrap_rbac
from app.services.auth import bootstrap_local_admin
from app.services.builtin_examples import seed_builtin_examples
from app.services.heartbeat import recover_stale_runs
from app.services.session_retention import maybe_purge_expired_sessions
from app.services.sql_driver import init_oracle_thick_mode_if_configured

logger = logging.getLogger("task_orchestrator.api")

_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
}


class _SecurityHeadersMiddleware:
    """Add baseline security headers to every HTTP response, including 500s."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_security_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers") or [])
                present = {name.lower() for name, _value in headers}
                for name, value in _SECURITY_HEADERS.items():
                    encoded_name = name.lower().encode("latin-1")
                    if encoded_name not in present:
                        headers.append((encoded_name, value.encode("latin-1")))
                        present.add(encoded_name)
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_security_headers)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    settings = get_settings()
    # Refuse to boot a non-development deployment with an insecure SECRET_KEY
    # before touching the database or serving any request.
    validate_secret_key(settings)
    log_insecure_cors_warning(settings)
    init_oracle_thick_mode_if_configured(settings)
    init_db()
    bootstrap_local_admin()
    bootstrap_rbac()
    try:
        seed_builtin_examples()
    except Exception:
        # Examples are a convenience: a seeding problem must not take the API
        # down or roll back the rest of startup.
        logger.exception("built-in example seed failed")
    try:
        maybe_purge_expired_sessions()
    except Exception:
        logger.exception("session purge failed")
    recover_stale_runs(actor="api")
    yield


def database_health() -> bool:
    """Return True when PostgreSQL answers a trivial statement."""
    try:
        with get_session_factory()() as session:
            session.execute(text("SELECT 1"))
        return True
    except Exception:
        logger.exception("health check could not reach PostgreSQL")
        return False


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title="TaskOps",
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
        expose_headers=["X-TaskOps-User"],
    )

    @app.middleware("http")
    async def add_authenticated_user_header(request: Request, call_next):
        response = await call_next(request)
        actor = getattr(request.state, "actor", None)
        username = getattr(actor, "username", None)
        if isinstance(username, str) and username:
            # HTTP header values are latin-1 and cannot carry CR/LF: encode the
            # username losslessly as header-safe ASCII and let the UI decode it.
            response.headers["X-TaskOps-User"] = quote(username, safe="")
        return response

    @app.get("/health")
    def health(response: Response) -> dict[str, str]:
        if not database_health():
            response.status_code = 503
            return {"status": "unavailable"}
        return {"status": "ok"}

    @app.exception_handler(AccessDenied)
    async def access_denied_handler(_request: Request, exc: AccessDenied):
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})

    app.include_router(auth_router)
    app.include_router(metrics_router)
    app.include_router(system_router)
    app.include_router(router)
    mount_integration_docs(app)

    # Starlette wraps user middleware inside ServerErrorMiddleware, so HTTP
    # middleware never sees responses synthesized for unhandled 500s. Wrap the
    # assembled stack from the outside while keeping `app` a FastAPI instance.
    build_middleware_stack = app.build_middleware_stack

    def build_security_wrapped_stack():
        return _SecurityHeadersMiddleware(build_middleware_stack())

    app.build_middleware_stack = build_security_wrapped_stack  # type: ignore[method-assign]
    return app


app = create_app()
