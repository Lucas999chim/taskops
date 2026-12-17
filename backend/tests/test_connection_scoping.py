"""Team scoping for connection lists, writes, draft/publish, and team deletion."""

from __future__ import annotations

import pytest

from app.config import get_settings
from app.database import get_session_factory
from app.services.access import visible_connection_team_ids
from app.services.operators.registry import registry
from app.services.rbac import Actor
from tests.rbac_helpers import (
    add_team_member,
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    login,
    publish_task,
)

CONNECTION_LISTS = (
    "/data-sources",
    "/hosts",
    "/http-connections",
    "/smtp-connections",
)

_UNSET = object()


def _body(kind: str, name: str, team_id: object = _UNSET) -> dict:
    if kind == "/data-sources":
        body = {
            "name": name,
            "jdbc_url": "jdbc:postgresql://db.internal:5432/app",
            "username": "db-user",
        }
    elif kind == "/hosts":
        body = {"name": name, "hostname": "10.0.0.5", "port": 2222, "username": "ops"}
    elif kind == "/http-connections":
        body = {"name": name, "base_url": "https://billing.internal/v1", "username": "api"}
    else:
        body = {
            "name": name,
            "host": "smtp.internal",
            "port": 587,
            "security": "starttls",
            "username": "mailer",
            "from_address": "ops@example.com",
        }
    if team_id is not _UNSET:
        body["team_id"] = team_id
    return body


def _seed_connections(
    client, prefix: str, *, team_id: object = _UNSET
) -> dict[str, dict[str, object]]:
    seeded: dict[str, dict[str, object]] = {}
    for kind in CONNECTION_LISTS:
        name = f"{prefix}-{kind.strip('/')}"
        response = client.post(kind, json=_body(kind, name, team_id))
        assert response.status_code == 201, response.text
        row = response.json()
        seeded[kind] = {"id": int(row["id"]), "name": name}
    return seeded


def _node(operator: str, key: str, value: object, node_id: str = "n") -> dict:
    return {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": {key: value},
    }


def _definition(*nodes: dict) -> dict:
    return {"nodes": list(nodes), "edges": []}


def _editor(client, username: str, folder_id: int) -> dict[str, str]:
    create_local_user(client, username)
    grant_folder_acl(client, folder_id, username, "Editor")
    return login(client, username)


def _refs(response) -> list[dict]:
    assert response.status_code == 200, response.text
    rows = response.json()
    assert all(set(row) == {"id", "name"} for row in rows), rows
    return rows


def test_team_scoped_lists_filter_all_four_kinds_and_membership_is_live(client):
    team_a = create_team(client, "Team A")
    team_b = create_team(client, "Team B")
    global_rows = _seed_connections(client, "global")
    team_a_rows = _seed_connections(client, "team-a", team_id=team_a)

    # Admins still see every connection, with full payloads including scope.
    for kind in CONNECTION_LISTS:
        response = client.get(kind)
        assert response.status_code == 200, response.text
        by_name = {row["name"]: row for row in response.json()}
        global_row = by_name[global_rows[kind]["name"]]
        assert global_row["team_id"] is None
        assert global_row["team_name"] is None
        scoped_row = by_name[team_a_rows[kind]["name"]]
        assert scoped_row["team_id"] == team_a
        assert scoped_row["team_name"] == "Team A"

    folder_id = create_folder(client, "Scoped folder")
    editor_a_headers = _editor(client, "editor-a", folder_id)
    editor_b_headers = _editor(client, "editor-b", folder_id)
    team_admin_headers = _editor(client, "team-admin-a", folder_id)
    member = add_team_member(client, team_a, "editor-a")
    add_team_member(client, team_a, "team-admin-a", is_team_admin=True)
    add_team_member(client, team_b, "editor-b")

    # Team A editor (and a team admin, who is also a member) sees Global + Team A.
    for headers in (editor_a_headers, team_admin_headers):
        for kind in CONNECTION_LISTS:
            rows = _refs(client.get(kind, headers=headers))
            expected = {
                (global_rows[kind]["id"], global_rows[kind]["name"]),
                (team_a_rows[kind]["id"], team_a_rows[kind]["name"]),
            }
            assert {(row["id"], row["name"]) for row in rows} == expected, kind

    # Team B editor only sees Global, never Team A's connection names or ids.
    for kind in CONNECTION_LISTS:
        rows = _refs(client.get(kind, headers=editor_b_headers))
        assert rows == [global_rows[kind]], kind

    # Removing the member takes effect on the next request with the same session.
    removed = client.delete(
        f"/teams/{team_a}/members/{member['id']}", headers=client.headers
    )
    assert removed.status_code == 204, removed.text
    for kind in CONNECTION_LISTS:
        rows = _refs(client.get(kind, headers=editor_a_headers))
        assert rows == [global_rows[kind]], kind


def test_viewer_runner_operator_and_service_accounts_stay_forbidden(client):
    team_a = create_team(client, "Makers")
    _seed_connections(client, "global")
    _seed_connections(client, "team-a", team_id=team_a)
    folder_id = create_folder(client, "No conn reads")
    task_id = publish_task(client, "no-conn-task", folder_id=folder_id)
    add_team_member(client, team_a, "viewer")

    for username, role in (("viewer", "Viewer"), ("runner", "Runner"), ("operator", "Operator")):
        create_local_user(client, username)
        grant_folder_acl(client, folder_id, username, role)
        headers = login(client, username)
        for kind in CONNECTION_LISTS:
            response = client.get(kind, headers=headers)
            assert response.status_code == 403, (username, kind, response.text)

    created = client.post("/service-accounts", json={"name": "etl", "dag_ids": [task_id]})
    assert created.status_code == 201, created.text
    token = client.post(
        "/auth/token",
        json={
            "client_id": created.json()["client_id"],
            "client_secret": created.json()["client_secret"],
        },
    )
    assert token.status_code == 200, token.text
    headers = {"Authorization": f"Bearer {token.json()['access_token']}"}
    for kind in CONNECTION_LISTS:
        response = client.get(kind, headers=headers)
        assert response.status_code == 403, (kind, response.text)


