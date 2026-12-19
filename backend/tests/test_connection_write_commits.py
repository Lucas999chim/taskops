"""Connection writes commit before the response leaves the server.

FastAPI runs the ``get_db`` teardown (and therefore its commit) after the
response has been sent. A handler that only flushes can return 201/204 to a
client whose immediate follow-up read then misses the change; this is the
connection-team-scope e2e flake where a newly created data source was absent
from the list refresh. These tests call each handler with a session and close
that session without another commit: a separate session must already see the
write.
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Callable

from sqlalchemy import select

from app.api.connection_routes import (
    create_data_source,
    create_host,
    create_http_connection,
    create_smtp_connection,
    delete_data_source,
    delete_host,
    delete_http_connection,
    delete_smtp_connection,
    update_data_source,
    update_host,
    update_http_connection,
    update_smtp_connection,
)
from app.database import get_session_factory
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
from app.services.rbac import Actor


def _request() -> SimpleNamespace:
    actor = Actor(
        username="local-admin",
        role="admin",
        auth_source="local",
        is_global_admin=True,
    )
    return SimpleNamespace(state=SimpleNamespace(actor=actor))


def _assert_create_update_delete_commit(
    *,
    model: type,
    create: Callable,
    create_body,
    update: Callable,
    update_body,
    delete: Callable,
    renamed: str,
) -> None:
    with get_session_factory()() as writer:
        created = create(create_body, _request(), writer)
    with get_session_factory()() as reader:
        row = reader.scalar(select(model).where(model.id == created["id"]))
        assert row is not None
        assert row.name == create_body.name

    with get_session_factory()() as writer:
        updated = update(created["id"], update_body, _request(), writer)
    assert updated["name"] == renamed
    with get_session_factory()() as reader:
        row = reader.scalar(select(model).where(model.id == created["id"]))
        assert row is not None
        assert row.name == renamed

    with get_session_factory()() as writer:
        delete(created["id"], _request(), writer)
    with get_session_factory()() as reader:
        assert reader.scalar(select(model).where(model.id == created["id"])) is None


def test_data_source_writes_commit_within_the_handler(client):
    _assert_create_update_delete_commit(
        model=DataSource,
        create=create_data_source,
        create_body=DataSourceCreate(
            name="commit-source",
            jdbc_url="jdbc:postgresql://db.internal:5432/app",
        ),
        update=update_data_source,
        update_body=DataSourceUpdate(name="commit-source-renamed"),
        delete=delete_data_source,
        renamed="commit-source-renamed",
    )


def test_host_writes_commit_within_the_handler(client):
    _assert_create_update_delete_commit(
        model=Host,
        create=create_host,
        create_body=HostCreate(name="commit-host", hostname="10.0.0.5", port=2222),
        update=update_host,
        update_body=HostUpdate(name="commit-host-renamed"),
        delete=delete_host,
        renamed="commit-host-renamed",
    )


def test_http_connection_writes_commit_within_the_handler(client):
    _assert_create_update_delete_commit(
        model=HttpConnection,
        create=create_http_connection,
        create_body=HttpConnectionCreate(
            name="commit-http",
            base_url="https://billing.internal/v1",
        ),
        update=update_http_connection,
        update_body=HttpConnectionUpdate(name="commit-http-renamed"),
        delete=delete_http_connection,
        renamed="commit-http-renamed",
    )


def test_smtp_connection_writes_commit_within_the_handler(client):
    _assert_create_update_delete_commit(
        model=SmtpConnection,
        create=create_smtp_connection,
        create_body=SmtpConnectionCreate(
            name="commit-smtp",
            host="smtp.internal",
            port=587,
            security="starttls",
            from_address="ops@example.com",
        ),
        update=update_smtp_connection,
        update_body=SmtpConnectionUpdate(name="commit-smtp-renamed"),
        delete=delete_smtp_connection,
        renamed="commit-smtp-renamed",
    )
