"""Login and logout. Business routes stay on the main router."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from app.database import get_db
from app.schemas import LoginCreate
from app.services.auth import LoginDenied, actor_for_token, authenticate, issue_session, revoke_token

router = APIRouter()


@router.post("/auth/login")
def login(body: LoginCreate, session: Session = Depends(get_db)) -> dict:
    try:
        actor = authenticate(session, body.username, body.password)
    except LoginDenied as exc:
        if exc.reason == "unmapped":
            raise HTTPException(status_code=403, detail="ldap group is not mapped") from None
        raise HTTPException(status_code=401, detail="invalid credentials") from None
    issued = issue_session(session, actor)
    return {
        "token": issued.token,
        "username": actor.username,
        "role": actor.role,
        "auth_source": actor.auth_source,
    }


@router.post("/auth/logout", status_code=204)
def logout(request: Request, session: Session = Depends(get_db)) -> None:
    token = _bearer(request)
    if token is None or not revoke_token(session, token):
        raise HTTPException(status_code=401, detail="not authenticated")


@router.get("/auth/me")
def me(request: Request, session: Session = Depends(get_db)) -> dict:
    token = _bearer(request)
    actor = actor_for_token(session, token or "")
    if actor is None:
        raise HTTPException(status_code=401, detail="not authenticated")
    return {
        "username": actor.username,
        "role": actor.role,
        "auth_source": actor.auth_source,
    }


def _bearer(request: Request) -> str | None:
    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    return token.strip()