def test_create_and_update_team_scope_validation_and_audit(client):
    team_a = create_team(client, "Payments")
    for kind in CONNECTION_LISTS:
        name = f"scoped-{kind.strip('/')}"
        missing = client.post(kind, json=_body(kind, f"{name}-missing", 999_999))
        assert missing.status_code == 422, (kind, missing.text)

        created = client.post(kind, json=_body(kind, name, team_a))
        assert created.status_code == 201, created.text
        row = created.json()
        assert row["team_id"] == team_a
        assert row["team_name"] == "Payments"
        row_id = row["id"]

        global_row = client.post(kind, json=_body(kind, f"{name}-global")).json()
        assert global_row["team_id"] is None
        assert global_row["team_name"] is None

        patched = client.patch(f"{kind}/{global_row['id']}", json={"team_id": team_a})
        assert patched.status_code == 200, patched.text
        assert patched.json()["team_id"] == team_a
        assert patched.json()["team_name"] == "Payments"

        # Renaming without team_id keeps the current scope.
        renamed = client.patch(f"{kind}/{row_id}", json={"name": f"{name}-renamed"})
        assert renamed.status_code == 200, renamed.text
        assert renamed.json()["team_id"] == team_a
        assert renamed.json()["team_name"] == "Payments"

        bad_patch = client.patch(f"{kind}/{row_id}", json={"team_id": 999_999})
        assert bad_patch.status_code == 422, (kind, bad_patch.text)
        unchanged = client.get(kind).json()
        assert {item["id"]: item for item in unchanged}[row_id]["team_id"] == team_a

        cleared = client.patch(f"{kind}/{row_id}", json={"team_id": None})
        assert cleared.status_code == 200, cleared.text
        assert cleared.json()["team_id"] is None
        assert cleared.json()["team_name"] is None

    audits = client.get("/audits?limit=200").json()["items"]
    created_audits = [row for row in audits if row["action"] == "connection_created"]
    updated_audits = [row for row in audits if row["action"] == "connection_updated"]
    assert len(created_audits) >= 8
    assert len(updated_audits) >= 12
    scoped_audit = next(
        row
        for row in updated_audits
        if row["detail"]["kind"] == "data_source"
        and row["detail"].get("team_id") == team_a
        and "team_id" in row["detail"]["changed_fields"]
    )
    assert scoped_audit["resource_type"] == "connection"
    assert scoped_audit["detail"]["team_name"] == "Payments"
    assert all(
        row["detail"]["kind"] in {"data_source", "host", "http_connection", "smtp_connection"}
        for row in created_audits
    )


def test_connection_team_id_rejects_bool_and_string(client):
    team_a = create_team(client, "Strict Team")
    for kind in CONNECTION_LISTS:
        name = f"strict-{kind.strip('/')}"
        created = client.post(kind, json=_body(kind, name, team_a))
        assert created.status_code == 201, created.text
        row_id = created.json()["id"]

        for invalid in (True, False, "1"):
            bad_create = client.post(kind, json=_body(kind, f"{name}-bad", invalid))
            assert bad_create.status_code == 422, (kind, invalid, bad_create.text)
            bad_patch = client.patch(f"{kind}/{row_id}", json={"team_id": invalid})
            assert bad_patch.status_code == 422, (kind, invalid, bad_patch.text)

        rows = client.get(kind).json()
        assert f"{name}-bad" not in {item["name"] for item in rows}
        assert {item["id"]: item for item in rows}[row_id]["team_id"] == team_a

        cleared = client.patch(f"{kind}/{row_id}", json={"team_id": None})
        assert cleared.status_code == 200, cleared.text
        assert cleared.json()["team_id"] is None

        rebound = client.patch(f"{kind}/{row_id}", json={"team_id": team_a})
        assert rebound.status_code == 200, rebound.text
        assert rebound.json()["team_id"] == team_a

        explicit = client.post(kind, json=_body(kind, f"{name}-explicit", team_a))
        assert explicit.status_code == 201, explicit.text
        assert explicit.json()["team_id"] == team_a

        explicit_global = client.post(kind, json=_body(kind, f"{name}-null", None))
        assert explicit_global.status_code == 201, explicit_global.text
        assert explicit_global.json()["team_id"] is None


