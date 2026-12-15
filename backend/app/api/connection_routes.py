"""Data source, host, HTTP, and SMTP connection administration."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import (
    current_actor,
    require,
)
from app.database import get_db
from app.models.data_source import DataSource
from app.models.host import Host
from app.models.http_connection import HttpConnection
from app.models.smtp_connection import SmtpConnection
from app.schemas import (
    DataSourceCreate,
    DataSourceUpdate,
    HostCreate,
    HostUpdate,
    HttpConnectionCreate,
    HttpConnectionUpdate,
    SmtpConnectionCreate,
    SmtpConnectionUpdate,
)
from app.services.access import can_read_connections, is_global_admin
from app.services.connection_probe import (
    ProbeTargetMissing,
    probe_data_source,
    probe_host,
    probe_http,
    probe_smtp,
)
from app.services.connection_refs import ConnectionKind, referencing_tasks
from app.services.rbac import Actor
from app.services.secrets import encrypt_secret
from app.services.serialization import (
    connection_ref_payload,
    data_source_payload,
    host_payload,
    http_connection_payload,
    smtp_connection_payload,
)
from app.services.sql_driver import UnsupportedSqlDriver, validate_saved_driver

router = APIRouter()


def _reject_driver_pair(driver: str | None, jdbc_url: str | None) -> None:
    try:
        validate_saved_driver(driver, jdbc_url)
    except UnsupportedSqlDriver as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None


def _require_connection_read(request: Request, session: Session) -> Actor:
    actor = current_actor(request)
    if not can_read_connections(session, actor):
        raise HTTPException(status_code=403, detail="forbidden")
    return actor


def _connection_list(
    actor: Actor,
    rows: list,
    full_payload,
) -> list[dict]:
    """Return full payloads for connection managers and id/name refs for editors."""
    if is_global_admin(actor) or actor.role == "developer":
        return [full_payload(row) for row in rows]
    return [connection_ref_payload(row) for row in rows]


def _empty_as_none(value: str | None) -> str | None:
    if value is None or value == "":
        return None
    return value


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
            detail={"message": "connection is referenced by tasks", "tasks": tasks},
        )
    session.delete(row)
    session.flush()


@router.post("/data-sources", status_code=201)
def create_data_source(
    body: DataSourceCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = DataSource(
        name=body.name,
        jdbc_url=body.jdbc_url,
        driver=body.driver,
        username=body.username,
        password_ref=None,
        password_ciphertext=encrypt_secret(body.password) if body.password else None,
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
    actor = _require_connection_read(request, session)
    rows = list(session.scalars(select(Host).order_by(Host.id.asc())).all())
    return _connection_list(actor, rows, host_payload)


@router.get("/data-sources")
def list_data_sources(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = _require_connection_read(request, session)
    rows = list(session.scalars(select(DataSource).order_by(DataSource.id.asc())).all())
    return _connection_list(actor, rows, data_source_payload)


@router.patch("/data-sources/{source_id}")
def update_data_source(
    source_id: int,
    body: DataSourceUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = session.get(DataSource, source_id)
    if row is None:
        raise HTTPException(status_code=404, detail="data source not found")
    fields = body.model_fields_set
    if "name" in fields:
        if body.name is None:
            raise HTTPException(status_code=422, detail="name is required")
        row.name = body.name
    if "jdbc_url" in fields:
        if body.jdbc_url is None:
            raise HTTPException(status_code=422, detail="jdbc_url is required")
        row.jdbc_url = body.jdbc_url
    if "driver" in fields:
        row.driver = _empty_as_none(body.driver)
    if "username" in fields:
        row.username = _empty_as_none(body.username)
    if "password" in fields:
        row.password_ciphertext = encrypt_secret(body.password) if body.password else None
    if "extra" in fields:
        row.extra = body.extra
    if "max_concurrency" in fields:
        row.max_concurrency = body.max_concurrency
    if "driver" in fields or "jdbc_url" in fields:
        _reject_driver_pair(row.driver, row.jdbc_url)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="data source name already exists") from None
    return data_source_payload(row)


@router.patch("/hosts/{host_id}")
def update_host(
    host_id: int,
    body: HostUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = session.get(Host, host_id)
    if row is None:
        raise HTTPException(status_code=404, detail="host not found")
    fields = body.model_fields_set
    if "name" in fields:
        if body.name is None:
            raise HTTPException(status_code=422, detail="name is required")
        row.name = body.name
    if "hostname" in fields:
        if body.hostname is None:
            raise HTTPException(status_code=422, detail="hostname is required")
        row.hostname = body.hostname
    if "port" in fields:
        if body.port is None:
            raise HTTPException(status_code=422, detail="port is required")
        row.port = body.port
    if "username" in fields:
        row.username = _empty_as_none(body.username)
    if "password" in fields:
        row.password_ciphertext = encrypt_secret(body.password) if body.password else None
    if "private_key" in fields:
        row.private_key_ciphertext = encrypt_secret(body.private_key) if body.private_key else None
    if "extra" in fields:
        row.extra = body.extra
    if "max_concurrency" in fields:
        row.max_concurrency = body.max_concurrency
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="host name already exists") from None
    return host_payload(row)


@router.post("/data-sources/{source_id}/test")
def test_data_source(
    source_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    try:
        return probe_data_source(session, source_id)
    except ProbeTargetMissing as exc:
        raise HTTPException(status_code=404, detail=exc.detail) from None


@router.post("/hosts/{host_id}/test")
def test_host(
    host_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    try:
        return probe_host(session, host_id)
    except ProbeTargetMissing as exc:
        raise HTTPException(status_code=404, detail=exc.detail) from None


@router.delete("/data-sources/{source_id}", status_code=204)
def delete_data_source(
    source_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    require(request, "write_connections")
    row = session.get(DataSource, source_id)
    if row is None:
        raise HTTPException(status_code=404, detail="data source not found")
    _delete_connection(session, row, kind="data_source")


@router.post("/http-connections", status_code=201)
def create_http_connection(
    body: HttpConnectionCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = HttpConnection(
        name=body.name,
        base_url=body.base_url,
        username=_empty_as_none(body.username),
        password_ciphertext=encrypt_secret(body.password) if body.password else None,
        max_concurrency=body.max_concurrency,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="http connection name already exists") from None
    return http_connection_payload(row)


@router.get("/http-connections")
def list_http_connections(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = _require_connection_read(request, session)
    rows = list(session.scalars(select(HttpConnection).order_by(HttpConnection.id.asc())).all())
    return _connection_list(actor, rows, http_connection_payload)


@router.patch("/http-connections/{connection_id}")
def update_http_connection(
    connection_id: int,
    body: HttpConnectionUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = session.get(HttpConnection, connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail="http connection not found")
    fields = body.model_fields_set
    if "name" in fields:
        if body.name is None:
            raise HTTPException(status_code=422, detail="name is required")
        row.name = body.name
    if "base_url" in fields:
        if body.base_url is None:
            raise HTTPException(status_code=422, detail="base_url is required")
        row.base_url = body.base_url
    if "username" in fields:
        row.username = _empty_as_none(body.username)
    if "password" in fields:
        row.password_ciphertext = encrypt_secret(body.password) if body.password else None
    if "max_concurrency" in fields:
        row.max_concurrency = body.max_concurrency
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="http connection name already exists") from None
    return http_connection_payload(row)


@router.post("/http-connections/{connection_id}/test")
def test_http_connection(
    connection_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    try:
        return probe_http(session, connection_id)
    except ProbeTargetMissing as exc:
        raise HTTPException(status_code=404, detail=exc.detail) from None


@router.delete("/http-connections/{connection_id}", status_code=204)
def delete_http_connection(
    connection_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    require(request, "write_connections")
    row = session.get(HttpConnection, connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail="http connection not found")
    _delete_connection(session, row, kind="http_connection")


@router.delete("/hosts/{host_id}", status_code=204)
def delete_host(
    host_id: int,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    require(request, "write_connections")
    row = session.get(Host, host_id)
    if row is None:
        raise HTTPException(status_code=404, detail="host not found")
    _delete_connection(session, row, kind="host")


@router.post("/smtp-connections", status_code=201)
def create_smtp_connection(
    body: SmtpConnectionCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = SmtpConnection(
        name=body.name,
        host=body.host,
        port=body.port,
        security=body.security,
        username=_empty_as_none(body.username),
        password_ciphertext=encrypt_secret(body.password) if body.password else None,
        from_address=body.from_address,
        max_concurrency=body.max_concurrency,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="smtp connection name already exists") from None
    return smtp_connection_payload(row)


@router.get("/smtp-connections")
def list_smtp_connections(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = _require_connection_read(request, session)
    rows = list(session.scalars(select(SmtpConnection).order_by(SmtpConnection.id.asc())).all())
    return _connection_list(actor, rows, smtp_connection_payload)


@router.patch("/smtp-connections/{connection_id}")
def update_smtp_connection(
    connection_id: int,
    body: SmtpConnectionUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    require(request, "write_connections")
    row = session.get(SmtpConnection, connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail="smtp connection not found")
    fields = body.model_fields_set
    if "name" in fields:
        if body.name is None:
            raise HTTPException(status_code=422, detail="name is required")
        row.name = body.name
    if "host" in fields:
        if body.host is None:
            raise HTTPException(status_code=422, detail="host is required")
        row.host = body.host
    if "port" in fields:
        if body.port is None:
            raise HTTPException(status_code=422, detail="port is required")
        row.port = body.port
    if "security" in fields:
        if body.security is None:
            raise HTTPException(status_code=422, detail="security is required")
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
