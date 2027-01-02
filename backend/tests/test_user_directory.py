"""Unified local/LDAP directory, login timestamps and enabled-account enforcement."""

from __future__ import annotations

from sqlalchemy import delete, select

from app.database import _migrate_schema, get_engine, get_session_factory
from app.models.user_identity import UserIdentity
from app.services.ldap_auth import set_directory
from tests.rbac_helpers import add_team_member, create_local_user, create_team


class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


def _login(client, username: str, password: str = "secret"):
    return client.post("/auth/login", json={"username": username, "password": password})


def _user(client, username: str) -> dict:
    response = client.get("/users")
    assert response.status_code == 200, response.text
    return next(row for row in response.json() if row["username"] == username)


def _ldap_user(client, username: str = "ldap-bob") -> None:
    set_directory(FakeDirectory({username: ("secret", [])}))
    assert client.post("/login-whitelist", json={"username": username}).status_code == 201
    logged = _login(client, username)
    assert logged.status_code == 200, logged.text


def test_local_user_can_be_created_with_teams(client):
    alpha = create_team(client, "Directory alpha")
    beta = create_team(client, "Directory beta")
    response = client.post(
        "/local-users",
        json={
            "username": "dir-teamed",
            "password": "secret",
            "is_global_admin": False,
            "team_ids": [beta, alpha, beta],
        },
    )
    assert response.status_code == 201, response.text
    assert response.json()["team_ids"] == [alpha, beta]

    teams = client.get("/teams").json()
    by_name = {team["name"]: team for team in teams}
    assert [member["username"] for member in by_name["Directory alpha"]["members"]] == [
        "dir-teamed"
    ]
    assert [member["username"] for member in by_name["Directory beta"]["members"]] == [
        "dir-teamed"
    ]

    missing = client.post(
        "/local-users",
        json={
            "username": "dir-no-team",
            "password": "secret",
            "team_ids": [999999],
        },
    )
    assert missing.status_code == 422
    assert missing.json()["detail"] == "team 999999 not found"


def test_local_user_is_listed_before_and_after_first_login(client):
    create_local_user(client, "dir-local")
    before = _user(client, "dir-local")
    assert before["auth_source"] == "local"
    assert before["first_login_at"] is None
    assert before["last_login_at"] is None
    assert before["is_active"] is True

    assert _login(client, "dir-local").status_code == 200
    after = _user(client, "dir-local")
    assert after["first_login_at"] is not None
    assert after["last_login_at"] is not None
    assert after["first_login_at"] == after["last_login_at"]

    assert _login(client, "dir-local").status_code == 200
    later = _user(client, "dir-local")
    assert later["first_login_at"] == after["first_login_at"]
    assert later["last_login_at"] >= after["last_login_at"]


def test_ldap_login_creates_an_ldap_identity(client):
    _ldap_user(client, "ldap-dir")
    row = _user(client, "ldap-dir")
    assert row["auth_source"] == "ldap"
    assert row["first_login_at"] is not None
    assert row["last_login_at"] is not None


def test_disabling_a_local_user_blocks_login_and_invalidates_the_session(client):
    create_local_user(client, "disabled-local")
    logged = _login(client, "disabled-local")
    assert logged.status_code == 200, logged.text
    token = logged.json()["token"]
    headers = {"Authorization": f"Bearer {token}"}

    disabled = client.patch("/users/disabled-local", json={"is_active": False})
    assert disabled.status_code == 200, disabled.text
    assert disabled.json()["is_active"] is False
    assert client.get("/auth/me", headers=headers).status_code == 401
    blocked = _login(client, "disabled-local")
    assert blocked.status_code == 403, blocked.text
    assert blocked.json()["detail"] == "account disabled"


def test_disabling_an_ldap_user_blocks_login_and_invalidates_the_session(client):
    _ldap_user(client, "ldap-disabled")
    logged = _login(client, "ldap-disabled")
    assert logged.status_code == 200, logged.text
    token = logged.json()["token"]
    headers = {"Authorization": f"Bearer {token}"}

    disabled = client.patch("/users/ldap-disabled", json={"is_active": False})
    assert disabled.status_code == 200, disabled.text
    assert client.get("/auth/me", headers=headers).status_code == 401
    blocked = _login(client, "ldap-disabled")
    assert blocked.status_code == 403, blocked.text
    assert blocked.json()["detail"] == "account disabled"