def test_editor_cannot_add_or_rebind_foreign_team_connections(client):
    team_a = create_team(client, "Team A")
    team_b = create_team(client, "Team B")
    team_a_rows = _seed_connections(client, "team-a", team_id=team_a)
    global_rows = _seed_connections(client, "global")
    team_a_data_source = client.post(
        "/data-sources",
        json=_body("/data-sources", "team-a-second-db", team_a),
    )
    assert team_a_data_source.status_code == 201, team_a_data_source.text
    second_source = team_a_data_source.json()

    folder_id = create_folder(client, "Team B workspace")
    editor_b = _editor(client, "editor-b", folder_id)
    add_team_member(client, team_b, "editor-b")

    task = client.post(
        "/dags", json={"name": "team-b task", "folder_id": folder_id}
    )
    assert task.status_code == 201, task.text
    task_id = int(task.json()["id"])

    # Every kind refuses a new foreign-team reference on save draft.
    for kind in CONNECTION_LISTS:
        operator, key = {
            "/data-sources": ("sql_execute", "data_source"),
            "/hosts": ("ssh", "host"),
            "/http-connections": ("http", "http_connection"),
            "/smtp-connections": ("send_email", "smtp_connection"),
        }[kind]
        name = team_a_rows[kind]["name"]
        by_name = client.put(
            f"/dags/{task_id}/draft",
            headers=editor_b,
            json={"definition": _definition(_node(operator, key, name))},
        )
        assert by_name.status_code == 403, (kind, by_name.text)
        assert name not in by_name.text
        assert "not available to your team" in by_name.json()["detail"]

        by_id = client.put(
            f"/dags/{task_id}/draft",
            headers=editor_b,
            json={"definition": _definition(_node(operator, key, team_a_rows[kind]["id"]))},
        )
        assert by_id.status_code == 403, (kind, by_id.text)

        # Global connections, by name or id, stay writable.
        ok = client.put(
            f"/dags/{task_id}/draft",
            headers=editor_b,
            json={"definition": _definition(_node(operator, key, global_rows[kind]["name"]))},
        )
        assert ok.status_code == 200, (kind, ok.text)

    # Publishing a definition that introduces a foreign-team reference is blocked.
    blocked_publish = client.post(
        f"/dags/{task_id}/versions",
        headers=editor_b,
        json={
            "definition": _definition(
                _node("sql_execute", "data_source", team_a_rows["/data-sources"]["id"])
            )
        },
    )
    assert blocked_publish.status_code == 403, blocked_publish.text

    # A global draft can be saved and published by the same editor.
    global_definition = _definition(
        _node("sql_execute", "data_source", global_rows["/data-sources"]["name"], "sql"),
        _node("bash", "command", "true", "bash"),
    )
    saved = client.put(
        f"/dags/{task_id}/draft", headers=editor_b, json={"definition": global_definition}
    )
    assert saved.status_code == 200, saved.text
    published = client.post(
        f"/dags/{task_id}/versions",
        headers=editor_b,
        json={"definition": global_definition},
    )
    assert published.status_code == 201, published.text

    # Re-binding the existing node to another foreign-team connection is blocked.
    rebound = _definition(
        _node("sql_execute", "data_source", second_source["id"], "sql"),
        _node("bash", "command", "true", "bash"),
    )
    rejected = client.put(
        f"/dags/{task_id}/draft", headers=editor_b, json={"definition": rebound}
    )
    assert rejected.status_code == 403, rejected.text


def test_editor_keeps_existing_foreign_team_reference_but_cannot_change_it(client):
    team_a = create_team(client, "Team A")
    team_b = create_team(client, "Team B")
    restricted = _seed_connections(client, "restricted", team_id=team_a)
    second_source_response = client.post(
        "/data-sources", json=_body("/data-sources", "restricted-second", team_a)
    )
    assert second_source_response.status_code == 201, second_source_response.text
    second_source = second_source_response.json()
    folder_id = create_folder(client, "Shared editing folder")
    editor_b = _editor(client, "editor-b", folder_id)
    add_team_member(client, team_b, "editor-b")

    task = client.post("/dags", json={"name": "pre-bound task", "folder_id": folder_id})
    assert task.status_code == 201, task.text
    task_id = int(task.json()["id"])

    # Admin publishes a version that already references Team A's connection
    # without ever saving a draft, so the published version is the baseline.
    published = client.post(
        f"/dags/{task_id}/versions",
        json={
            "definition": _definition(
                _node("sql_execute", "data_source", restricted["/data-sources"]["name"], "sql"),
                _node("bash", "command", "echo old", "shell"),
            )
        },
    )
    assert published.status_code == 201, published.text

    # Team B editor edits another node and keeps the already-bound node as-is.
    edited = _definition(
        _node("sql_execute", "data_source", restricted["/data-sources"]["name"], "sql"),
        _node("bash", "command", "echo new", "shell"),
    )
    saved = client.put(
        f"/dags/{task_id}/draft", headers=editor_b, json={"definition": edited}
    )
    assert saved.status_code == 200, saved.text
    republished = client.post(
        f"/dags/{task_id}/versions", headers=editor_b, json={"definition": edited}
    )
    assert republished.status_code == 201, republished.text

    # Editing the bound node's non-connection field is also allowed.
    edited_sql = _definition(
        _node(
            "sql_execute",
            "data_source",
            restricted["/data-sources"]["id"],
            "sql",
        )
        | {"config": {"data_source": restricted["/data-sources"]["id"], "sql": "SELECT 2"}},
        _node("bash", "command", "echo new", "shell"),
    )
    saved_again = client.put(
        f"/dags/{task_id}/draft", headers=editor_b, json={"definition": edited_sql}
    )
    assert saved_again.status_code == 200, saved_again.text

    # Adding a second node that points at a foreign-team connection is blocked.
    added_node = _definition(
        _node("sql_execute", "data_source", restricted["/data-sources"]["id"], "sql"),
        _node("bash", "command", "echo new", "shell"),
        _node("sql_execute", "data_source", restricted["/data-sources"]["name"], "sql2"),
    )
    blocked_node = client.put(
        f"/dags/{task_id}/draft", headers=editor_b, json={"definition": added_node}
    )
    assert blocked_node.status_code == 403, blocked_node.text

    # Changing the existing binding to another Team A connection is blocked,
    # on both save draft and publish.
    rebinding = _definition(
        _node("sql_execute", "data_source", second_source["id"], "sql"),
        _node("bash", "command", "echo new", "shell"),
    )
    assert client.put(
        f"/dags/{task_id}/draft", headers=editor_b, json={"definition": rebinding}
    ).status_code == 403
    assert client.post(
        f"/dags/{task_id}/versions", headers=editor_b, json={"definition": rebinding}
    ).status_code == 403

    # Removing the reference entirely is allowed because it grants nothing.
    cleared = _definition(
        _node("sql_execute", "data_source", "", "sql"),
        _node("bash", "command", "echo new", "shell"),
    )
    assert client.put(
        f"/dags/{task_id}/draft", headers=editor_b, json={"definition": cleared}
    ).status_code == 200


