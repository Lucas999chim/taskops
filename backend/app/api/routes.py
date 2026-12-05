"""Dag trigger, run transitions, Clear, and audit reads.

Audit business writes stay append-only. Admin purge is a separate path.

Trigger uses the concurrency lock. Cancel and complete use the state machine.
Clear reopens a terminal run on the same id. None of these paths claim a
queued run; that is the worker's job-claim lock.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Never

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, Response
from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session

from app.api.deps import (
    current_actor,
    forbid_run_mutate,
    forbid_run_read,
    forbid_unpublished,
    require,
    require_any,
    require_session,
)
from app.api.service_account_routes import router as service_account_router
from app.api.pagination import PageParams, count_rows, get_page_params, page_payload
from app.config import get_settings
from app.database import get_db, immediate_transaction
from app.errors import (
    ClearRejected,
    ConcurrencyConflict,
    DagNotFound,
    DagVersionArchived,
    DagVersionIsLatest,
    DagVersionMissing,
    DagVersionNotFound,
    DagVersionNotPublished,
    BranchGraphError,
    DesignLeaseLost,
    DesignLocked,
    DisplayNameRequired,
    EmptyGraph,
    GuardedAction,
    InputSchemaInvalid,
    InputsRejected,
    InvalidLeaseKey,
    ScheduleRejected,
    InvalidTransition,
    RunNotFound,
    StartNodeTryRun,
    TryNodeMissing,
    TryNodeNotOperator,
)
from app.models.attempt import Attempt
from app.models.audit import Audit
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.data_source import DataSource
from app.models.host import Host
from app.models.http_connection import HttpConnection
from app.models.smtp_connection import SmtpConn… newest first, including archived rows.

    Archived rows stay visible and read-only. Trigger, debug, try-run, and
    dry-run still reject an archived id. A service account receives the same
    rows without the definition.
    """
    actor = current_actor(request)
    if actor.service_account_id is not None:
        _require_service_task(session, actor, dag_id)
    else:
        require_any(request, "write_tasks", "trigger")
        dag = session.get(Dag, dag_id)
        if dag is None:
            raise HTTPException(status_code=404, detail="dag not found")
    rows = session.scalars(
        select(DagVersion)
        .where(
            DagVersion.dag_id == dag_id,
            DagVersion.published.is_(True),
        )
        .order_by(DagVersion.version.desc())
    ).all()
    if actor.service_account_id is not None:
        return [_service_version_payload(row) for row in rows]
    return [version_payload(row) for row in rows]


@router.get("/dags/{dag_id}/draft")
def get_dag_draft(dag_id: int, request: Request, session: Session = Depends(get_db)) -> dict:
    require(request, "write_tasks")
    dag = session.get(Dag, dag_id)
    if dag is None:
        raise HTTPException(status_code=404, detail="dag not found")
    return {
        "definition": sanitize_definition_html(dag.draft_definition),
        "workdir_root": str(get_settings().operator_workdir_path()),
    }


@router.post("/dags/{dag_id}/design-lock")
def claim_design_lock(dag_id: int, request: Request) -> dict:
    """Acquire, renew, or watch the Design lease. Holder heartbeat and spectator poll."""
    actor = require(request, "write_tasks")
    try:
        result = claim_lease(dag_id, _required_lease_key(request), actor.username)
    except DagNotFound:
        raise HTTPException(status_code=404, detail="dag not found") from None
    return lease_payload(result)


@router.delete("/dags/{dag_id}/design-lock", status_code=204)
def release_design_lock(dag_id: int, request: Request) -> None:
   …ssword else None,
        extra=body.extra,
        max_concurrency=body.max_concurrency,
    )
    _reject_driver_pair(row.driver, row.jdbc_url)
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="data source name already exists") from None
    return data_source_payload(row)