def test_admin_cannot_disable_the_built_in_local_admin_or_signed_in_account(client):
    self_disable = client.patch("/users/local-admin", json={"is_active": False})
    assert self_disable.status_code == 409, self_disable.text
    assert self_disable.json()["detail"] == "cannot disable the built-in local admin"

    set_directory(FakeDirectory({"ldap-admin": ("secret", [])}))
    assert client.post(
        "/login-whitelist", json={"username": "ldap-admin"}
    ).status_code == 201
    boss = _login(client, "ldap-admin")
    assert boss.status_code == 200, boss.text
    assert client.patch(
        "/users/ldap-admin", json={"is_global_admin": True}
    ).status_code == 200
    boss_headers = {"Authorization": f"Bearer {boss.json()['token']}"}

    # Built-in local admin cannot be demoted even when another admin exists.
    demote_builtin = client.patch(
        "/users/local-admin", json={"is_global_admin": False}, headers=boss_headers
    )
    assert demote_builtin.status_code == 409, demote_builtin.text
    assert demote_builtin.json()["detail"] == "cannot demote the built-in local admin"

    # Self-disable is rejected for ldap-admin as well.
    own = client.patch(
        "/users/ldap-admin", json={"is_active": False}, headers=boss_headers
    )
    assert own.status_code == 409, own.text
    assert own.json()["detail"] == "cannot disable the signed-in account"

    # The built-in local admin cannot be disabled even when another active
    # Global Admin exists. Demoting the other admin leaves only the built-in
    # admin, which cannot be demoted either.
    disabled_builtin = client.patch(
        "/users/local-admin", json={"is_active": False}, headers=boss_headers
    )
    assert disabled_builtin.status_code == 409, disabled_builtin.text
    assert (
        disabled_builtin.json()["detail"]
        == "cannot disable the built-in local admin"
    )
    # Demote ldap-admin so subsequent tests keep a single clean built-in admin.
    assert client.patch(
        "/users/ldap-admin", json={"is_global_admin": False}, headers=boss_headers
    ).status_code == 200


def test_cannot_demote_the_last_active_global_admin(client):
    user_id = create_local_user(client, "solo-admin", is_global_admin=True)
    headers = {"Authorization": f"Bearer {_login(client, 'solo-admin').json()['token']}"}
    with get_session_factory()() as session:
        builtin = session.scalar(
            select(UserIdentity).where(UserIdentity.username == "local-admin")
        )
        assert builtin is not None
        builtin.is_active = False
        session.commit()
    try:
        demote = client.patch(
            "/users/solo-admin", json={"is_global_admin": False}, headers=headers
        )
        assert demote.status_code == 409, demote.text
        assert demote.json()["detail"] == "cannot demote the last active global admin"
        demote_local = client.patch(
            f"/local-users/{user_id}", json={"is_global_admin": False}, headers=headers
        )
        assert demote_local.status_code == 409, demote_local.text
        assert demote_local.json()["detail"] == "cannot demote the last active global admin"
        delete_last = client.delete(f"/local-users/{user_id}", headers=headers)
        assert delete_last.status_code == 409, delete_last.text
        # Deleting self hits self-delete guard; verify last-admin disable guard
        # directly when a different admin disables the sole active admin? No,
        # solo-admin cannot disable itself either.
        disable_self = client.patch(
            "/users/solo-admin", json={"is_active": False}, headers=headers
        )
        assert disable_self.status_code == 409, disable_self.text
        assert disable_self.json()["detail"] == "cannot disable the signed-in account"
    finally:
        with get_session_factory()() as session:
            builtin = session.scalar(
                select(UserIdentity).where(UserIdentity.username == "local-admin")
            )
            if builtin is not None:
                builtin.is_active = True
                session.commit()


def test_local_user_admin_flag_stays_synced_between_endpoints(client):
    user_id = create_local_user(client, "sync-local", is_global_admin=False)
    assert _user(client, "sync-local")["is_global_admin"] is False

    promoted = client.patch("/users/sync-local", json={"is_global_admin": True})
    assert promoted.status_code == 200, promoted.text
    assert promoted.json()["is_global_admin"] is True
    local_rows = client.get("/local-users").json()
    assert next(row for row in local_rows if row["id"] == user_id)["is_global_admin"] is True

    demoted = client.patch(f"/local-users/{user_id}", json={"is_global_admin": False})
    assert demoted.status_code == 200, demoted.text
    assert _user(client, "sync-local")["is_global_admin"] is False


