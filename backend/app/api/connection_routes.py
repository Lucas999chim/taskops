"""Data source, host, HTTP, and SMTP connection administration.

Writes commit before they return. The ``get_db`` dependency commits in its
teardown, which FastAPI runs after the response has been sent, so a client
that reads immediately after a 201/204 can otherwise observe the pre-write
state.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import (
    Int4Id,
    current_actor,
    require,
)
from app.database import get_db
from app.models.access import Team
from app.models.data_source import DataSource
from app.models.host import Host
from app.models.http_connection import HttpConnection
from app.models.smtp_connection import SmtpConnection
from app.schemas import (
    DataSourceCreate,
    DataSourceTest,
    DataSourceUpdate,
    HostCreate,
    HostTest,
    HostUpdate,
    HttpConnectionCreate,
    HttpConnectionTest,
    HttpConnectionUpdate,
    SmtpConnectionCreate,
    SmtpConnectionTest,
    SmtpConnectionUpdate,
)
from app.services.access import (
    can_read_connections,
    is_global_admin,
    visible_connection_team_ids,
)
from app.services.audit_log import CONNECTION_DELETED, append_audit
from app.services.connection_probe import (
    ProbeTargetMissing,
    probe_data_source,
    probe_data_source_draft,
    probe_host,
    probe_host_draft,
    probe_http,
    probe_http_draft,
    probe_smtp,
    probe_smtp_draft,
)
from app.services.connection_refs import ConnectionKind, referencing_tasks
from app.services.failure_alerts import (
    alert_referencing_tasks,
    clear_unbound_alert_references,
)
from app.services.rbac import Actor
from app.services.secrets import CredentialError, decrypt_secret, encrypt_secret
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


def _list_connection_rows(session: Session, model, actor: Actor) -> list:
    """Rows the actor may see: Global always, team-scoped only for own teams."""
    query = select(model).order_by(model.id.asc())
    team_ids = visible_connection_team_ids(session, actor)
    if team_ids is not None:
        if team_ids:
            query = query.where(
                or_(model.team_id.is_(None), model.team_id.in_(sorted(team_ids)))
            )
        else:
            query = query.where(model.team_id.is_(None))
    return list(session.scalars(query).all())


def _validated_team(session: Session, team_id: int | None) -> Team | None:
    if team_id is None:
        return None
    team = session.get(Team, team_id)
    if team is None:
        raise HTTPException(status_code=422, detail="team not found")
    return team


def _connection_audit_detail(
    kind: str,
    row: DataSource | Host | HttpConnection | SmtpConnection,
    *,
    changed_fields: list[str] | None = None,
) -> dict:
    team = row.team if row.team_id is not None else None
    detail: dict = {
        "kind": kind,
        "name": row.name,
        "team_id": row.team_id,
        "team_name": team.name if team is not None else None,
    }
    if changed_fields is not None:
        detail["changed_fields"] = changed_fields
    return detail


def _audit_connection(
    session: Session,
    actor: Actor,
    action: str,
    kind: str,
    row: DataSource | Host | HttpConnection | SmtpConnection,
    *,
    changed_fields: list[str] | None = None,
) -> None:
    append_audit(
        session,
        actor=actor.username,
        action=action,
        resource_type="connection",
        resource_id=str(row.id),
        detail=_connection_audit_detail(kind, row, changed_fields=changed_fields),
    )


def _empty_as_none(value: str | None) -> str | None:
    if value is None or value == "":
        return None
    return value


def _load_scoped_connection(
    session: Session,
    model,
    connection_id: int,
    actor: Actor,
    missing_detail: str,
):
    row = session.get(model, connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail=missing_detail)
    team_ids = visible_connection_team_ids(session, actor)
    if team_ids is not None and row.team_id is not None and row.team_id not in team_ids:
        raise HTTPException(status_code=403, detail="forbidden")
    return row


def _decrypt_optional(ciphertext: str | None) -> str | None:
    if not ciphertext:
        return None
    return decrypt_secret(ciphertext)


def _alert_delete_detail(
    tasks: list[dict[str, int | str]],
) -> dict[str, object]:
    count = len(tasks)
    suffix = "" if count == 1 else "s"
    return {
        "message": (
            f"connection is used by active failure alerts on {count} task{suffix}; "
            "disable or change those alerts before deleting it"
        ),
        "reference_count": count,
        "tasks": tasks,
    }


def _delete_connection(
    session: Session,
    row: DataSource | Host | HttpConnection | SmtpConnection,
    *,
    kind: ConnectionKind,
) -> None:
    tasks = referencing_tasks(session, kind=kind, row_id=row.id)
    alert_tasks = alert_referencing_tasks(session, kind=kind, row_id=row.id)
    if alert_tasks:
        detail = _alert_delete_detail(alert_tasks)
        if tasks:
            detail["definition_tasks"] = tasks
        raise HTTPException(status_code=409, detail=detail)
    if tasks:
        raise HTTPException(
            status_code=409,
            detail={"message": "connection is referenced by tasks", "tasks": tasks},
        )
    # Only dormant alert bindings remain; clear them so they cannot block the delete.
    clear_unbound_alert_references(session, kind=kind, row_id=row.id)
    row_id = row.id
    try:
        session.delete(row)
        session.flush()
    except IntegrityError:
        # A concurrent task save bound the connection after the count above.
        # The RESTRICT foreign key keeps alerts intact; report the fresh count.
        session.rollback()
        fresh_tasks = alert_referencing_tasks(session, kind=kind, row_id=row_id)
        if fresh_tasks:
            raise HTTPException(
                status_code=409, detail=_alert_delete_detail(fresh_tasks)
            ) from None
        raise HTTPException(
            status_code=409,
            detail={
                "message": "connection is referenced by tasks",
                "tasks": [],
            },
        ) from None


@router.post("/data-sources", status_code=201)
def create_data_source(
    body: DataSourceCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    team = _validated_team(session, body.team_id)
    row = DataSource(
        name=body.name,
        jdbc_url=body.jdbc_url,
        driver=body.driver,
        username=body.username,
        password_ref=None,
        password_ciphertext=encrypt_secret(body.password) if body.password else None,
        extra=body.extra,
        max_concurrency=body.max_concurrency,
        team=team,
    )
    _reject_driver_pair(row.driver, row.jdbc_url)
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="data source name already exists") from None
    _audit_connection(session, actor, "connection_created", "data_source", row)
    payload = data_source_payload(row)
    session.commit()
    return payload


@router.post("/hosts", status_code=201)
def create_host(body: HostCreate, request: Request, session: Session = Depends(get_db)) -> dict:
    actor = require(request, "write_connections")
    team = _validated_team(session, body.team_id)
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
        team=team,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="host name already exists") from None
    _audit_connection(session, actor, "connection_created", "host", row)
    payload = host_payload(row)
    session.commit()
    return payload


@router.get("/hosts")
def list_hosts(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = _require_connection_read(request, session)
    rows = _list_connection_rows(session, Host, actor)
    return _connection_list(actor, rows, host_payload)


@router.get("/data-sources")
def list_data_sources(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = _require_connection_read(request, session)
    rows = _list_connection_rows(session, DataSource, actor)
    return _connection_list(actor, rows, data_source_payload)


@router.patch("/data-sources/{source_id}")
def update_data_source(
    source_id: Int4Id,
    body: DataSourceUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    row = session.get(DataSource, source_id)
    if row is None:
        raise HTTPException(status_code=404, detail="data source not found")
    fields = body.model_fields_set
    if "team_id" in fields:
        row.team = _validated_team(session, body.team_id)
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
    _audit_connection(
        session, actor, "connection_updated", "data_source", row,
        changed_fields=sorted(fields),
    )
    payload = data_source_payload(row)
    session.commit()
    return payload


@router.patch("/hosts/{host_id}")
def update_host(
    host_id: Int4Id,
    body: HostUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    row = session.get(Host, host_id)
    if row is None:
        raise HTTPException(status_code=404, detail="host not found")
    fields = body.model_fields_set
    if "team_id" in fields:
        row.team = _validated_team(session, body.team_id)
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
    _audit_connection(
        session, actor, "connection_updated", "host", row,
        changed_fields=sorted(fields),
    )
    payload = host_payload(row)
    session.commit()
    return payload


@router.post("/data-sources/test")
def test_data_source_draft(
    body: DataSourceTest,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    password = body.password if body.password else None
    if body.connection_id is not None:
        row = _load_scoped_connection(
            session, DataSource, body.connection_id, actor, "data source not found"
        )
        if password is None:
            try:
                password = _decrypt_optional(row.password_ciphertext)
            except CredentialError:
                return {"ok": False, "error": "credential decrypt failed"}
    return probe_data_source_draft(
        driver=_empty_as_none(body.driver),
        jdbc_url=body.jdbc_url,
        username=_empty_as_none(body.username),
        password=password,
        extra=body.extra,
    )


@router.post("/data-sources/{source_id}/test")
def test_data_source(
    source_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    row = _load_scoped_connection(
        session, DataSource, source_id, actor, "data source not found"
    )
    try:
        return probe_data_source(session, source_id, row=row)
    except ProbeTargetMissing as exc:
        raise HTTPException(status_code=404, detail=exc.detail) from None


@router.post("/hosts/test")
def test_host_draft(
    body: HostTest,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    private_key = body.private_key if body.private_key and body.private_key.strip() else None
    password = body.password if body.password else None
    if body.connection_id is not None:
        row = _load_scoped_connection(
            session, Host, body.connection_id, actor, "host not found"
        )
        if private_key is None and password is None:
            try:
                private_key = _decrypt_optional(row.private_key_ciphertext)
                if private_key is not None and private_key.strip() == "":
                    private_key = None
                if private_key is None:
                    password = _decrypt_optional(row.password_ciphertext)
                    if password == "":
                        password = None
            except CredentialError:
                return {"ok": False, "error": "credential decrypt failed"}
    return probe_host_draft(
        hostname=body.hostname,
        port=body.port,
        username=_empty_as_none(body.username),
        private_key=private_key,
        password=password,
        extra=body.extra,
    )


@router.post("/hosts/{host_id}/test")
def test_host(
    host_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    row = _load_scoped_connection(session, Host, host_id, actor, "host not found")
    try:
        return probe_host(session, host_id, row=row)
    except ProbeTargetMissing as exc:
        raise HTTPException(status_code=404, detail=exc.detail) from None


@router.delete("/data-sources/{source_id}", status_code=204)
def delete_data_source(
    source_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    actor = require(request, "write_connections")
    row = session.get(DataSource, source_id)
    if row is None:
        raise HTTPException(status_code=404, detail="data source not found")
    resource_id = str(row.id)
    detail = _connection_audit_detail("data_source", row)
    _delete_connection(session, row, kind="data_source")
    append_audit(
        session,
        actor=actor.username,
        action=CONNECTION_DELETED,
        resource_type="connection",
        resource_id=resource_id,
        detail=detail,
    )
    session.commit()


@router.post("/http-connections", status_code=201)
def create_http_connection(
    body: HttpConnectionCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    team = _validated_team(session, body.team_id)
    row = HttpConnection(
        name=body.name,
        base_url=body.base_url,
        username=_empty_as_none(body.username),
        password_ciphertext=encrypt_secret(body.password) if body.password else None,
        max_concurrency=body.max_concurrency,
        team=team,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="http connection name already exists") from None
    _audit_connection(session, actor, "connection_created", "http_connection", row)
    payload = http_connection_payload(row)
    session.commit()
    return payload


@router.get("/http-connections")
def list_http_connections(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = _require_connection_read(request, session)
    rows = _list_connection_rows(session, HttpConnection, actor)
    return _connection_list(actor, rows, http_connection_payload)


@router.patch("/http-connections/{connection_id}")
def update_http_connection(
    connection_id: Int4Id,
    body: HttpConnectionUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    row = session.get(HttpConnection, connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail="http connection not found")
    fields = body.model_fields_set
    if "team_id" in fields:
        row.team = _validated_team(session, body.team_id)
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
    _audit_connection(
        session, actor, "connection_updated", "http_connection", row,
        changed_fields=sorted(fields),
    )
    payload = http_connection_payload(row)
    session.commit()
    return payload


@router.post("/http-connections/test")
def test_http_connection_draft(
    body: HttpConnectionTest,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    password = body.password if body.password else None
    if body.connection_id is not None:
        row = _load_scoped_connection(
            session, HttpConnection, body.connection_id, actor, "http connection not found"
        )
        if password is None:
            try:
                password = _decrypt_optional(row.password_ciphertext)
            except CredentialError:
                return {"ok": False, "error": "credential decrypt failed"}
    return probe_http_draft(
        base_url=body.base_url,
        username=_empty_as_none(body.username),
        password=password,
    )


@router.post("/http-connections/{connection_id}/test")
def test_http_connection(
    connection_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    row = _load_scoped_connection(
        session, HttpConnection, connection_id, actor, "http connection not found"
    )
    try:
        return probe_http(session, connection_id, row=row)
    except ProbeTargetMissing as exc:
        raise HTTPException(status_code=404, detail=exc.detail) from None


@router.delete("/http-connections/{connection_id}", status_code=204)
def delete_http_connection(
    connection_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    actor = require(request, "write_connections")
    row = session.get(HttpConnection, connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail="http connection not found")
    resource_id = str(row.id)
    detail = _connection_audit_detail("http_connection", row)
    _delete_connection(session, row, kind="http_connection")
    append_audit(
        session,
        actor=actor.username,
        action=CONNECTION_DELETED,
        resource_type="connection",
        resource_id=resource_id,
        detail=detail,
    )
    session.commit()


@router.delete("/hosts/{host_id}", status_code=204)
def delete_host(
    host_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    actor = require(request, "write_connections")
    row = session.get(Host, host_id)
    if row is None:
        raise HTTPException(status_code=404, detail="host not found")
    resource_id = str(row.id)
    detail = _connection_audit_detail("host", row)
    _delete_connection(session, row, kind="host")
    append_audit(
        session,
        actor=actor.username,
        action=CONNECTION_DELETED,
        resource_type="connection",
        resource_id=resource_id,
        detail=detail,
    )
    session.commit()


@router.post("/smtp-connections", status_code=201)
def create_smtp_connection(
    body: SmtpConnectionCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    team = _validated_team(session, body.team_id)
    row = SmtpConnection(
        name=body.name,
        host=body.host,
        port=body.port,
        security=body.security,
        username=_empty_as_none(body.username),
        password_ciphertext=encrypt_secret(body.password) if body.password else None,
        from_address=body.from_address,
        max_concurrency=body.max_concurrency,
        team=team,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="smtp connection name already exists") from None
    _audit_connection(session, actor, "connection_created", "smtp_connection", row)
    payload = smtp_connection_payload(row)
    session.commit()
    return payload


@router.get("/smtp-connections")
def list_smtp_connections(request: Request, session: Session = Depends(get_db)) -> list[dict]:
    actor = _require_connection_read(request, session)
    rows = _list_connection_rows(session, SmtpConnection, actor)
    return _connection_list(actor, rows, smtp_connection_payload)


@router.patch("/smtp-connections/{connection_id}")
def update_smtp_connection(
    connection_id: Int4Id,
    body: SmtpConnectionUpdate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    row = session.get(SmtpConnection, connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail="smtp connection not found")
    fields = body.model_fields_set
    if "team_id" in fields:
        row.team = _validated_team(session, body.team_id)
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
    _audit_connection(
        session, actor, "connection_updated", "smtp_connection", row,
        changed_fields=sorted(fields),
    )
    payload = smtp_connection_payload(row)
    session.commit()
    return payload


@router.post("/smtp-connections/test")
def test_smtp_connection_draft(
    body: SmtpConnectionTest,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    password = body.password if body.password else None
    if body.connection_id is not None:
        row = _load_scoped_connection(
            session, SmtpConnection, body.connection_id, actor, "smtp connection not found"
        )
        if password is None:
            try:
                password = _decrypt_optional(row.password_ciphertext)
            except CredentialError:
                return {"ok": False, "error": "credential decrypt failed"}
    return probe_smtp_draft(
        host=body.host,
        port=body.port,
        security=body.security,
        username=_empty_as_none(body.username),
        password=password,
        from_address=body.from_address,
    )


@router.post("/smtp-connections/{connection_id}/test")
def test_smtp_connection(
    connection_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "write_connections")
    row = _load_scoped_connection(
        session, SmtpConnection, connection_id, actor, "smtp connection not found"
    )
    try:
        return probe_smtp(session, connection_id, row=row)
    except ProbeTargetMissing as exc:
        raise HTTPException(status_code=404, detail=exc.detail) from None


@router.delete("/smtp-connections/{connection_id}", status_code=204)
def delete_smtp_connection(
    connection_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> None:
    actor = require(request, "write_connections")
    row = session.get(SmtpConnection, connection_id)
    if row is None:
        raise HTTPException(status_code=404, detail="smtp connection not found")
    resource_id = str(row.id)
    detail = _connection_audit_detail("smtp_connection", row)
    _delete_connection(session, row, kind="smtp_connection")
    append_audit(
        session,
        actor=actor.username,
        action=CONNECTION_DELETED,
        resource_type="connection",
        resource_id=resource_id,
        detail=detail,
    )
    session.commit()