@router.post("/hosts", status_code=201)
def create_host(body: HostCreate, request: Request, session: Session = Depends(get_db)) -> dict:
    require(request, "write_connections")
    password = body.password if body.password else None
    private_key = body.private_key if body.private_key else None
    row = Host(
        name=body.name,
        hostname=body.hostname,
        port=body.port,
        username=body.username,
        credential_ref=None,
        password_ciphertext=encrypt_secret(password) if password else None,
        private_key_ciphertext=encrypt_secret(private_key) if private_key else None,
        extra=body.extra,
        max_concurrency=body.max_concurrency,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="host name already exists") from None
    return host_payload(row)


@router.get("/hosts")
def list_hosts(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    require(request, "read_connections")
    rows = session.scalars(select(Host).order_by(Host.id.asc())).all()
    return [host_payload(row) for row in rows]


@router.get("/data-sources")
def list_data_sources(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    require(request, "read_connections")
    rows = session.scalars(select(DataSource).order_by(DataSource.id.asc())).all()
    return [data_source_payload(row) for row in rows]


@router.patch("/data-sources/{source_id}")
def update_data_source(
    source_id: int,
    body: DataSourceUpdate,
    request: Request,
    session: Session = Depends(get_d…        raise HTTPException(status_code=422, detail="security is required")
        row.security = body.security
    if "username" in fields:
        row.username = _empty_as_none(body.username)
    if "password" in fields:
        row.password_ciphertext = encrypt_secret(body.password) if body.password else None
    if "from_address" in fields:
        if body.from_address is None:
            raise HTTPException(status_code=422, detail="from_address is required")
        row.from_address = body.from_address
    if "max_concurrency" in fields:
        row.max_concurrency = body.max_concurrency
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="smtp connection name already exists") from None
    return smtp_connection_payload(row)


@router.post("/smtp-connections/{connection_id}/test")
def test_smtp_connection(
    connection_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    try:
        return probe_smtp(session, connection_id)
    except ProbeTargetMissing as exc:
        raise HTTPException(status_code=404, detail=exc.detail) from None


@router.delete("/smtp-connections/{connection_id}", status_code=204)
def delete_smtp_connection(
    connection_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    require(request, "write_connections")
    row = session.get(SmtpConnection, connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail="smtp connection not found")
    _delete_connection(session, row, kind="smtp_connection")


def _delete_connection(
    session: Session,
    row: DataSource | Host | HttpConnection | SmtpConnection,
    *,
    kind: ConnectionKind,
) -> None:
    tasks = referencing_tasks(session, kind=kind, row_id=row.id)
    if tasks:
        raise HTTPException(
            status_code=409,
            detail={"message": "connection is referenced by …elete_role_mapping(
    mapping_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    require(request, "manage_roles")
    row = session.get(RoleMapping, mapping_id)
    if row is None:
        raise HTTPException(status_code=404, detail="role mapping not found")
    session.delete(row)
    session.flush()


@router.get("/login-whitelist")
def list_login_whitelist(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    require(request, "manage_roles")
    rows = session.scalars(select(LoginWhitelistEntry).order_by(LoginWhitelistEntry.id.asc())).all()
    return [_whitelist_payload(row) for row in rows]


@router.post("/login-whitelist", status_code=201)
def create_login_whitelist_entry(
    body: LoginWhitelistCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "manage_roles")
    row = LoginWhitelistEntry(username=body.username)
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="username already whitelisted") from None
    return _whitelist_payload(row)


@router.delete("/login-whitelist/{entry_id}", status_code=204)
def delete_login_whitelist_entry(
    entry_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    require(request, "manage_roles")
    row = session.get(LoginWhitelistEntry, entry_id)
    if row is None:
        raise HTTPException(status_code=404, detail="whitelist entry not found")
    session.delete(row)
    session.flush()


def _raise_queue_error(exc: Exception) -> None:
    if isinstance(exc, DagNotFound):
        raise HTTPException(status_code=404, detail="dag not found") from None
    if isinstance(exc, DagVersionNotFound):
        raise HTTPException(status_code=404, detail="version not found") from None
    if isinstance(exc, DagVersionArchived):
        raise HTTPException(status_code=400, detail="version is archived") from None
 …