"""Service account records, secrets, and access tokens.

The plaintext secret is returned only by the call that creates it.
Token rows store the same hash as a human session. Account.enabled is the
switch for exchange and for tokens that have not expired.
"""

from __future__ import annotations

import secrets
from datetime import timedelta

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models.access import RbacRole
from app.models.dag import Dag
from app.models.service_account import (
    ServiceAccount,
    ServiceAccountGrant,
    ServiceAccountSecret,
    ServiceToken,
)
from app.services.access import ALL_PERMISSIONS, ensure_system_roles
from app.services.auth import _token_hash
from app.services.lifecycle import utcnow
from app.services.passwords import hash_password, verify_password
from app.services.trigger import is_formally_published

TOKEN_TTL_SECONDS = 3600


class ServiceAccountRejected(Exception):
    def __init__(self, status_code: int, detail: str) -> None:
        self.status_code = status_code
        self.detail = detail
        super().__init__(detail)


def create_service_account(
    session: Session,
    *,
    name: str,
    dag_ids: list[int],
    role_id: int | None = None,
) -> dict:
    clean_name = _clean_name(name)
    chosen = _unique_dag_ids(session, dag_ids)
    role = _resolve_role(session, role_id) if role_id is not None else _default_role(session)
    if _name_taken(session, clean_name, None):
        raise ServiceAccountRejected(409, "service account name already exists")
    account = ServiceAccount(
        name=clean_name,
        client_id=_new_client_id(session),
        role_id=role.id,
        enabled=True,
        created_at=utcnow(),
    )
    session.add(account)
    try:
        session.flush()
    except IntegrityError:
        raise ServiceAccountRejected(409, "service account name already exists") from None
    _replace_grants(session, account.id, chosen)
    secret, plaintext = _add_secret(session, account.id)
    session.flush()
    payload = _account_payload(session, account)
    payload["client_secret"] = plaintext
    payload["secrets"] = [_secret_payload(secret)]
    return payload


def list_service_accounts(session: Session) -> list[dict]:
    rows = session.scalars(select(ServiceAccount).order_by(ServiceAccount.id)).all()
    return [_account_payload(session, row) for row in rows]


def get_service_account(session: Session, account_id: int) -> dict:
    return _account_payload(session, _require_account(session, account_id))


def update_service_account(
    session: Session,
    account_id: int,
    *,
    name: str | None,
    enabled: bool | None,
    dag_ids: list[int] | None,
    role_id: int | None = None,
) -> dict:
    account = _require_account(session, account_id)
    if role_id is not None:
        account.role_id = _resolve_role(session, role_id).id
    if name is not None:
        clean_name = _clean_name(name)
        if _name_taken(session, clean_name, account.id):
            raise ServiceAccountRejected(409, "service account name already exists")
        account.name = clean_name
    if enabled is not None:
        account.enabled = enabled
    if dag_ids is not None:
        _replace_grants(session, account.id, _unique_dag_ids(session, dag_ids))
    try:
        session.flush()
    except IntegrityError:
        raise ServiceAccountRejected(409, "service account name already exists") from None
    return _account_payload(session, account)


def mint_secret(session: Session, account_id: int) -> tuple[dict, int]:
    account = _require_account(session, account_id)
    secret, plaintext = _add_secret(session, account.id)
    session.flush()
    payload = _account_payload(session, account)
    payload["client_secret"] = plaintext
    return payload, secret.id


def revoke_secret(session: Session, account_id: int, secret_id: int) -> dict:
    _require_account(session, account_id)
    secret = session.get(ServiceAccountSecret, secret_id)
    if secret is None or secret.service_account_id != account_id:
        raise ServiceAccountRejected(404, "secret not found")
    if secret.revoked_at is not None:
        raise ServiceAccountRejected(409, "secret is already revoked")
    secret.revoked_at = utcnow()
    # Tokens are bound to the secret that issued them. Drop them in the same
    # transaction so revocation takes effect on the next request.
    session.execute(delete(ServiceToken).where(ServiceToken.secret_id == secret.id))
    session.flush()
    return _secret_payload(secret)


def delete_service_account(session: Session, account_id: int) -> None:
    account = session.get(ServiceAccount, account_id)
    if account is None:
        raise ServiceAccountRejected(404, "service account not found")
    session.execute(delete(ServiceToken).where(ServiceToken.service_account_id == account_id))
    session.execute(
        delete(ServiceAccountGrant).where(ServiceAccountGrant.service_account_id == account_id)
    )
    session.execute(
        delete(ServiceAccountSecret).where(ServiceAccountSecret.service_account_id == account_id)
    )
    session.delete(account)
    session.flush()


def exchange_client_credentials(session: Session, client_id: str, client_secret: str) -> dict:
    account = session.scalar(select(ServiceAccount).where(ServiceAccount.client_id == client_id))
    if account is None:
        raise ServiceAccountRejected(401, "invalid client")
    if not account.enabled:
        raise ServiceAccountRejected(403, "service account is disabled")
    matched = _matching_secret(session, account.id, client_secret)
    if matched is None:
        raise ServiceAccountRejected(401, "invalid client")
    raw = secrets.token_urlsafe(32)
    session.add(
        ServiceToken(
            service_account_id=account.id,
            secret_id=matched.id,
            token_hash=_token_hash(raw),
            expires_at=utcnow() + timedelta(seconds=TOKEN_TTL_SECONDS),
            created_at=utcnow(),
        )
    )
    session.flush()
    return {
        "access_token": raw,
        "token_type": "bearer",
        "expires_in": TOKEN_TTL_SECONDS,
    }