def test_global_admin_can_bind_any_team_connection(client):
    team_a = create_team(client, "Team A")
    restricted = _seed_connections(client, "restricted", team_id=team_a)
    task = client.post("/dags", json={"name": "admin task"})
    assert task.status_code == 201, task.text
    task_id = int(task.json()["id"])
    definition = _definition(
        _node("sql_execute", "data_source", restricted["/data-sources"]["name"], "sql")
    )
    assert client.put(f"/dags/{task_id}/draft", json={"definition": definition}).status_code == 200
    assert client.post(
        f"/dags/{task_id}/versions", json={"definition": definition}
    ).status_code == 201


PLUGIN_SOURCE = '''
MANIFEST = {
    "id": "scoped_query",
    "label": "Scoped Query",
    "category": "Custom",
    "description": "Connection parameter for scope tests.",
    "params": [
        {
            "name": "source",
            "label": "Source",
            "type": "connection",
            "connection_kind": "data_source",
            "required": True,
        }
    ],
}


def run(params, ctx):
    return {}
'''


def test_plugin_connection_parameters_are_scoped(client, tmp_path, monkeypatch):
    directory = tmp_path / "plugins"
    directory.mkdir()
    (directory / "scoped_query.py").write_text(PLUGIN_SOURCE, encoding="utf-8")
    monkeypatch.setenv("TASKOPS_PLUGINS_DIR", str(directory))
    get_settings.cache_clear()
    registry.reset()
    try:
        team_a = create_team(client, "Team A")
        team_b = create_team(client, "Team B")
        team_a_source = client.post(
            "/data-sources", json=_body("/data-sources", "team-a-db", team_a)
        ).json()
        global_source = client.post(
            "/data-sources", json=_body("/data-sources", "global-db")
        ).json()
        folder_id = create_folder(client, "Plugin folder")
        editor_b = _editor(client, "plugin-editor", folder_id)
        add_team_member(client, team_b, "plugin-editor")
        task = client.post("/dags", json={"name": "plugin task", "folder_id": folder_id})
        task_id = int(task.json()["id"])

        foreign = _definition(
            _node("scoped_query", "source", team_a_source["id"])
        )
        rejected = client.put(
            f"/dags/{task_id}/draft", headers=editor_b, json={"definition": foreign}
        )
        assert rejected.status_code == 403, rejected.text
        assert team_a_source["name"] not in rejected.text

        allowed = _definition(_node("scoped_query", "source", global_source["name"]))
        accepted = client.put(
            f"/dags/{task_id}/draft", headers=editor_b, json={"definition": allowed}
        )
        assert accepted.status_code == 200, accepted.text
    finally:
        registry.reset()
        monkeypatch.delenv("TASKOPS_PLUGINS_DIR", raising=False)
        get_settings.cache_clear()


def test_deleting_a_team_with_scoped_connections_returns_409_and_never_downgrades(client):
    team_a = create_team(client, "Team A")
    team_b = create_team(client, "Team B")
    add_team_member(client, team_a, "member-a")
    scoped = _seed_connections(client, "private", team_id=team_a)

    refused = client.delete(f"/teams/{team_a}")
    assert refused.status_code == 409, refused.text
    detail = refused.json()["detail"]
    assert set(detail["connections"][0]) == {"kind", "id", "name"}
    assert {row["name"] for row in detail["connections"]} == {
        scoped[kind]["name"] for kind in CONNECTION_LISTS
    }
    assert {row["kind"] for row in detail["connections"]} == {
        "data_source",
        "host",
        "http_connection",
        "smtp_connection",
    }
    for row in detail["connections"]:
        assert row["name"] in detail["message"]

    # The team, its membership, and every connection scope stay untouched.
    teams = {row["id"]: row for row in client.get("/teams").json()}
    assert team_a in teams
    assert [member["username"] for member in teams[team_a]["members"]] == ["member-a"]
    for kind in CONNECTION_LISTS:
        rows = {row["id"]: row for row in client.get(kind).json()}
        row = rows[scoped[kind]["id"]]
        assert row["team_id"] == team_a
        assert row["team_name"] == "Team A"

    # Clearing the scope of one connection still leaves the others blocking.
    first_kind = "/data-sources"
    assert client.patch(
        f"{first_kind}/{scoped[first_kind]['id']}", json={"team_id": None}
    ).status_code == 200
    still_refused = client.delete(f"/teams/{team_a}")
    assert still_refused.status_code == 409, still_refused.text
    remaining = {row["name"] for row in still_refused.json()["detail"]["connections"]}
    assert remaining == {
        scoped[kind]["name"] for kind in CONNECTION_LISTS if kind != first_kind
    }

    for kind in CONNECTION_LISTS:
        if kind == first_kind:
            continue
        cleared = client.patch(f"{kind}/{scoped[kind]['id']}", json={"team_id": None})
        assert cleared.status_code == 200, cleared.text
    deleted = client.delete(f"/teams/{team_a}")
    assert deleted.status_code == 204, deleted.text
    assert team_a not in {row["id"] for row in client.get("/teams").json()}
    # Unrelated teams remain deletable.
    assert client.delete(f"/teams/{team_b}").status_code == 204


