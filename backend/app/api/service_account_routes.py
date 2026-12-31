"""Admin management of service accounts. Not part of the integration schema."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy.orm import Session

from app.api.deps import Int4Id, require, require_session
from app.database import get_db
from app.schemas import ServiceAccountCreate, ServiceAccountUpdate
from app.services.audit_log import (
    SERVICE_ACCOUNT_CREATED,
    SERVICE_ACCOUNT_DELETED,
    SERVICE_ACCOUNT_SECRET_CREATED,
    SERVICE_ACCOUNT_SECRET_REVOKED,
    SERVICE_ACCOUNT_UPDATED,
    append_audit,
)
from app.services.service_accounts import (
    ServiceAccountRejected,
    create_service_account,
    delete_service_account,
    get_service_account,
    list_service_accounts,
    mint_secret,
    revoke_secret,
    update_service_account,
)

router = APIRouter(dependencies=[Depends(require_session)])


@router.post("/service-accounts", status_code=201)
def create_account(
    body: ServiceAccountCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "manage_roles")
    payload = _call(
        lambda: create_service_account(
            session, name=body.name, dag_ids=body.dag_ids, role_id=body.role_id
        )
    )
    append_audit(
        session,
        actor=actor.username,
        action=SERVICE_ACCOUNT_CREATED,
        resource_type="service_account",
        resource_id=str(payload["id"]),
        detail={
            "account_id": payload["id"],
            "name": payload["name"],
            "client_id": payload["client_id"],
            "role_id": payload["role_id"],
            "dag_ids": [task["id"] for task in payload["tasks"]],
        },
    )
    # The client secret is usable immediately, so commit before returning it.
    session.commit()
    return payload


@router.get("/service-accounts")
def list_accounts(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    require(request, "manage_roles")
    return list_service_accounts(session)


@router.get("/service-accounts/{account_id}")
def read_account(
    account_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "manage_roles")
    return _call(lambda: get_service_account(session, account_id))


@router.patch("/service-accounts/{account_id}")
def patch_account(
    account_id: Int4Id,
    body: ServiceAccountUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "manage_roles")
    fields = body.model_fields_set
    payload = _call(
        lambda: update_service_account(
            session,
            account_id,
            name=body.name if "name" in fields else None,
            enabled=body.enabled if "enabled" in fields else None,
            dag_ids=body.dag_ids if "dag_ids" in fields else None,
            role_id=body.role_id if "role_id" in fields else None,
        )
    )
    append_audit(
        session,
        actor=actor.username,
        action=SERVICE_ACCOUNT_UPDATED,
        resource_type="service_account",
        resource_id=str(account_id),
        detail={
            "account_id": account_id,
            "name": payload["name"],
            "enabled": payload["enabled"],
            "role_id": payload["role_id"],
            "dag_ids": [task["id"] for task in payload["tasks"]],
            "changed_fields": sorted(fields),
        },
    )
    # The next GET must already see the new grants; commit before returning.
    session.commit()
    return payload


@router.post("/service-accounts/{account_id}/secrets", status_code=201)
def create_secret(
    account_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "manage_roles")
    payload, secret_id = _call(lambda: mint_secret(session, account_id))
    append_audit(
        session,
        actor=actor.username,
        action=SERVICE_ACCOUNT_SECRET_CREATED,
        resource_type="service_account",
        resource_id=str(account_id),
        detail={"account_id": account_id, "secret_id": secret_id},
    )
    # The new secret is usable immediately, so commit before returning it.
    session.commit()
    return payload


@router.post("/service-accounts/{account_id}/secrets/{secret_id}/revoke")
def revoke_account_secret(
    account_id: Int4Id,
    secret_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "manage_roles")
    payload = _call(lambda: revoke_secret(session, account_id, secret_id))
    append_audit(
        session,
        actor=actor.username,
        action=SERVICE_ACCOUNT_SECRET_REVOKED,
        resource_type="service_account",
        resource_id=str(account_id),
        detail={"account_id": account_id, "secret_id": secret_id},
    )
    session.commit()
    return payload


@router.delete("/service-accounts/{account_id}", status_code=204)
def remove_account(
    account_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> Response:
    actor = require(request, "manage_roles")
    snapshot = _call(lambda: get_service_account(session, account_id))
    _call(lambda: delete_service_account(session, account_id))
    append_audit(
        session,
        actor=actor.username,
        action=SERVICE_ACCOUNT_DELETED,
        resource_type="service_account",
        resource_id=str(account_id),
        detail={
            "account_id": account_id,
            "name": snapshot["name"],
            "client_id": snapshot["client_id"],
        },
    )
    session.commit()
    return Response(status_code=204)


def _call(action):
    try:
        return action()
    except ServiceAccountRejected as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from None