def permission_tasks(session: Session, service_account_id: int) -> list[dict]:
    grants = session.scalars(
        select(ServiceAccountGrant)
        .where(ServiceAccountGrant.service_account_id == service_account_id)
        .order_by(ServiceAccountGrant.dag_id)
    ).all()
    tasks: list[dict] = []
    for grant in grants:
        if not is_formally_published(session, grant.dag_id):
            continue
        dag = session.get(Dag, grant.dag_id)
        if dag is None or not dag.is_enabled:
            continue
        tasks.append({"id": dag.id, "name": dag.name, "description": dag.description})
    tasks.sort(key=lambda item: int(item["id"]))
    return tasks


def has_service_task_grant(
    session: Session, service_account_id: int, dag_id: int
) -> bool:
    return (
        session.get(ServiceAccountGrant, (service_account_id, dag_id)) is not None
    )


def granted_published_task(session: Session, service_account_id: int, dag_id: int) -> bool:
    dag = session.get(Dag, dag_id)
    if dag is None or not dag.is_enabled or not is_formally_published(session, dag_id):
        return False
    grant = session.get(ServiceAccountGrant, (service_account_id, dag_id))
    return grant is not None


def _require_account(session: Session, account_id: int) -> ServiceAccount:
    account = session.get(ServiceAccount, account_id)
    if account is None:
        raise ServiceAccountRejected(404, "service account not found")
    return account


def _resolve_role(session: Session, role_id: int) -> RbacRole:
    role = session.get(RbacRole, role_id)
    if role is None:
        raise ServiceAccountRejected(404, "role not found")
    return role


def _default_role(session: Session) -> RbacRole:
    role = session.scalar(select(RbacRole).where(RbacRole.name == "Runner"))
    if role is None:
        ensure_system_roles(session)
        role = session.scalar(select(RbacRole).where(RbacRole.name == "Runner"))
    if role is None:  # pragma: no cover - ensure_system_roles seeds Runner
        raise ServiceAccountRejected(400, "default Runner role is missing")
    return role


def _clean_name(name: str) -> str:
    stripped = name.strip()
    if not stripped or len(stripped) > 255:
        raise ServiceAccountRejected(422, "name is required")
    return stripped


def _name_taken(session: Session, name: str, account_id: int | None) -> bool:
    existing = session.scalar(select(ServiceAccount).where(ServiceAccount.name == name))
    if existing is None:
        return False
    return account_id is None or existing.id != account_id


def _unique_dag_ids(session: Session, dag_ids: list[int]) -> list[int]:
    chosen: list[int] = []
    seen: set[int] = set()
    for dag_id in dag_ids:
        if dag_id in seen:
            continue
        seen.add(dag_id)
        if not is_formally_published(session, dag_id):
            raise ServiceAccountRejected(400, "task is not a published task")
        chosen.append(dag_id)
    return chosen


def _replace_grants(session: Session, account_id: int, dag_ids: list[int]) -> None:
    session.execute(
        delete(ServiceAccountGrant).where(ServiceAccountGrant.service_account_id == account_id)
    )
    session.flush()
    for dag_id in dag_ids:
        session.add(ServiceAccountGrant(service_account_id=account_id, dag_id=dag_id))
    session.flush()


def _add_secret(session: Session, account_id: int) -> tuple[ServiceAccountSecret, str]:
    plaintext = secrets.token_urlsafe(32)
    secret = ServiceAccountSecret(
        service_account_id=account_id,
        secret_hash=hash_password(plaintext),
        created_at=utcnow(),
        revoked_at=None,
    )
    session.add(secret)
    session.flush()
    return secret, plaintext


def _matching_secret(
    session: Session,
    account_id: int,
    client_secret: str,
) -> ServiceAccountSecret | None:
    rows = session.scalars(
        select(ServiceAccountSecret).where(
            ServiceAccountSecret.service_account_id == account_id,
            ServiceAccountSecret.revoked_at.is_(None),
        )
    ).all()
    for row in rows:
        if verify_password(client_secret, row.secret_hash):
            return row
    return None


def _new_client_id(session: Session) -> str:
    for _ in range(5):
        client_id = secrets.token_urlsafe(18)
        taken = session.scalar(
            select(ServiceAccount.id).where(ServiceAccount.client_id == client_id)
        )
        if taken is None:
            return client_id
    raise RuntimeError("could not allocate a client id")


def _account_payload(session: Session, account: ServiceAccount) -> dict:
    grants = session.scalars(
        select(ServiceAccountGrant)
        .where(ServiceAccountGrant.service_account_id == account.id)
        .order_by(ServiceAccountGrant.dag_id)
    ).all()
    tasks: list[dict] = []
    for grant in grants:
        dag = session.get(Dag, grant.dag_id)
        if dag is None:
            continue
        tasks.append({"id": dag.id, "name": dag.name})
    secrets = session.scalars(
        select(ServiceAccountSecret)
        .where(ServiceAccountSecret.service_account_id == account.id)
        .order_by(ServiceAccountSecret.id)
    ).all()
    role = session.get(RbacRole, account.role_id)
    role_permissions = (
        sorted(perm for perm in (role.permissions or []) if perm in ALL_PERMISSIONS)
        if role is not None
        else []
    )
    return {
        "id": account.id,
        "name": account.name,
        "client_id": account.client_id,
        "enabled": bool(account.enabled),
        "role_id": account.role_id,
        "role_name": role.name if role is not None else None,
        "role_permissions": role_permissions,
        "tasks": tasks,
        "secrets": [_secret_payload(row) for row in secrets],
    }


def _secret_payload(row: ServiceAccountSecret) -> dict:
    return {
        "id": row.id,
        "created_at": row.created_at.isoformat(),
        "revoked_at": row.revoked_at.isoformat() if row.revoked_at is not None else None,
    }