def test_visible_connection_team_ids_helper(client):
    team_a = create_team(client, "Team A")
    create_local_user(client, "member")
    create_local_user(client, "team-lead")
    add_team_member(client, team_a, "member")
    add_team_member(client, team_a, "team-lead", is_team_admin=True)
    with get_session_factory()() as session:
        assert visible_connection_team_ids(
            session, Actor(username="admin", role="admin", auth_source="local", is_global_admin=True)
        ) is None
        assert visible_connection_team_ids(
            session, Actor(username="dev", role="developer", auth_source="local")
        ) is None
        assert visible_connection_team_ids(
            session, Actor(username="member", role="user", auth_source="local")
        ) == {team_a}
        assert visible_connection_team_ids(
            session, Actor(username="team-lead", role="user", auth_source="local")
        ) == {team_a}
        assert visible_connection_team_ids(
            session, Actor(username="outsider", role="user", auth_source="local")
        ) == set()
        assert visible_connection_team_ids(
            session, Actor(username="", role="user", auth_source="local")
        ) == set()
        assert visible_connection_team_ids(
            session,
            Actor(
                username="member",
                role="service",
                auth_source="service",
                service_account_id=1,
            ),
        ) == set()


def _sql_definition(value: object, node_id: str = "sql") -> dict:
    return {
        "nodes": [
            {
                "id": node_id,
                "display_name": "SQL",
                "operator": "sql_execute",
                "config": {"data_source": value, "sql": "SELECT 1"},
            }
        ],
        "edges": [],
    }


def test_editor_cannot_bypass_scope_through_debug_dry_run_or_try_run(client):
    from sqlalchemy import select

    from app.models.dag_version import DagVersion
    from app.models.run import Run

    team_a = create_team(client, "Team A")
    team_b = create_team(client, "Team B")
    foreign_source = client.post(
        "/data-sources", json=_body("/data-sources", "team-a-db", team_a)
    ).json()
    global_source = client.post(
        "/data-sources", json=_body("/data-sources", "global-db")
    ).json()
    folder_id = create_folder(client, "Execution folder")
    editor_b = _editor(client, "exec-editor", folder_id)
    add_team_member(client, team_b, "exec-editor")
    task = client.post("/dags", json={"name": "exec task", "folder_id": folder_id})
    task_id = int(task.json()["id"])

    for path, body in (
        ("debug", {"definition": _sql_definition(foreign_source["id"])}),
        ("dry-run", {"definition": _sql_definition(foreign_source["name"])}),
        (
            "try-run",
            {"node_id": "sql", "definition": _sql_definition(foreign_source["id"])},
        ),
    ):
        rejected = client.post(f"/dags/{task_id}/{path}", headers=editor_b, json=body)
        assert rejected.status_code == 403, (path, rejected.text)
        assert foreign_source["name"] not in rejected.text
        assert "not available to your team" in rejected.json()["detail"]

    with get_session_factory()() as session:
        assert session.scalars(select(DagVersion).where(DagVersion.dag_id == task_id)).all() == []
        assert session.scalars(select(Run).where(Run.dag_id == task_id)).all() == []

    # A Global connection stays available through the same entry points.
    allowed = client.post(
        f"/dags/{task_id}/dry-run",
        headers=editor_b,
        json={"definition": _sql_definition(global_source["id"])},
    )
    assert allowed.status_code == 201, allowed.text


TEMPLATEABLE_PLUGIN_SOURCE = '''
MANIFEST = {
    "id": "scoped_template",
    "label": "Scoped Template",
    "category": "Custom",
    "description": "Connection parameter that must not be templateable.",
    "params": [
        {
            "name": "source",
            "label": "Source",
            "type": "connection",
            "connection_kind": "data_source",
            "required": True,
            "templateable": True,
        }
    ],
}


def run(params, ctx):
    return {}
'''

DYNAMIC_LOOKUP_PLUGIN_SOURCE = '''
MANIFEST = {
    "id": "dynamic_lookup",
    "label": "Dynamic Lookup",
    "category": "Custom",
    "description": "Resolves a connection from a templated string at runtime.",
    "params": [
        {
            "name": "source",
            "label": "Source",
            "type": "string",
            "templateable": True,
            "required": True,
        }
    ],
}


def run(params, ctx):
    from taskops import get_connection
    connection = get_connection(params["source"], kind="data_source")
    rows = connection.query("SELECT 42 AS n")
    print("DYNAMIC_QUERY_RAN " + str(len(rows)))
    return {}
'''


def _install_plugin(tmp_path, monkeypatch, name: str, source: str) -> None:
    directory = tmp_path / "plugins"
    directory.mkdir(exist_ok=True)
    (directory / name).write_text(source, encoding="utf-8")
    monkeypatch.setenv("TASKOPS_PLUGINS_DIR", str(directory))
    get_settings.cache_clear()
    registry.reset()


def _connection_default_plugin_source(plugin_id: str, default: object) -> str:
    manifest = {
        "id": plugin_id,
        "label": plugin_id,
        "category": "Custom",
        "description": "Connection parameter default validation.",
        "params": [
            {
                "name": "source",
                "label": "Source",
                "type": "connection",
                "connection_kind": "data_source",
                "default": default,
            }
        ],
    }
    return f"MANIFEST = {manifest!r}\n\ndef run(params, ctx):\n    return {{}}\n"


def _restore_plugins(monkeypatch) -> None:
    registry.reset()
    monkeypatch.delenv("TASKOPS_PLUGINS_DIR", raising=False)
    get_settings.cache_clear()


def test_templateable_connection_parameter_manifest_is_rejected(
    client, tmp_path, monkeypatch
):
    _install_plugin(
        tmp_path, monkeypatch, "scoped_template.py", TEMPLATEABLE_PLUGIN_SOURCE
    )
    try:
        response = client.get("/operators/catalog")
        assert response.status_code == 200, response.text
        body = response.json()
        assert "scoped_template" not in {row["id"] for row in body["operators"]}
        errors = {row["file"]: row["error"] for row in body["errors"]}
        assert "scoped_template.py" in errors
        assert "cannot be templateable" in errors["scoped_template.py"]
    finally:
        _restore_plugins(monkeypatch)


