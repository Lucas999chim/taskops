"""Request actor helpers. The middleware rejects a missing session first."""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, HTTPException, Path, Request
from sqlalchemy.orm import Session

from app.database import get_db
from app.models.run import Run
from app.services.auth import SessionDenied, authenticate_token
from app.services.rbac import Actor, can, can_mutate_run, sees_all_runs, sees_unpublished

# Largest value PostgreSQL INT4 accepts. Every integer path id must stay in
# range so an out-of-range id is rejected by validation as 422 instead of
# reaching the database and raising a 500 DataError.
INT4_MAX = 2_147_483_647
Int4Id = Annotated[int, Path(ge=1, le=INT4_MAX)]


def bearer_token(request: Request) -> str | None:
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    return token.strip()


def require_session(request: Request, session: Session = Depends(get_db)) -> Actor:
    try:
        actor = authenticate_token(session, bearer_token(request) or "")
    except SessionDenied as exc:
        raise HTTPException(status_code=401, detail=exc.reason.value) from None
    request.state.actor = actor
    return actor


def require(request: Request, capability: str) -> Actor:
    actor = getattr(request.state, "actor", None)
    if not isinstance(actor, Actor):
        raise HTTPException(status_code=401, detail="not authenticated")
    if not can(actor.role, capability):
        raise HTTPException(status_code=403, detail="forbidden")
    return actor


def require_any(request: Request, *capabilities: str) -> Actor:
    actor = getattr(request.state, "actor", None)
    if not isinstance(actor, Actor):
        raise HTTPException(status_code=401, detail="not authenticated")
    if any(can(actor.role, capability) for capability in capabilities):
        return actor
    raise HTTPException(status_code=403, detail="forbidden")


def current_actor(request: Request) -> Actor:
    actor = getattr(request.state, "actor", None)
    if not isinstance(actor, Actor):
        raise HTTPException(status_code=401, detail="not authenticated")
    return actor


def forbid_unpublished(actor: Actor, published: bool) -> None:
    if published or sees_unpublished(actor.role):
        return
    raise HTTPException(status_code=403, detail="forbidden")


def forbid_run_read(actor: Actor, run: Run) -> None:
    if actor.service_account_id is not None:
        if run.triggered_by == actor.username:
            return
        raise HTTPException(status_code=403, detail="forbidden")
    if sees_all_runs(actor.role) or run.triggered_by == actor.username or bool(run.scheduled):
        return
    raise HTTPException(status_code=403, detail="forbidden")


def forbid_run_mutate(actor: Actor, run: Run) -> None:
    if actor.service_account_id is not None:
        if run.triggered_by == actor.username:
            return
        raise HTTPException(status_code=403, detail="forbidden")
    if can_mutate_run(actor.role, actor.username, run.triggered_by):
        return
    raise HTTPException(status_code=403, detail="forbidden")
