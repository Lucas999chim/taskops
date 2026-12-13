"""Identity writes commit before the response leaves the server.

FastAPI runs a yield dependency's teardown (the ``get_db`` commit) after the
response has been sent. A handler that only flushes can return 201/204 to a
client whose immediate follow-up read then misses the change; this is exactly
the e2e LDAP mapping flake. These tests call each handler with a session and
close that session without another commit: a separate session must already
see the write.
"""

from __future__ import annotations

from types import SimpleNamespace

from sqlalchemy import select

from app.api.identity_routes import (
    create_login_whitelist_entry,
    create_role_mapping,
    delete_login_whitelist_entry,
    delete_role_mapping,
)
from app.database import get_session_factory
from app.models.login_whitelist import LoginWhitelistEntry
from app.models.role_mapping import RoleMapping
from app.schemas import LoginWhitelistCreate, RoleMappingCreate
from app.services.rbac import Actor


def _request() -> SimpleNamespace:
    actor = Actor(
        username="local-admin",
        role="admin",
        auth_source="local",
        is_global_admin=True,
    )
    return SimpleNamespace(state=SimpleNamespace(actor=actor))


def test_role_mapping_create_and_delete_commit_within_the_handler(client):
    group = "commit-check-ldap"
    with get_session_factory()() as writer:
        created = create_role_mapping(
            RoleMappingCreate(ldap_group=group, role="developer"),
            _request(),
            writer,
        )
    assert created["ldap_group"] == group
    with get_session_factory()() as reader:
        row = reader.scalar(
            select(RoleMapping).where(RoleMapping.ldap_group == group)
        )
        assert row is not None
        mapping_id = row.id

    with get_session_factory()() as writer:
        delete_role_mapping(mapping_id, _request(), writer)
    with get_session_factory()() as reader:
        assert (
            reader.scalar(select(RoleMapping).where(RoleMapping.id == mapping_id))
            is None
        )


def test_login_whitelist_create_and_delete_commit_within_the_handler(client):
    username = "commit-check-user"
    with get_session_factory()() as writer:
        created = create_login_whitelist_entry(
            LoginWhitelistCreate(username=username), _request(), writer
        )
    assert created["username"] == username
    with get_session_factory()() as reader:
        row = reader.scalar(
            select(LoginWhitelistEntry).where(
                LoginWhitelistEntry.username == username
            )
        )
        assert row is not None
        entry_id = row.id

    with get_session_factory()() as writer:
        delete_login_whitelist_entry(entry_id, _request(), writer)
    with get_session_factory()() as reader:
        assert (
            reader.scalar(
                select(LoginWhitelistEntry).where(
                    LoginWhitelistEntry.id == entry_id
                )
            )
            is None
        )