@pytest.mark.parametrize("default", ["warehouse", 7, None])
def test_connection_default_accepts_reference_forms(default):
    from app.services.operators.plugin_runner import validate_manifest

    plugin_id, _, params = validate_manifest(
        {
            "id": "connection_default_ok",
            "label": "Connection Default OK",
            "params": [
                {
                    "name": "source",
                    "label": "Source",
                    "type": "connection",
                    "connection_kind": "data_source",
                    "default": default,
                }
            ],
        }
    )
    assert plugin_id == "connection_default_ok"
    assert params[0].default == default


@pytest.mark.parametrize(
    "default",
    [
        ["{{ var.pick }}"],
        {"id": "{{ var.pick }}"},
        {"{{ var.pick }}": "warehouse"},
        [{"id": ["prefix", "{{ var.pick }}"]}],
    ],
)
def test_nested_connection_default_template_manifest_is_rejected(
    client, tmp_path, monkeypatch, default
):
    plugin_id = "nested_connection_default"
    _install_plugin(
        tmp_path,
        monkeypatch,
        f"{plugin_id}.py",
        _connection_default_plugin_source(plugin_id, default),
    )
    try:
        response = client.get("/operators/catalog")
        assert response.status_code == 200, response.text
        body = response.json()
        assert plugin_id not in {row["id"] for row in body["operators"]}
        errors = {row["file"]: row["error"] for row in body["errors"]}
        assert errors[f"{plugin_id}.py"] == (
            "param source connection default cannot contain a template"
        )
    finally:
        _restore_plugins(monkeypatch)


@pytest.mark.parametrize("default", [["warehouse"], {"id": "warehouse"}, True])
def test_non_reference_connection_default_manifest_is_rejected(
    client, tmp_path, monkeypatch, default
):
    plugin_id = "invalid_connection_default"
    _install_plugin(
        tmp_path,
        monkeypatch,
        f"{plugin_id}.py",
        _connection_default_plugin_source(plugin_id, default),
    )
    try:
        response = client.get("/operators/catalog")
        assert response.status_code == 200, response.text
        body = response.json()
        assert plugin_id not in {row["id"] for row in body["operators"]}
        errors = {row["file"]: row["error"] for row in body["errors"]}
        assert errors[f"{plugin_id}.py"] == (
            "param source connection default must be a connection name or id"
        )
    finally:
        _restore_plugins(monkeypatch)


def test_templateable_connection_parameter_is_blocked_across_all_entry_points(
    client, tmp_path, monkeypatch
):
    from sqlalchemy import select

    from app.models.dag_version import DagVersion
    from app.models.run import Run

    _install_plugin(
        tmp_path, monkeypatch, "scoped_template.py", TEMPLATEABLE_PLUGIN_SOURCE
    )
    try:
        team_a = create_team(client, "Team A")
        team_b = create_team(client, "Team B")
        foreign = client.post(
            "/data-sources", json=_body("/data-sources", "team-a-db", team_a)
        ).json()
        folder_id = create_folder(client, "Template folder")
        editor_b = _editor(client, "template-editor", folder_id)
        add_team_member(client, team_b, "template-editor")
        task = client.post(
            "/dags", json={"name": "template task", "folder_id": folder_id}
        )
        assert task.status_code == 201, task.text
        task_id = int(task.json()["id"])
        definition = {
            "nodes": [
                {
                    "id": "lookup",
                    "display_name": "lookup",
                    "operator": "scoped_template",
                    "config": {"source": "{{ var.pick }}"},
                }
            ],
            "edges": [],
            "variables": [{"name": "pick", "value": str(foreign["id"])}],
        }

        attempts = (
            (
                "draft",
                lambda: client.put(
                    f"/dags/{task_id}/draft",
                    headers=editor_b,
                    json={"definition": definition},
                ),
            ),
            (
                "publish",
                lambda: client.post(
                    f"/dags/{task_id}/versions",
                    headers=editor_b,
                    json={"definition": definition},
                ),
            ),
            (
                "debug",
                lambda: client.post(
                    f"/dags/{task_id}/debug",
                    headers=editor_b,
                    json={"definition": definition},
                ),
            ),
            (
                "dry-run",
                lambda: client.post(
                    f"/dags/{task_id}/dry-run",
                    headers=editor_b,
                    json={"definition": definition},
                ),
            ),
        )
        for label, call in attempts:
            rejected = call()
            assert rejected.status_code == 403, (label, rejected.text)
            assert "fixed connection reference" in rejected.json()["detail"], label
            assert foreign["name"] not in rejected.text, label

        # The rejected manifest disables the plugin, so try-run also refuses
        # the definition before creating a version snapshot or a run.
        try_run = client.post(
            f"/dags/{task_id}/try-run",
            headers=editor_b,
            json={"node_id": "lookup", "definition": definition},
        )
        assert try_run.status_code == 400, try_run.text
        assert "node is not an operator" in try_run.json()["detail"]

        with get_session_factory()() as session:
            assert (
                session.scalars(
                    select(DagVersion).where(DagVersion.dag_id == task_id)
                ).all()
                == []
            )
            assert (
                session.scalars(select(Run).where(Run.dag_id == task_id)).all()
                == []
            )
    finally:
        _restore_plugins(monkeypatch)


