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
    delete_login_whitelist_entry,
)
from app.api.user_admin_routes import update_user_identity
from app.database import get_session_factory
from app.models.login_whitelist import LoginWhitelistEntry
from app.models.user_identity import UserIdentity
from app.schemas import LoginWhitelistCreate, UserIdentityUpdate
from app.services.rbac import Actor
from app.services.user_directory import ensure_identity


def _request() -> SimpleNamespace:
    actor = Actor(
        username="local-admin",
        role="admin",
        auth_source="local",
        is_global_admin=True,
    )
    return SimpleNamespace(state=SimpleNamespace(actor=actor))


def test_user_identity_admin_update_commits_within_the_handler(client):
    username = "commit-check-ldap-admin"
    with get_session_factory()() as writer:
        ensure_identity(writer, username, "ldap")
        writer.commit()

    with get_session_factory()() as writer:
        updated = update_user_identity(
            username,
            UserIdentityUpdate(is_global_admin=True),
            _request(),
            writer,
        )
    assert updated["is_global_admin"] is True
    with get_session_factory()() as reader:
        row = reader.scalar(
            select(UserIdentity).where(UserIdentity.username == username)
        )
        assert row is not None
        assert row.is_global_admin is True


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