def test_migration_backfills_the_directory_for_existing_local_users(client):
    create_local_user(client, "backfill-local")
    with get_session_factory()() as session:
        session.execute(
            delete(UserIdentity).where(UserIdentity.username == "backfill-local")
        )
        session.commit()
    with get_engine().begin() as connection:
        _migrate_schema(connection)
    with get_session_factory()() as session:
        row = session.scalar(
            select(UserIdentity).where(UserIdentity.username == "backfill-local")
        )
    assert row is not None
    assert row.auth_source == "local"
    assert row.is_active is True


def test_removing_a_team_member_keeps_the_directory_and_session(client):
    create_local_user(client, "team-local")
    local_login = _login(client, "team-local")
    assert local_login.status_code == 200, local_login.text
    local_headers = {"Authorization": f"Bearer {local_login.json()['token']}"}
    local_first = _user(client, "team-local")["first_login_at"]
    team_id = create_team(client, "Membership only")
    local_member = add_team_member(client, team_id, "team-local")
    removed = client.delete(f"/teams/{team_id}/members/{local_member['id']}")
    assert removed.status_code == 204, removed.text
    assert client.get("/auth/me", headers=local_headers).status_code == 200
    local_after = _user(client, "team-local")
    assert local_after["first_login_at"] == local_first
    assert local_after["is_active"] is True

    _ldap_user(client, "team-ldap")
    ldap_login = _login(client, "team-ldap")
    assert ldap_login.status_code == 200, ldap_login.text
    ldap_headers = {"Authorization": f"Bearer {ldap_login.json()['token']}"}
    ldap_first = _user(client, "team-ldap")["first_login_at"]
    ldap_member = add_team_member(client, team_id, "team-ldap")
    removed = client.delete(f"/teams/{team_id}/members/{ldap_member['id']}")
    assert removed.status_code == 204, removed.text
    assert client.get("/auth/me", headers=ldap_headers).status_code == 200
    ldap_after = _user(client, "team-ldap")
    assert ldap_after["first_login_at"] == ldap_first
    assert ldap_after["auth_source"] == "ldap"


def test_deleting_a_local_user_removes_the_directory_row_and_session(client):
    user_id = create_local_user(client, "deleted-local")
    logged = _login(client, "deleted-local")
    assert logged.status_code == 200, logged.text
    headers = {"Authorization": f"Bearer {logged.json()['token']}"}
    assert client.get("/auth/me", headers=headers).status_code == 200

    deleted = client.delete(f"/local-users/{user_id}")
    assert deleted.status_code == 204, deleted.text
    assert all(row["username"] != "deleted-local" for row in client.get("/users").json())
    assert client.get("/auth/me", headers=headers).status_code == 401


def test_deleting_local_user_clears_team_memberships_and_acls(client):
    from app.models.access import FolderAcl, TaskAcl, TeamMember
    from tests.rbac_helpers import create_folder, grant_folder_acl, grant_task_acl

    user_id = create_local_user(client, "orphan-local")
    team_id = create_team(client, "Orphan Cleanup Team")
    add_team_member(client, team_id, "orphan-local")

    folder_id = create_folder(client, "Orphan Cleanup Folder")
    grant_folder_acl(client, folder_id, "orphan-local", "Viewer")
    task = client.post("/dags", json={"name": "Orphan Cleanup Task", "concurrency": 1})
    assert task.status_code == 201, task.text
    dag_id = int(task.json()["id"])
    grant_task_acl(client, dag_id, "orphan-local", "Editor")

    deleted = client.delete(f"/local-users/{user_id}")
    assert deleted.status_code == 204, deleted.text

    with get_session_factory()() as session:
        assert (
            session.scalars(
                select(TeamMember).where(TeamMember.username == "orphan-local")
            ).all()
            == []
        )
        assert (
            session.scalars(
                select(FolderAcl).where(
                    FolderAcl.subject_type == "user",
                    FolderAcl.subject_id == "orphan-local",
                )
            ).all()
            == []
        )
        assert (
            session.scalars(
                select(TaskAcl).where(
                    TaskAcl.subject_type == "user",
                    TaskAcl.subject_id == "orphan-local",
                )
            ).all()
            == []
        )

    # Recreating the same username must not inherit any old ACL or team membership.
    create_local_user(client, "orphan-local")
    logged = _login(client, "orphan-local")
    assert logged.status_code == 200, logged.text
    headers = {"Authorization": f"Bearer {logged.json()['token']}"}
    assert client.get("/dags", headers=headers).json() == []
    assert client.get(f"/dags/{dag_id}", headers=headers).status_code == 403
    assert client.get("/teams", headers=headers).json() == []