def test_placeholder_in_connection_field_is_blocked_for_loaded_plugin(
    client, tmp_path, monkeypatch
):
    from sqlalchemy import select

    from app.models.dag_version import DagVersion
    from app.models.run import Run

    _install_plugin(tmp_path, monkeypatch, "scoped_query.py", PLUGIN_SOURCE)
    try:
        team_a = create_team(client, "Team A")
        team_b = create_team(client, "Team B")
        foreign = client.post(
            "/data-sources", json=_body("/data-sources", "team-a-db", team_a)
        ).json()
        folder_id = create_folder(client, "Loaded plugin folder")
        editor_b = _editor(client, "loaded-editor", folder_id)
        add_team_member(client, team_b, "loaded-editor")
        task = client.post(
            "/dags", json={"name": "loaded task", "folder_id": folder_id}
        )
        assert task.status_code == 201, task.text
        task_id = int(task.json()["id"])
        definition = {
            "nodes": [
                {
                    "id": "lookup",
                    "display_name": "lookup",
                    "operator": "scoped_query",
                    "config": {"source": "{{ input.pick }}"},
                }
            ],
            "edges": [],
        }
        calls = (
            (
                "draft",
                lambda: client.put(
                    f"/dags/{task_id}/draft",
                    headers=editor_b,
                    json={"definition": definition},
                ),
            ),
            (
                "publish",
                lambda: client.post(
                    f"/dags/{task_id}/versions",
                    headers=editor_b,
                    json={"definition": definition},
                ),
            ),
            (
                "debug",
                lambda: client.post(
                    f"/dags/{task_id}/debug",
                    headers=editor_b,
                    json={"definition": definition},
                ),
            ),
            (
                "dry-run",
                lambda: client.post(
                    f"/dags/{task_id}/dry-run",
                    headers=editor_b,
                    json={"definition": definition},
                ),
            ),
            (
                "try-run",
                lambda: client.post(
                    f"/dags/{task_id}/try-run",
                    headers=editor_b,
                    json={"node_id": "lookup", "definition": definition},
                ),
            ),
        )
        for label, call in calls:
            rejected = call()
            assert rejected.status_code == 403, (label, rejected.text)
            assert "fixed connection reference" in rejected.json()["detail"], label
            assert foreign["name"] not in rejected.text, label

        with get_session_factory()() as session:
            assert (
                session.scalars(
                    select(DagVersion).where(DagVersion.dag_id == task_id)
                ).all()
                == []
            )
            assert (
                session.scalars(select(Run).where(Run.dag_id == task_id)).all()
                == []
            )
    finally:
        _restore_plugins(monkeypatch)


def test_stored_published_versions_with_hidden_connection_are_denied(
    client, tmp_path, monkeypatch
):
    from sqlalchemy import select

    from app.models.dag_version import DagVersion
    from app.models.run import Run

    _install_plugin(tmp_path, monkeypatch, "scoped_query.py", PLUGIN_SOURCE)
    try:
        team_a = create_team(client, "Team A")
        team_b = create_team(client, "Team B")
        foreign = client.post(
            "/data-sources", json=_body("/data-sources", "team-a-db", team_a)
        ).json()
        folder_id = create_folder(client, "Legacy version folder")
        editor_b = _editor(client, "legacy-editor", folder_id)
        add_team_member(client, team_b, "legacy-editor")
        task = client.post(
            "/dags", json={"name": "legacy task", "folder_id": folder_id}
        )
        assert task.status_code == 201, task.text
        task_id = int(task.json()["id"])
        templated_definition = {
            "nodes": [
                {
                    "id": "lookup",
                    "display_name": "lookup",
                    "operator": "scoped_query",
                    "config": {"source": "{{ var.pick }}"},
                }
            ],
            "edges": [],
            "variables": [{"name": "pick", "value": str(foreign["id"])}],
        }
        literal_definition = {
            "nodes": [
                {
                    "id": "lookup",
                    "display_name": "lookup",
                    "operator": "scoped_query",
                    "config": {"source": foreign["id"]},
                }
            ],
            "edges": [],
        }
        # Simulate versions published before the scope fix or by an unrestricted
        # actor: they bypass the save/publish check completely.
        with get_session_factory()() as session:
            first = DagVersion(
                dag_id=task_id,
                version=1,
                definition=templated_definition,
                published=True,
            )
            second = DagVersion(
                dag_id=task_id,
                version=2,
                definition=literal_definition,
                published=True,
            )
            session.add_all([first, second])
            session.commit()
            first_id = first.id
            second_id = second.id

        templated_calls = (
            (
                "debug",
                lambda: client.post(
                    f"/dags/{task_id}/debug",
                    headers=editor_b,
                    json={"dag_version_id": first_id},
                ),
            ),
            (
                "dry-run",
                lambda: client.post(
                    f"/dags/{task_id}/dry-run",
                    headers=editor_b,
                    json={"dag_version_id": first_id},
                ),
            ),
            (
                "try-run",
                lambda: client.post(
                    f"/dags/{task_id}/try-run",
                    headers=editor_b,
                    json={"node_id": "lookup", "dag_version_id": first_id},
                ),
            ),
            (
                "trigger",
                lambda: client.post(
                    f"/dags/{task_id}/trigger",
                    headers=editor_b,
                    json={"dag_version_id": first_id},
                ),
            ),
        )
        for label, call in templated_calls:
            rejected = call()
            assert rejected.status_code == 403, (label, rejected.text)
            assert "fixed connection reference" in rejected.json()["detail"], label

        literal_calls = (
            (
                "debug",
                lambda: client.post(
                    f"/dags/{task_id}/debug",
                    headers=editor_b,
                    json={"dag_version_id": second_id},
                ),
            ),
            (
                "dry-run",
                lambda: client.post(
                    f"/dags/{task_id}/dry-run",
                    headers=editor_b,
                    json={"dag_version_id": second_id},
                ),
            ),
            (
                "try-run",
                lambda: client.post(
                    f"/dags/{task_id}/try-run",
                    headers=editor_b,
                    json={"node_id": "lookup", "dag_version_id": second_id},
                ),
            ),
            (
                "trigger",
                lambda: client.post(
                    f"/dags/{task_id}/trigger",
                    headers=editor_b,
                    json={"dag_version_id": second_id},
                ),
            ),
        )
        for label, call in literal_calls:
            rejected = call()
            assert rejected.status_code == 403, (label, rejected.text)
            assert "not available to your team" in rejected.json()["detail"], label
            assert foreign["name"] not in rejected.text, label

        with get_session_factory()() as session:
            assert (
                len(
                    session.scalars(
                        select(DagVersion).where(DagVersion.dag_id == task_id)
                    ).all()
                )
                == 2
            )
            assert (
                session.scalars(select(Run).where(Run.dag_id == task_id)).all()
                == []
            )
    finally:
        _restore_plugins(monkeypatch)


def test_runtime_scope_helper_checks_final_connection_id(client):
    from app.services.connection_scope import (
        node_connection_scope_error,
        run_connection_team_ids,
    )

    team_a = create_team(client, "Team A")
    team_b = create_team(client, "Team B")
    foreign = client.post(
        "/data-sources", json=_body("/data-sources", "team-a-db", team_a)
    ).json()
    global_source = client.post(
        "/data-sources", json=_body("/data-sources", "global-db")
    ).json()
    create_local_user(client, "runtime-editor")
    add_team_member(client, team_b, "runtime-editor")
    with get_session_factory()() as session:
        allowed = run_connection_team_ids(
            session, triggered_by="runtime-editor", scheduled=False
        )
        assert allowed == frozenset({team_b})
        denied = node_connection_scope_error(
            session,
            allowed,
            node_id="sql",
            operator="sql_execute",
            config={"data_source": foreign["id"]},
        )
        assert denied == "sql: data source is not available to your team"
        assert (
            node_connection_scope_error(
                session,
                allowed,
                node_id="sql",
                operator="sql_execute",
                config={"data_source": global_source["id"]},
            )
            is None
        )
        placeholder = node_connection_scope_error(
            session,
            allowed,
            node_id="sql",
            operator="sql_execute",
            config={"data_source": "{{ var.pick }}"},
        )
        assert placeholder == "sql: data source must be a fixed connection reference"
        assert (
            run_connection_team_ids(
                session, triggered_by="runtime-editor", scheduled=True
            )
            is None
        )
        assert (
            run_connection_team_ids(
                session, triggered_by="local-admin", scheduled=False
            )
            is None
        )


def test_dynamic_connection_lookup_is_denied_at_runtime_by_team_scope(
    client,
    tmp_path,
    monkeypatch,
    pg_target,
    sequential_executor_for_legacy_tests,
):
    from app.worker import poll_once

    _install_plugin(
        tmp_path, monkeypatch, "dynamic_lookup.py", DYNAMIC_LOOKUP_PLUGIN_SOURCE
    )
    try:
        team_a = create_team(client, "Team A")
        team_b = create_team(client, "Team B")
        created = client.post(
            "/data-sources",
            json={
                "name": "team-a-live-db",
                "jdbc_url": pg_target.jdbc_url,
                "driver": "postgresql",
                "username": pg_target.username,
                "password": pg_target.password,
                "team_id": team_a,
            },
        )
        assert created.status_code == 201, created.text
        foreign = created.json()
        folder_id = create_folder(client, "Dynamic folder")
        editor_b = _editor(client, "dynamic-editor", folder_id)
        add_team_member(client, team_b, "dynamic-editor")
        task = client.post(
            "/dags", json={"name": "dynamic task", "folder_id": folder_id}
        )
        assert task.status_code == 201, task.text
        task_id = int(task.json()["id"])
        definition = {
            "nodes": [
                {
                    "id": "lookup",
                    "display_name": "lookup",
                    "operator": "dynamic_lookup",
                    "config": {"source": "{{ var.pick }}"},
                }
            ],
            "edges": [],
            "variables": [{"name": "pick", "value": str(foreign["id"])}],
        }

        # Debug executes on demand: the plugin renders {{ var.pick }} to the
        # foreign id, and the broker must refuse the final resolved row.
        debug = client.post(
            f"/dags/{task_id}/debug",
            headers=editor_b,
            json={"definition": definition},
        )
        assert debug.status_code == 201, debug.text
        debug_body = debug.json()
        assert debug_body["status"] == "failed", debug_body
        debug_attempt = next(
            row for row in debug_body["attempts"] if row["node_id"] == "lookup"
        )
        debug_log = client.get(
            f"/runs/{debug_body['id']}/attempts/{debug_attempt['id']}/log"
        ).json()["content"]
        assert "not available to your team" in debug_log, debug_log
        assert "DYNAMIC_QUERY_RAN" not in debug_log, debug_log

        # The same definition can be published, but a formal run is refused at
        # runtime before the hidden connection is opened or queried.
        published = client.post(
            f"/dags/{task_id}/versions",
            headers=editor_b,
            json={"definition": definition},
        )
        assert published.status_code == 201, published.text
        triggered = client.post(
            f"/dags/{task_id}/trigger",
            headers=editor_b,
            json={"dag_version_id": published.json()["id"]},
        )
        assert triggered.status_code == 201, triggered.text
        run_id = int(triggered.json()["id"])
        assert poll_once() == run_id
        run_body = client.get(f"/runs/{run_id}").json()
        assert run_body["status"] == "failed", run_body
        attempt = next(
            row for row in run_body["attempts"] if row["node_id"] == "lookup"
        )
        log = client.get(
            f"/runs/{run_id}/attempts/{attempt['id']}/log"
        ).json()["content"]
        assert "not available to your team" in log, log
        assert "DYNAMIC_QUERY_RAN" not in log, log
    finally:
        _restore_plugins(monkeypatch)
