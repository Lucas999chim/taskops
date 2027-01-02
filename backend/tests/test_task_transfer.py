"""Task JSON export/import and Clone: portability, scope, safety, and audit."""

from __future__ import annotations

import json

import pytest
from sqlalchemy import select

from app.database import get_session_factory
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from tests.rbac_helpers import (
    add_team_member,
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    grant_task_acl,
    login,
)

SECRET = "P@ssw0rd-not-for-export-9f3a"
PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----secret-key-material-----END PRIVATE KEY-----"


def _data_source(client, name: str, *, team_id: int | None = None) -> dict:
    body = {
        "name": name,
        "jdbc_url": "jdbc:postgresql://db.internal:5432/app",
        "username": "db-user",
        "password": SECRET,
    }
    if team_id is not None:
        body["team_id"] = team_id
    response = client.post("/data-sources", json=body)
    assert response.status_code == 201, response.text
    row = response.json()
    return {"id": int(row["id"]), "name": name}


def _host(client, name: str, *, team_id: int | None = None) -> dict:
    body = {
        "name": name,
        "hostname": "10.0.0.5",
        "port": 22,
        "username": "ops",
        "password": SECRET,
        "private_key": PRIVATE_KEY,
    }
    if team_id is not None:
        body["team_id"] = team_id
    response = client.post("/hosts", json=body)
    assert response.status_code == 201, response.text
    row = response.json()
    return {"id": int(row["id"]), "name": name}


def _http(client, name: str, *, team_id: int | None = None) -> dict:
    body = {
        "name": name,
        "base_url": "https://billing.internal/v1",
        "username": "api",
        "password": SECRET,
    }
    if team_id is not None:
        body["team_id"] = team_id
    response = client.post("/http-connections", json=body)
    assert response.status_code == 201, response.text
    row = response.json()
    return {"id": int(row["id"]), "name": name}


def _smtp(client, name: str, *, team_id: int | None = None) -> dict:
    body = {
        "name": name,
        "host": "smtp.internal",
        "port": 587,
        "security": "starttls",
        "username": "mailer",
        "password": SECRET,
        "from_address": "ops@example.com",
    }
    if team_id is not None:
        body["team_id"] = team_id
    response = client.post("/smtp-connections", json=body)
    assert response.status_code == 201, response.text
    row = response.json()
    return {"id": int(row["id"]), "name": name}


def _bash(command: str, node_id: str = "write") -> dict:
    return {
        "id": node_id,
        "display_name": node_id.title(),
        "operator": "bash",
        "config": {"command": command},
    }


def _sql_node(data_source: str | int, node_id: str = "db") -> dict:
    return {
        "id": node_id,
        "display_name": "Query",
        "operator": "sql_execute",
        "config": {"data_source": data_source, "sql": "SELECT 1"},
    }


def _definition(*nodes: dict) -> dict:
    return {"nodes": list(nodes), "edges": []}


def _full_definition(connections: dict[str, dict]) -> dict:
    return _definition(
        {
            "id": "start",
            "display_name": "Start",
            "operator": "start",
            "config": {},
        },
        _sql_node(str(connections["data_source"]["id"])),
        {
            "id": "host",
            "display_name": "Host",
            "operator": "ssh",
            "config": {"host": str(connections["host"]["id"]), "command": "true"},
        },
        {
            "id": "http",
            "display_name": "HTTP",
            "operator": "http",
            "config": {
                "http_connection": str(connections["http_connection"]["id"]),
                "method": "GET",
                "path": "/",
            },
        },
        {
            "id": "mail",
            "display_name": "Mail",
            "operator": "send_email",
            "config": {"smtp_connection": str(connections["smtp_connection"]["id"])},
        },
    )


def _create_task(client, name: str, **extra) -> int:
    body = {"name": name, "concurrency": 1, **extra}
    response = client.post("/dags", json=body)
    assert response.status_code == 201, response.text
    return int(response.json()["id"])


def _publish(client, dag_id: int, definition: dict, **extra) -> dict:
    response = client.post(
        f"/dags/{dag_id}/versions", json={"definition": definition, **extra}
    )
    assert response.status_code == 201, response.text
    return response.json()


def _save_draft(client, dag_id: int, definition: dict) -> dict:
    response = client.put(f"/dags/{dag_id}/draft", json={"definition": definition})
    assert response.status_code == 200, response.text
    return response.json()


def _export(client, dag_id: int, **params) -> dict:
    response = client.get(f"/dags/{dag_id}/export", params=params)
    assert response.status_code == 200, response.text
    return response.json()


def _nested_keys(value: object) -> set[str]:
    keys: set[str] = set()
    if isinstance(value, dict):
        for key, item in value.items():
            keys.add(str(key))
            keys.update(_nested_keys(item))
    elif isinstance(value, list):
        for item in value:
            keys.update(_nested_keys(item))
    return keys


def _db_dag(dag_id: int) -> Dag:
    with get_session_factory()() as session:
        row = session.get(Dag, dag_id)
        assert row is not None
        session.expunge(row)
        return row


def _db_versions(dag_id: int) -> list[DagVersion]:
    with get_session_factory()() as session:
        rows = session.scalars(
            select(DagVersion).where(DagVersion.dag_id == dag_id)
        ).all()
        for row in rows:
            session.expunge(row)
        return list(rows)


def _audits(client, action: str) -> list[dict]:
    response = client.get("/audits", params={"action": action})
    assert response.status_code == 200, response.text
    return list(response.json()["items"])


def test_export_defaults_to_active_and_contains_no_secrets(client):
    connections = {
        "data_source": _data_source(client, "Prod DB"),
        "host": _host(client, "Prod Host"),
        "http_connection": _http(client, "Prod API"),
        "smtp_connection": _smtp(client, "Prod Mail"),
    }
    dag_id = _create_task(
        client,
        "Prod Sync",
        description="Daily warehouse sync",
        concurrency=3,
        pass_output_to_downstream=True,
    )
    _publish(client, dag_id, _full_definition(connections))
    saved = client.put(
        f"/dags/{dag_id}/schedule",
        json={
            "enabled": True,
            "cron": "0 9 * * *",
            "timezone": "Asia/Macau",
            "catch_up": False,
        },
    )
    assert saved.status_code == 200, saved.text

    response = client.get(f"/dags/{dag_id}/export")
    assert response.status_code == 200, response.text
    assert (
        response.headers["content-disposition"]
        == 'attachment; filename="prod-sync.taskops.json"'
    )
    document = response.json()
    assert set(document) == {
        "schema_version",
        "exported_at",
        "task",
        "definition",
        "connection_refs",
        "task_refs",
        "failure_alerts",
    }
    assert document["task_refs"] == {}
    assert document["failure_alerts"] == {
        "alert_on_failure": False,
        "email_enabled": False,
        "email_to": [],
        "email_cc": [],
        "email_bcc": [],
        "webhook_enabled": False,
        "webhook_path": "",
        "sla_seconds": None,
        "smtp_connection": None,
        "http_connection": None,
    }
    assert document["schema_version"] == 1
    assert document["exported_at"].endswith("Z")
    assert document["task"] == {
        "name": "Prod Sync",
        "description": "Daily warehouse sync",
        "concurrency": 3,
        "pass_output_to_downstream": True,
        "is_enabled": True,
        "schedule_enabled": True,
        "schedule_cron": "0 9 * * *",
        "schedule_daily_time": None,
        "schedule_timezone": "Asia/Macau",
        "schedule_start": None,
        "schedule_end": None,
        "schedule_catch_up": False,
    }
    assert len(document["definition"]["nodes"]) == 5

    refs = document["connection_refs"]
    assert all(set(entry) == {"kind", "name"} for entry in refs.values())
    assert sorted((entry["kind"], entry["name"]) for entry in refs.values()) == sorted(
        (kind, row["name"]) for kind, row in connections.items()
    )
    # The first referenced id stays under the plain id key for compatibility.
    assert refs[str(connections["data_source"]["id"])] == {
        "kind": "data_source",
        "name": "Prod DB",
    }

    assert SECRET not in response.text
    assert PRIVATE_KEY not in response.text
    all_keys = _nested_keys(document)
    assert not all_keys & {
        "password",
        "password_ciphertext",
        "private_key",
        "private_key_ciphertext",
        "token",
        "client_secret",
    }


def test_export_sources_and_task_permissions(client):
    dag_id = _create_task(client, "Source Picker")
    draft_one = _definition(_bash("echo draft-one"))
    _save_draft(client, dag_id, draft_one)
    # Draft-only task: default is the draft; explicit active is 404.
    assert _export(client, dag_id)["definition"] == draft_one
    assert _export(client, dag_id, source="draft")["definition"] == draft_one
    missing_active = client.get(f"/dags/{dag_id}/export", params={"source": "active"})
    assert missing_active.status_code == 404

    active_version = _publish(client, dag_id, _definition(_bash("echo active")))
    draft_two = _definition(_bash("echo draft-two"))
    _save_draft(client, dag_id, draft_two)
    # Default now prefers the active published version.
    assert _export(client, dag_id)["definition"] == _definition(_bash("echo active"))
    assert _export(client, dag_id, source="draft")["definition"] == draft_two
    by_version = _export(
        client, dag_id, source="version", version_id=active_version["id"]
    )
    assert by_version["definition"] == _definition(_bash("echo active"))

    other_id = _create_task(client, "Other Source")
    other_version = _publish(client, other_id, _definition(_bash("echo other")))
    wrong_version = client.get(
        f"/dags/{dag_id}/export",
        params={"source": "version", "version_id": other_version["id"]},
    )
    assert wrong_version.status_code == 404
    no_version_id = client.get(
        f"/dags/{dag_id}/export", params={"source": "version"}
    )
    assert no_version_id.status_code == 400
    missing = client.get("/dags/999999/export")
    assert missing.status_code == 404

    create_local_user(client, "export-viewer")
    grant_task_acl(client, dag_id, "export-viewer", "Viewer")
    viewer_headers = login(client, "export-viewer")
    # A default Viewer lacks task.view_dag and cannot export the graph.
    denied_viewer = client.get(f"/dags/{dag_id}/export", headers=viewer_headers)
    assert denied_viewer.status_code == 403, denied_viewer.text

    export_reader = client.post(
        "/roles",
        json={
            "name": "Export Dag Reader",
            "permissions": ["task.view", "task.view_dag"],
        },
    )
    assert export_reader.status_code == 201, export_reader.text
    create_local_user(client, "export-dag-reader")
    grant_task_acl(client, dag_id, "export-dag-reader", "Export Dag Reader")
    reader_headers = login(client, "export-dag-reader")
    allowed = client.get(f"/dags/{dag_id}/export", headers=reader_headers)
    assert allowed.status_code == 200, allowed.text

    create_local_user(client, "export-outsider")
    outsider_headers = login(client, "export-outsider")
    denied = client.get(f"/dags/{dag_id}/export", headers=outsider_headers)
    assert denied.status_code == 403

    # A custom role holding task.edit without task.view may still export.
    role = client.post("/roles", json={"name": "Export Editor Only", "permissions": ["task.edit"]})
    assert role.status_code == 201, role.text
    create_local_user(client, "export-editor-only")
    grant_task_acl(client, dag_id, "export-editor-only", "Export Editor Only")
    editor_headers = login(client, "export-editor-only")
    editor_export = client.get(f"/dags/{dag_id}/export", headers=editor_headers)
    assert editor_export.status_code == 200, editor_export.text


def test_import_preview_commit_schedule_safety_and_audit(client):
    connections = {
        "data_source": _data_source(client, "Import DB"),
        "host": _host(client, "Import Host"),
        "http_connection": _http(client, "Import API"),
        "smtp_connection": _smtp(client, "Import Mail"),
    }
    source_id = _create_task(
        client,
        "Export Source",
        description="Source description",
        concurrency=4,
        pass_output_to_downstream=True,
    )
    definition = _full_definition(connections)
    _publish(client, source_id, definition)
    saved_schedule = client.put(
        f"/dags/{source_id}/schedule",
        json={
            "enabled": True,
            "cron": "15 7 * * *",
            "timezone": "Asia/Macau",
            "catch_up": False,
        },
    )
    assert saved_schedule.status_code == 200, saved_schedule.text
    exported = _export(client, source_id)
    folder_id = create_folder(client, "Import Folder")

    preview = client.post(
        "/dags/import",
        json={
            "document": exported,
            "name": "Imported Copy",
            "folder_id": folder_id,
            "dry_run": True,
        },
    )
    assert preview.status_code == 200, preview.text
    preview_body = preview.json()
    assert preview_body["dry_run"] is True
    assert "id" not in preview_body
    assert preview_body["name"] == "Imported Copy"
    assert preview_body["folder_id"] == folder_id
    assert preview_body["nodes_count"] == 5
    assert preview_body["edges_count"] == 0
    assert preview_body["matched_connections"] == 4
    assert preview_body["warnings"] == {
        "missing_connections": [],
        "missing_tasks": [],
        "missing_variables": [],
        "missing_plugins": [],
    }
    assert preview_body["schedule_enabled"] is False
    assert preview_body["published"] is False
    assert len(preview_body["definition"]["nodes"]) == 5
    # Preview must not create a task.
    list_names = {row["name"] for row in client.get("/dags").json()}
    assert "Imported Copy" not in list_names

    commit = client.post(
        "/dags/import",
        json={
            "document": exported,
            "name": "Imported Copy",
            "folder_id": folder_id,
            "dry_run": False,
        },
    )
    assert commit.status_code == 201, commit.text
    body = commit.json()
    new_id = int(body["id"])
    assert new_id != source_id
    assert body["dry_run"] is False
    assert body["folder_id"] == folder_id
    assert body["published"] is False
    assert body["schedule_enabled"] is False
    assert body["warnings"] == {
        "missing_connections": [],
        "missing_tasks": [],
        "missing_variables": [],
        "missing_plugins": [],
    }
    assert body["definition"] == preview_body["definition"]

    detail = client.get(f"/dags/{new_id}").json()
    assert detail["name"] == "Imported Copy"
    assert detail["description"] == "Source description"
    assert detail["concurrency"] == 4
    assert detail["published"] is False
    assert detail["schedule_enabled"] is False
    assert detail["folder_id"] == folder_id

    schedule = client.get(f"/dags/{new_id}/schedule").json()
    assert schedule["enabled"] is False
    assert schedule["cron"] == "15 7 * * *"
    assert schedule["timezone"] == "Asia/Macau"
    assert schedule["catch_up"] is False
    assert schedule["updated_at"] is None
    assert schedule["next_run_at"] is None

    draft = client.get(f"/dags/{new_id}/draft").json()["definition"]
    assert draft == preview_body["definition"]
    assert client.get(f"/dags/{new_id}/versions").json() == []
    row = _db_dag(new_id)
    assert row.schedule_enabled is False
    assert row.schedule_cursor is None
    assert row.schedule_updated_at is None
    assert row.active_version_id is None
    assert row.draft_definition is not None
    assert _db_versions(new_id) == []

    audits = _audits(client, "task_imported")
    match = [item for item in audits if item["resource_id"] == str(new_id)]
    assert len(match) == 1
    assert match[0]["actor"] == "local-admin"
    assert match[0]["resource_type"] == "dag"
    assert match[0]["detail"]["name"] == "Imported Copy"
    assert match[0]["detail"]["schedule_enabled"] is False
    assert match[0]["detail"]["nodes_count"] == 5

    # The original source was not modified.
    assert client.get(f"/dags/{source_id}").json()["schedule_enabled"] is True

    # Duplicate name without override is 409 for both preview and commit; a
    # new override is accepted. A flat (unwrapped) payload is supported too.
    duplicate_preview = client.post(
        "/dags/import",
        json={"document": exported, "folder_id": folder_id, "dry_run": True},
    )
    assert duplicate_preview.status_code == 409
    duplicate_commit = client.post(
        "/dags/import",
        json={"document": exported, "folder_id": folder_id, "dry_run": False},
    )
    assert duplicate_commit.status_code == 409
    flat = {**exported, "name": "Imported Flat", "folder_id": folder_id, "dry_run": True}
    flat_preview = client.post("/dags/import", json=flat)
    assert flat_preview.status_code == 200, flat_preview.text
    assert flat_preview.json()["name"] == "Imported Flat"


def test_import_rebinds_connection_ids_by_kind_and_name(client):
    shared_db = _data_source(client, "Shared DB")
    shared_host = _host(client, "Shared Host")
    # Both first rows share id 1 across tables: the export must still carry
    # both kinds unambiguously.
    source_id = _create_task(client, "Rebind Source")
    definition = _definition(
        _sql_node(str(shared_db["id"])),
        {
            "id": "host",
            "display_name": "Host",
            "operator": "ssh",
            "config": {"host": shared_host["id"], "command": "true"},
        },
    )
    _publish(client, source_id, definition)
    exported = _export(client, source_id)
    refs = exported["connection_refs"]
    assert {"kind": "data_source", "name": "Shared DB"} in refs.values()
    assert {"kind": "host", "name": "Shared Host"} in refs.values()
    assert len(refs) == 2

    # Tear down the source environment's task and connections, then recreate
    # the same names; PostgreSQL assigns new ids.
    assert client.delete(f"/dags/{source_id}").status_code == 204
    assert client.delete(f"/data-sources/{shared_db['id']}").status_code == 204
    assert client.delete(f"/hosts/{shared_host['id']}").status_code == 204
    new_db = _data_source(client, "Shared DB")
    new_host = _host(client, "Shared Host")
    assert new_db["id"] != shared_db["id"]
    assert new_host["id"] != shared_host["id"]

    imported = client.post(
        "/dags/import",
        json={"document": exported, "name": "Rebound Task", "dry_run": False},
    )
    assert imported.status_code == 201, imported.text
    result = imported.json()
    assert result["warnings"] == {
        "missing_connections": [],
        "missing_tasks": [],
        "missing_variables": [],
        "missing_plugins": [],
    }
    assert result["matched_connections"] == 2
    nodes = {node["id"]: node for node in result["definition"]["nodes"]}
    # String references stay strings; integer references stay integers.
    assert nodes["db"]["config"]["data_source"] == str(new_db["id"])
    assert nodes["host"]["config"]["host"] == new_host["id"]
    assert result["definition"] == client.get(
        f"/dags/{result['id']}/draft"
    ).json()["definition"]


def test_export_redacts_out_of_scope_connection_names_for_team_b_viewer(client):
    team_a = create_team(client, "Export Privacy Team A")
    team_b = create_team(client, "Export Privacy Team B")
    team_a_db = _data_source(client, "Team A Private DB", team_id=team_a)
    team_a_smtp = _smtp(client, "Team A Private SMTP", team_id=team_a)
    team_a_http = _http(client, "Team A Private Hook", team_id=team_a)
    global_db = _data_source(client, "Global Privacy DB")

    dag_id = _create_task(client, "Scoped Privacy Export")
    definition = _definition(
        _sql_node(str(team_a_db["id"]), "a-db"),
        _sql_node(team_a_db["name"], "a-db-by-name"),
        _sql_node(str(global_db["id"]), "global-db"),
    )
    _publish(client, dag_id, definition)
    alerts = client.put(
        f"/dags/{dag_id}/failure-alerts",
        json={
            "alert_on_failure": True,
            "email_enabled": True,
            "email_to": ["ops@example.com"],
            "email_cc": [],
            "email_bcc": [],
            "webhook_enabled": True,
            "webhook_path": "/hook",
            "smtp_connection_id": team_a_smtp["id"],
            "http_connection_id": team_a_http["id"],
        },
    )
    assert alerts.status_code == 200, alerts.text

    admin_export = _export(client, dag_id)
    assert admin_export["failure_alerts"]["smtp_connection"] == {
        "kind": "smtp_connection",
        "name": team_a_smtp["name"],
    }
    assert admin_export["failure_alerts"]["http_connection"] == {
        "kind": "http_connection",
        "name": team_a_http["name"],
    }
    assert {"kind": "data_source", "name": team_a_db["name"]} in admin_export[
        "connection_refs"
    ].values()

    privacy_role = client.post(
        "/roles",
        json={
            "name": "Export Privacy Dag Reader",
            "permissions": ["task.view", "task.view_dag"],
        },
    )
    assert privacy_role.status_code == 201, privacy_role.text
    create_local_user(client, "export-privacy-viewer")
    add_team_member(client, team_b, "export-privacy-viewer")
    grant_task_acl(client, dag_id, "export-privacy-viewer", "Export Privacy Dag Reader")
    headers_b = login(client, "export-privacy-viewer")
    response = client.get(f"/dags/{dag_id}/export", headers=headers_b)
    assert response.status_code == 200, response.text
    exported = response.json()
    assert "Team A Private" not in response.text
    assert "ops@example.com" not in response.text
    assert "/hook" not in response.text
    assert "failure_alerts" not in exported
    assert {"kind": "data_source", "name": global_db["name"]} in exported[
        "connection_refs"
    ].values()
    assert all(
        "Team A" not in json.dumps(ref)
        for ref in exported["connection_refs"].values()
    )
    nodes = {node["id"]: node for node in exported["definition"]["nodes"]}
    assert nodes["a-db"]["config"]["data_source"] == str(team_a_db["id"])
    assert nodes["a-db-by-name"]["config"]["data_source"] is None
    assert nodes["global-db"]["config"]["data_source"] == str(global_db["id"])


def test_operator_export_and_clone_strip_failure_alerts(client):
    smtp = _smtp(client, "Alert Guard SMTP")
    http = _http(client, "Alert Guard Hook")
    source_folder = create_folder(client, "Alert Guard Source")
    target_folder = create_folder(client, "Alert Guard Target")
    dag_id = _create_task(client, "Alert Guard Task", folder_id=source_folder)
    _publish(client, dag_id, _definition(_sql_node(None, "n1")))
    saved = client.put(
        f"/dags/{dag_id}/failure-alerts",
        json={
            "alert_on_failure": True,
            "email_enabled": True,
            "email_to": ["pager@example.com"],
            "email_cc": ["lead@example.com"],
            "email_bcc": ["audit@example.com"],
            "webhook_enabled": True,
            "webhook_path": "/secret-alert-hook",
            "smtp_connection_id": smtp["id"],
            "http_connection_id": http["id"],
            "sla_seconds": 300,
        },
    )
    assert saved.status_code == 200, saved.text

    create_local_user(client, "alert-guard-operator")
    create_local_user(client, "alert-guard-editor")
    grant_folder_acl(client, source_folder, "alert-guard-operator", "Operator")
    grant_folder_acl(client, target_folder, "alert-guard-operator", "Editor")
    grant_folder_acl(client, source_folder, "alert-guard-editor", "Editor")
    grant_folder_acl(client, target_folder, "alert-guard-editor", "Editor")
    op_headers = login(client, "alert-guard-operator")
    ed_headers = login(client, "alert-guard-editor")

    op_export = client.get(f"/dags/{dag_id}/export", headers=op_headers)
    assert op_export.status_code == 200, op_export.text
    assert "failure_alerts" not in op_export.json()
    for secret in ("pager@example.com", "lead@example.com", "audit@example.com", "/secret-alert-hook", "Alert Guard SMTP", "Alert Guard Hook"):
        assert secret not in op_export.text

    op_clone = client.post(
        f"/dags/{dag_id}/clone",
        headers=op_headers,
        json={"name": "Operator Clone No Alerts", "folder_id": target_folder, "source": "active"},
    )
    assert op_clone.status_code == 201, op_clone.text
    op_clone_body = op_clone.json()
    assert op_clone_body["warnings"]["missing_connections"] == []
    assert op_clone_body["failure_alerts"] == {
        "alert_on_failure": False,
        "smtp_connection_id": None,
        "email_enabled": False,
        "email_to": [],
        "email_cc": [],
        "email_bcc": [],
        "http_connection_id": None,
        "webhook_enabled": False,
        "webhook_path": "",
        "sla_seconds": None,
        "alert_smtp_connection_id": None,
        "alert_http_connection_id": None,
        "alert_config": {
            "email_enabled": False,
            "email_to": [],
            "email_cc": [],
            "email_bcc": [],
            "webhook_enabled": False,
            "webhook_path": "",
        },
    }
    for secret in ("pager@example.com", "lead@example.com", "audit@example.com", "/secret-alert-hook"):
        assert secret not in op_clone.text
    op_clone_alerts = client.get(
        f"/dags/{int(op_clone_body['id'])}/failure-alerts", headers=op_headers
    ).json()
    assert op_clone_alerts == op_clone_body["failure_alerts"]

    # Editors with task.edit keep full alert portability.
    ed_export = client.get(f"/dags/{dag_id}/export", headers=ed_headers)
    assert ed_export.status_code == 200, ed_export.text
    assert ed_export.json()["failure_alerts"]["email_to"] == ["pager@example.com"]
    assert ed_export.json()["failure_alerts"]["webhook_path"] == "/secret-alert-hook"
    assert ed_export.json()["failure_alerts"]["sla_seconds"] == 300

    ed_clone = client.post(
        f"/dags/{dag_id}/clone",
        headers=ed_headers,
        json={"name": "Editor Clone With Alerts", "folder_id": target_folder, "source": "active"},
    )
    assert ed_clone.status_code == 201, ed_clone.text
    assert ed_clone.json()["failure_alerts"]["alert_on_failure"] is True
    assert ed_clone.json()["failure_alerts"]["email_to"] == ["pager@example.com"]
    assert ed_clone.json()["failure_alerts"]["webhook_path"] == "/secret-alert-hook"
    assert ed_clone.json()["failure_alerts"]["sla_seconds"] == 300


def test_import_team_scope_missing_connections_and_no_leak(client):
    team_a = create_team(client, "Transfer Team A")
    team_b = create_team(client, "Transfer Team B")
    folder_a = create_folder(client, "Transfer Folder A")
    folder_b = create_folder(client, "Transfer Folder B")
    create_local_user(client, "transfer-a")
    create_local_user(client, "transfer-b")
    grant_folder_acl(client, folder_a, "transfer-a", "Editor")
    grant_folder_acl(client, folder_b, "transfer-b", "Editor")
    add_team_member(client, team_a, "transfer-a")
    add_team_member(client, team_b, "transfer-b")
    headers_a = login(client, "transfer-a")
    headers_b = login(client, "transfer-b")

    team_a_db = _data_source(client, "Team A Transfer DB", team_id=team_a)
    _data_source(client, "Team B Hidden DB", team_id=team_b)
    global_db = _data_source(client, "Global Transfer DB")

    source_id = _create_task(client, "Scoped Export Source")
    definition = _definition(
        _sql_node(str(team_a_db["id"]), "a-db"),
        _sql_node(str(global_db["id"]), "global-db"),
    )
    _publish(client, source_id, definition)
    exported = _export(client, source_id)
    assert {"kind": "data_source", "name": "Team A Transfer DB"} in exported[
        "connection_refs"
    ].values()

    preview_b = client.post(
        "/dags/import",
        headers=headers_b,
        json={
            "document": exported,
            "name": "Scoped Import B",
            "folder_id": folder_b,
            "dry_run": True,
        },
    )
    assert preview_b.status_code == 200, preview_b.text
    body_b = preview_b.json()
    assert body_b["warnings"]["missing_connections"] == [
        {
            "node_id": "a-db",
            "field": "data_source",
            "kind": "data_source",
            "name": "Team A Transfer DB",
        }
    ]
    assert body_b["matched_connections"] == 1
    preview_nodes = {node["id"]: node for node in body_b["definition"]["nodes"]}
    assert preview_nodes["a-db"]["config"]["data_source"] is None
    assert preview_nodes["global-db"]["config"]["data_source"] == str(global_db["id"])
    assert "Team B Hidden DB" not in preview_b.text

    committed_b = client.post(
        "/dags/import",
        headers=headers_b,
        json={
            "document": exported,
            "name": "Scoped Import B",
            "folder_id": folder_b,
            "dry_run": False,
        },
    )
    assert committed_b.status_code == 201, committed_b.text
    created_b = committed_b.json()
    assert created_b["warnings"]["missing_connections"] == [
        {
            "node_id": "a-db",
            "field": "data_source",
            "kind": "data_source",
            "name": "Team A Transfer DB",
        }
    ]
    assert "Team B Hidden DB" not in committed_b.text
    draft_b = client.get(
        f"/dags/{created_b['id']}/draft", headers=headers_b
    ).json()["definition"]
    nodes_b = {node["id"]: node for node in draft_b["nodes"]}
    assert nodes_b["a-db"]["config"]["data_source"] is None
    assert nodes_b["global-db"]["config"]["data_source"] == str(global_db["id"])
    assert client.get(f"/dags/{created_b['id']}/versions", headers=headers_b).json() == []

    # Team A's own editor can bind the Team A connection; global is visible too.
    imported_a = client.post(
        "/dags/import",
        headers=headers_a,
        json={
            "document": exported,
            "name": "Scoped Import A",
            "folder_id": folder_a,
            "dry_run": False,
        },
    )
    assert imported_a.status_code == 201, imported_a.text
    body_a = imported_a.json()
    assert body_a["warnings"] == {
        "missing_connections": [],
        "missing_tasks": [],
        "missing_variables": [],
        "missing_plugins": [],
    }
    nodes_a = {node["id"]: node for node in body_a["definition"]["nodes"]}
    assert nodes_a["a-db"]["config"]["data_source"] == str(team_a_db["id"])

    # A genuinely missing name also warns and clears.
    missing_doc = json.loads(json.dumps(exported))
    for entry in missing_doc["connection_refs"].values():
        if entry["kind"] == "data_source":
            entry["name"] = "Does Not Exist Transfer DB"
    missing_preview = client.post(
        "/dags/import",
        json={
            "document": missing_doc,
            "name": "Missing Preview",
            "folder_id": folder_b,
            "dry_run": True,
        },
    )
    assert missing_preview.status_code == 200, missing_preview.text
    warnings = missing_preview.json()["warnings"]["missing_connections"]
    assert {warning["name"] for warning in warnings} == {"Does Not Exist Transfer DB"}
    assert all(warning["kind"] == "data_source" for warning in warnings)

    # Target folder permission is required to preview or import.
    denied = client.post(
        "/dags/import",
        headers=headers_b,
        json={
            "document": exported,
            "name": "Wrong Folder Import",
            "folder_id": folder_a,
            "dry_run": True,
        },
    )
    assert denied.status_code == 403, denied.text
    no_folder = client.post(
        "/dags/import",
        headers=headers_b,
        json={
            "document": exported,
            "name": "No Folder Import",
            "folder_id": None,
            "dry_run": True,
        },
    )
    assert no_folder.status_code == 403, no_folder.text
    unknown_folder = client.post(
        "/dags/import",
        json={
            "document": exported,
            "name": "Unknown Folder Import",
            "folder_id": 999999,
            "dry_run": True,
        },
    )
    assert unknown_folder.status_code == 404


@pytest.mark.parametrize(
    ("mutate", "expected"),
    [
        (lambda doc: doc.update({"schema_version": 2}), "schema_version"),
        (lambda doc: doc.pop("schema_version"), "schema_version"),
        (lambda doc: doc.update({"schema_version": "1"}), "schema_version"),
        (lambda doc: doc.update({"schema_version": True}), "schema_version"),
        (lambda doc: doc.update({"task": ["not", "an", "object"]}), "task metadata"),
        (lambda doc: doc.update({"connection_refs": []}), "connection_refs"),
        (lambda doc: doc.update({"definition": []}), "definition"),
        (
            lambda doc: doc.update(
                {
                    "definition": {
                        "nodes": [
                            _bash("a", "same"),
                            _bash("b", "same"),
                        ],
                        "edges": [],
                    }
                }
            ),
            "duplicate node id",
        ),
        (
            lambda doc: doc.update(
                {
                    "definition": {
                        "nodes": [_bash("a", "a"), _bash("b", "b")],
                        "edges": [
                            {"source": "a", "target": "b"},
                            {"source": "b", "target": "a"},
                        ],
                    }
                }
            ),
            "cycle",
        ),
        (
            lambda doc: doc.update(
                {
                    "definition": {
                        "nodes": [
                            {
                                "id": "no-name",
                                "display_name": "",
                                "operator": "bash",
                                "config": {"command": "true"},
                            }
                        ],
                        "edges": [],
                    }
                }
            ),
            "display name",
        ),
        (
            lambda doc: doc.update({"definition": {"nodes": [], "edges": []}}),
            "no nodes",
        ),
        (
            lambda doc: doc.update(
                {
                    "definition": {
                        "nodes": [{"id": "bad", "display_name": "Bad", "operator": "bash", "config": {}}],
                        "edges": [{"source": "bad", "target": 3}],
                    }
                }
            ),
            "edge",
        ),
    ],
)
def test_import_rejects_invalid_schema_and_graph(client, mutate, expected):
    source_id = _create_task(client, f"Schema Source {expected} {id(mutate)}")
    _publish(client, source_id, _definition(_bash("echo ok")))
    document = _export(client, source_id)
    mutate(document)
    response = client.post(
        "/dags/import",
        json={"document": document, "name": f"Bad Import {id(mutate)}", "dry_run": True},
    )
    assert response.status_code == 422, response.text
    assert expected in str(response.json()["detail"]).lower()


def test_import_preflight_rejects_dangling_edge_for_preview_and_commit(client):
    source_id = _create_task(client, "Dangling Edge Source")
    _publish(client, source_id, _definition(_bash("echo ok")))
    document = _export(client, source_id)
    document["definition"]["edges"] = [{"source": "write", "target": "missing-node"}]

    for dry_run in (True, False):
        response = client.post(
            "/dags/import",
            json={
                "document": document,
                "name": "Dangling Edge Import",
                "dry_run": dry_run,
            },
        )
        assert response.status_code == 422, response.text
        assert "edge_endpoint_missing" in response.json()["detail"]

    names = {row["name"] for row in client.get("/dags").json()}
    assert "Dangling Edge Import" not in names


def _sensor_definition(external_dag_id: object) -> dict:
    return _definition(
        {
            "id": "watch",
            "display_name": "Watch",
            "operator": "external_task_sensor",
            "config": {
                "external_dag_id": external_dag_id,
                "match_mode": "aligned_schedule",
                "poke_interval_seconds": 30,
            },
        }
    )


def test_import_preflight_checks_external_task_sensor_target_for_both_modes(client):
    target_id = _create_task(client, "Sensor Import Target")
    _publish(client, target_id, _definition(_bash("echo target")))
    source_id = _create_task(client, "Sensor Import Source")
    _publish(client, source_id, _sensor_definition(target_id))
    exported = _export(client, source_id)
    assert exported["task_refs"] == {str(target_id): {"name": "Sensor Import Target"}}

    # A readable existing target rebinds cleanly in preview and commit.
    preview = client.post(
        "/dags/import",
        json={"document": exported, "name": "Sensor Import OK", "dry_run": True},
    )
    assert preview.status_code == 200, preview.text
    assert preview.json()["definition"]["nodes"][0]["config"]["external_dag_id"] == target_id
    assert preview.json()["warnings"]["missing_tasks"] == []
    committed = client.post(
        "/dags/import",
        json={"document": exported, "name": "Sensor Import OK", "dry_run": False},
    )
    assert committed.status_code == 201, committed.text
    assert committed.json()["definition"]["nodes"][0]["config"]["external_dag_id"] == target_id

    # A nonexistent target is cleared with a missing_tasks warning (no 422).
    missing = json.loads(json.dumps(exported))
    missing["definition"]["nodes"][0]["config"]["external_dag_id"] = 999999
    for dry_run in (True, False):
        response = client.post(
            "/dags/import",
            json={
                "document": missing,
                "name": f"Sensor Import Missing {dry_run}",
                "dry_run": dry_run,
            },
        )
        assert response.status_code == (200 if dry_run else 201), response.text
        body = response.json()
        assert body["definition"]["nodes"][0]["config"]["external_dag_id"] is None
        assert body["warnings"]["missing_tasks"] == [
            {"node_id": "watch", "field": "external_dag_id", "name": "999999"}
        ]

    # A restricted editor importing a reference to a hidden task gets it cleared
    # and warned rather than bound or refused with 422.
    create_local_user(client, "import-sensor-editor")
    folder_id = create_folder(client, "Sensor Import Folder")
    grant_folder_acl(client, folder_id, "import-sensor-editor", "Editor")
    headers = login(client, "import-sensor-editor", "secret")
    legacy_exported = {k: v for k, v in exported.items() if k != "task_refs"}
    for dry_run in (True, False):
        cleared = client.post(
            "/dags/import",
            headers=headers,
            json={
                "document": legacy_exported,
                "name": f"Sensor Import Hidden {dry_run}",
                "folder_id": folder_id,
                "dry_run": dry_run,
            },
        )
        assert cleared.status_code == (200 if dry_run else 201), cleared.text
        body = cleared.json()
        assert body["definition"]["nodes"][0]["config"]["external_dag_id"] is None
        assert body["warnings"]["missing_tasks"] == [
            {"node_id": "watch", "field": "external_dag_id", "name": str(target_id)}
        ]
        assert "Sensor Import Target" not in cleared.text

    # Malformed non-numeric task ids are still refused with 422.
    malformed = json.loads(json.dumps(exported))
    malformed["definition"]["nodes"][0]["config"]["external_dag_id"] = "not-a-task-id"
    bad = client.post(
        "/dags/import",
        json={"document": malformed, "name": "Sensor Import Bad ID", "dry_run": True},
    )
    assert bad.status_code == 422, bad.text
    assert "must be a task id" in bad.json()["detail"]


def test_import_requires_a_name(client):
    source_id = _create_task(client, "Nameless Source")
    _publish(client, source_id, _definition(_bash("echo ok")))
    document = _export(client, source_id)
    document["task"]["name"] = "   "
    no_name = client.post("/dags/import", json={"document": document, "dry_run": True})
    assert no_name.status_code == 422
    assert "name" in str(no_name.json()["detail"]).lower()
    override = client.post(
        "/dags/import",
        json={"document": document, "name": "Named Override", "dry_run": True},
    )
    assert override.status_code == 200, override.text
    assert override.json()["name"] == "Named Override"


def test_clone_creates_independent_draft_and_write_audit(client):
    folder_id = create_folder(client, "Clone Source Folder")
    source_id = _create_task(
        client,
        "Clone Source",
        description="Cloned description",
        concurrency=3,
        pass_output_to_downstream=True,
        folder_id=folder_id,
    )
    active_definition = _definition(_bash("echo active"))
    draft_definition = _definition(_bash("echo draft"))
    _publish(client, source_id, active_definition)
    _save_draft(client, source_id, draft_definition)
    saved_schedule = client.put(
        f"/dags/{source_id}/schedule",
        json={
            "enabled": True,
            "cron": "5 6 * * *",
            "timezone": "Asia/Macau",
            "catch_up": False,
            "start": "2026-01-01T00:00",
            "end": "2027-01-01T00:00",
        },
    )
    assert saved_schedule.status_code == 200, saved_schedule.text
    assert _db_dag(source_id).schedule_cursor is not None

    cloned = client.post(
        f"/dags/{source_id}/clone",
        json={"name": "Clone Active Copy", "folder_id": folder_id, "source": "active"},
    )
    assert cloned.status_code == 201, cloned.text
    body = cloned.json()
    new_id = int(body["id"])
    assert new_id != source_id
    assert body["name"] == "Clone Active Copy"
    assert body["folder_id"] == folder_id
    assert body["published"] is False
    assert body["schedule_enabled"] is False
    assert body["source_dag_id"] == source_id
    assert body["source"] == "active"
    assert body["warnings"] == {"missing_connections": []}
    assert body["definition"] == active_definition

    detail = client.get(f"/dags/{new_id}").json()
    assert detail["name"] == "Clone Active Copy"
    assert detail["description"] == "Cloned description"
    assert detail["concurrency"] == 3
    assert detail["published"] is False
    assert detail["schedule_enabled"] is False
    assert detail["folder_id"] == folder_id
    assert client.get(f"/dags/{new_id}/draft").json()["definition"] == active_definition
    assert client.get(f"/dags/{new_id}/versions").json() == []

    schedule = client.get(f"/dags/{new_id}/schedule").json()
    assert schedule["enabled"] is False
    assert schedule["cron"] == "5 6 * * *"
    assert schedule["timezone"] == "Asia/Macau"
    assert schedule["catch_up"] is False
    assert schedule["start"] == "2026-01-01T00:00"
    assert schedule["end"] == "2027-01-01T00:00"
    assert schedule["updated_at"] is None

    row = _db_dag(new_id)
    assert row.schedule_enabled is False
    assert row.schedule_cursor is None
    assert row.active_version_id is None
    assert row.draft_definition == active_definition
    assert _db_versions(new_id) == []

    # Source task is untouched and still scheduled.
    source_row = _db_dag(source_id)
    assert source_row.schedule_enabled is True
    assert source_row.schedule_cursor is not None
    assert client.get(f"/dags/{source_id}/draft").json()["definition"] == draft_definition

    cloned_draft = client.post(
        f"/dags/{source_id}/clone",
        json={"name": "Clone Draft Copy", "folder_id": folder_id, "source": "draft"},
    )
    assert cloned_draft.status_code == 201, cloned_draft.text
    assert cloned_draft.json()["definition"] == draft_definition
    assert cloned_draft.json()["warnings"] == {"missing_connections": []}

    audits = _audits(client, "task_cloned")
    match = [item for item in audits if item["resource_id"] == str(new_id)]
    assert len(match) == 1
    assert match[0]["actor"] == "local-admin"
    assert match[0]["resource_type"] == "dag"
    assert match[0]["detail"]["source_dag_id"] == source_id
    assert match[0]["detail"]["source"] == "active"
    assert match[0]["detail"]["schedule_enabled"] is False

    duplicate = client.post(
        f"/dags/{source_id}/clone",
        json={"name": "Clone Active Copy", "folder_id": folder_id, "source": "active"},
    )
    assert duplicate.status_code == 409
    unknown_folder = client.post(
        f"/dags/{source_id}/clone",
        json={"name": "Clone Unknown Folder", "folder_id": 999999, "source": "active"},
    )
    assert unknown_folder.status_code == 404
    missing_source = client.post(
        "/dags/999999/clone",
        json={"name": "Clone Missing Source", "folder_id": folder_id, "source": "active"},
    )
    assert missing_source.status_code == 404


def test_clone_permissions_source_selection_and_team_scope(client):
    team_a = create_team(client, "Clone Team A")
    team_b = create_team(client, "Clone Team B")
    source_folder = create_folder(client, "Clone Private Folder")
    target_folder = create_folder(client, "Clone Target Folder")
    create_local_user(client, "clone-outsider")
    create_local_user(client, "clone-target-editor")
    create_local_user(client, "clone-viewer")
    create_local_user(client, "clone-b")
    grant_folder_acl(client, target_folder, "clone-outsider", "Editor")
    grant_folder_acl(client, target_folder, "clone-target-editor", "Editor")
    grant_folder_acl(client, target_folder, "clone-b", "Editor")
    grant_folder_acl(client, source_folder, "clone-viewer", "Viewer")
    clone_source_role = client.post(
        "/roles",
        json={
            "name": "Clone Source Dag Reader",
            "permissions": ["task.view", "task.view_dag", "task.download_artifacts"],
        },
    )
    assert clone_source_role.status_code == 201, clone_source_role.text
    grant_folder_acl(client, source_folder, "clone-b", "Clone Source Dag Reader")
    grant_folder_acl(client, source_folder, "clone-target-editor", "Viewer")
    grant_folder_acl(
        client, source_folder, "clone-target-editor", "Clone Source Dag Reader"
    )
    add_team_member(client, team_b, "clone-b")
    outsider_headers = login(client, "clone-outsider")
    target_editor_headers = login(client, "clone-target-editor")
    viewer_headers = login(client, "clone-viewer")
    team_b_headers = login(client, "clone-b")

    team_a_db = _data_source(client, "Clone Team A DB", team_id=team_a)
    global_http = _http(client, "Clone Global API")

    # Draft-only task: active clone is 404, draft clone works.
    draft_only_id = _create_task(client, "Clone Draft Only", folder_id=source_folder)
    _save_draft(
        client,
        draft_only_id,
        _definition(_bash("echo only-draft")),
    )
    missing_active = client.post(
        f"/dags/{draft_only_id}/clone",
        json={"name": "No Active Clone", "folder_id": target_folder, "source": "active"},
    )
    assert missing_active.status_code == 404

    source_id = _create_task(
        client, "Clone Scoped Source", folder_id=source_folder
    )
    source_definition = _definition(
        _sql_node(str(team_a_db["id"]), "team-db"),
        {
            "id": "api",
            "display_name": "API",
            "operator": "http",
            "config": {
                "http_connection": str(global_http["id"]),
                "method": "GET",
                "path": "/",
            },
        },
    )
    _publish(client, source_id, source_definition)

    # User without source access cannot clone, even with target folder edit.
    denied_source = client.post(
        f"/dags/{source_id}/clone",
        headers=outsider_headers,
        json={"name": "Outsider Clone", "folder_id": target_folder, "source": "active"},
    )
    assert denied_source.status_code == 403, denied_source.text

    # Source viewer without target folder edit cannot clone.
    denied_target = client.post(
        f"/dags/{source_id}/clone",
        headers=viewer_headers,
        json={"name": "No Target Perm Clone", "folder_id": target_folder, "source": "active"},
    )
    assert denied_target.status_code == 403, denied_target.text
    no_folder = client.post(
        f"/dags/{source_id}/clone",
        headers=viewer_headers,
        json={"name": "No Folder Clone", "folder_id": None, "source": "active"},
    )
    assert no_folder.status_code == 403, no_folder.text

    # Target folder editor who can view the source may clone it. Team B cannot
    # access Team A's scoped connection: the id is cleared and reported without
    # revealing the hidden connection name; the global connection is preserved.
    cloned = client.post(
        f"/dags/{source_id}/clone",
        headers=team_b_headers,
        json={"name": "Team B Clone", "folder_id": target_folder, "source": "active"},
    )
    assert cloned.status_code == 201, cloned.text
    body = cloned.json()
    assert body["warnings"]["missing_connections"] == [
        {
            "node_id": "team-db",
            "field": "data_source",
            "kind": "data_source",
            "name": str(team_a_db["id"]),
        }
    ]
    nodes = {node["id"]: node for node in body["definition"]["nodes"]}
    assert nodes["team-db"]["config"]["data_source"] is None
    assert nodes["api"]["config"]["http_connection"] == str(global_http["id"])
    assert "Clone Team A DB" not in cloned.text
    clone_draft = client.get(
        f"/dags/{body['id']}/draft", headers=team_b_headers
    ).json()["definition"]
    assert {node["id"]: node for node in clone_draft["nodes"]}["team-db"]["config"][
        "data_source"
    ] is None

    # The target-folder editor with source view also succeeds.
    allowed = client.post(
        f"/dags/{source_id}/clone",
        headers=target_editor_headers,
        json={"name": "Editor Clone", "folder_id": target_folder, "source": "active"},
    )
    assert allowed.status_code == 201, allowed.text
    allowed_nodes = {
        node["id"]: node for node in allowed.json()["definition"]["nodes"]
    }
    assert allowed_nodes["team-db"]["config"]["data_source"] is None
    assert allowed.json()["warnings"]["missing_connections"][0]["kind"] == "data_source"

    # Admin sees Team A's connection and keeps the valid reference unchanged.
    admin_clone = client.post(
        f"/dags/{source_id}/clone",
        json={"name": "Admin Clone", "folder_id": target_folder, "source": "active"},
    )
    assert admin_clone.status_code == 201, admin_clone.text
    assert admin_clone.json()["warnings"] == {"missing_connections": []}
    admin_nodes = {node["id"]: node for node in admin_clone.json()["definition"]["nodes"]}
    assert admin_nodes["team-db"]["config"]["data_source"] == str(team_a_db["id"])
    assert admin_nodes["api"]["config"]["http_connection"] == str(global_http["id"])


def test_export_redacts_all_digit_out_of_scope_connection_name(client):
    team_a = create_team(client, "Digit Name Team A")
    team_b = create_team(client, "Digit Name Team B")
    team_a_db = _data_source(client, "987654321", team_id=team_a)

    dag_id = _create_task(client, "Digit Connection Name Export")
    _publish(
        client,
        dag_id,
        _definition(_sql_node("987654321", "digit-name")),
    )
    digit_role = client.post(
        "/roles",
        json={
            "name": "Digit Export Dag Reader",
            "permissions": ["task.view", "task.view_dag"],
        },
    )
    assert digit_role.status_code == 201, digit_role.text
    create_local_user(client, "digit-export-viewer")
    add_team_member(client, team_b, "digit-export-viewer")
    grant_task_acl(client, dag_id, "digit-export-viewer", "Digit Export Dag Reader")
    headers = login(client, "digit-export-viewer")
    response = client.get(f"/dags/{dag_id}/export", headers=headers)
    assert response.status_code == 200, response.text
    assert "987654321" not in response.text
    exported = response.json()
    node = next(
        row for row in exported["definition"]["nodes"] if row["id"] == "digit-name"
    )
    assert node["config"]["data_source"] is None
    assert all(
        ref.get("name") != team_a_db["name"]
        for ref in exported["connection_refs"].values()
    )


def test_export_task_refs_omits_inaccessible_targets_and_rebinds_by_name(client):
    visible_target = _create_task(client, "Visible Child Task")
    _publish(client, visible_target, _definition(_bash("echo visible")))
    hidden_target = _create_task(client, "Hidden Secret Child")
    _publish(client, hidden_target, _definition(_bash("echo hidden")))

    source_id = _create_task(client, "Parent Workflow")
    _publish(
        client,
        source_id,
        _definition(
            {
                "id": "trig",
                "display_name": "Trigger",
                "operator": "trigger_task",
                "config": {"target_dag_id": visible_target},
            },
            {
                "id": "watch",
                "display_name": "Watch",
                "operator": "external_task_sensor",
                "config": {
                    "external_dag_id": str(hidden_target),
                    "match_mode": "aligned_schedule",
                },
            },
        ),
    )

    folder_id = create_folder(client, "Task Ref Folder")
    create_local_user(client, "task-ref-exporter")
    grant_folder_acl(client, folder_id, "task-ref-exporter", "Editor")
    grant_task_acl(client, source_id, "task-ref-exporter", "Editor")
    grant_task_acl(client, visible_target, "task-ref-exporter", "Viewer")
    exporter_headers = login(client, "task-ref-exporter", "secret")
    restricted_export = client.get(f"/dags/{source_id}/export", headers=exporter_headers)
    assert restricted_export.status_code == 200, restricted_export.text
    restricted_doc = restricted_export.json()
    assert restricted_doc["task_refs"] == {
        str(visible_target): {"name": "Visible Child Task"}
    }
    assert "Hidden Secret Child" not in restricted_export.text

    # Admin export includes both; simulate cross-environment by replacing both
    # targets with new rows having different numeric IDs.
    full_export = _export(client, source_id)
    assert full_export["task_refs"] == {
        str(visible_target): {"name": "Visible Child Task"},
        str(hidden_target): {"name": "Hidden Secret Child"},
    }
    assert client.delete(f"/dags/{visible_target}").status_code == 204
    assert client.delete(f"/dags/{hidden_target}").status_code == 204
    new_visible = _create_task(client, "Visible Child Task")
    _publish(client, new_visible, _definition(_bash("echo visible-new")))
    new_hidden = _create_task(client, "Hidden Secret Child")
    _publish(client, new_hidden, _definition(_bash("echo hidden-new")))
    assert new_visible != visible_target
    assert new_hidden != hidden_target

    rebound = client.post(
        "/dags/import",
        json={"document": full_export, "name": "Rebound Parent", "dry_run": False},
    )
    assert rebound.status_code == 201, rebound.text
    rebound_body = rebound.json()
    assert rebound_body["warnings"]["missing_tasks"] == []
    nodes = {n["id"]: n for n in rebound_body["definition"]["nodes"]}
    assert nodes["trig"]["config"]["target_dag_id"] == new_visible
    assert nodes["watch"]["config"]["external_dag_id"] == str(new_hidden)

    # Legacy JSON with missing, null, or non-object task_refs clears numeric IDs
    # instead of binding to an unrelated task sharing the same numeric ID.
    unrelated = _create_task(client, "Unrelated Task")
    legacy_variants = [
        {k: v for k, v in full_export.items() if k != "task_refs"},
        {**full_export, "task_refs": None},
        {**full_export, "task_refs": ["bad"]},
    ]
    for idx, doc in enumerate(legacy_variants):
        doc_copy = json.loads(json.dumps(doc))
        doc_copy["definition"]["nodes"][0]["config"]["target_dag_id"] = unrelated
        doc_copy["definition"]["nodes"][1]["config"]["external_dag_id"] = str(unrelated)
        imported = client.post(
            "/dags/import",
            json={"document": doc_copy, "name": f"Legacy Variant {idx}", "dry_run": True},
        )
        assert imported.status_code == 200, imported.text
        body = imported.json()
        node_map = {n["id"]: n for n in body["definition"]["nodes"]}
        assert node_map["trig"]["config"]["target_dag_id"] is None
        assert node_map["watch"]["config"]["external_dag_id"] is None
        assert body["warnings"]["missing_tasks"] == [
            {"node_id": "trig", "field": "target_dag_id", "name": str(unrelated)},
            {"node_id": "watch", "field": "external_dag_id", "name": str(unrelated)},
        ]


def test_import_preflight_missing_variables_python_sdk_plugins_and_env_notes(
    client, monkeypatch
):
    from app.config import get_settings
    from app.models.variable import Variable

    team = create_team(client, "Preflight Var Team")
    other_team = create_team(client, "Preflight Other Team")
    folder_id = create_folder(client, "Preflight Folder")
    create_local_user(client, "preflight-editor")
    add_team_member(client, team, "preflight-editor")
    grant_folder_acl(client, folder_id, "preflight-editor", "Editor")
    headers = login(client, "preflight-editor", "secret")

    _data_source(client, "Visible SDK DB", team_id=team)
    _data_source(client, "Hidden SDK DB", team_id=other_team)
    with get_session_factory()() as session:
        session.add_all(
            [
                Variable(key="GLOBAL_OK", value="1", is_secret=False, team_id=None),
                Variable(key="TEAM_OK", value="2", is_secret=False, team_id=team),
                Variable(key="OTHER_TEAM_ONLY", value="3", is_secret=False, team_id=other_team),
            ]
        )
        session.commit()

    monkeypatch.setenv("OPERATOR_RUN_AS_USER", "taskrunner")
    get_settings.cache_clear()
    try:
        document = {
            "schema_version": 1,
            "task": {"name": "Preflight Full Check"},
            "definition": {
                "variables": [{"name": "LOCAL_OK", "value": "local"}],
                "nodes": [
                    {
                        "id": "shell",
                        "display_name": "Shell",
                        "operator": "bash",
                        "config": {
                            "command": "echo {{ var.LOCAL_OK }} {{ var.GLOBAL_OK }} {{ var.TEAM_OK }} {{ var.OTHER_TEAM_ONLY }} {{ var.MISSING_VAR }}",
                            "script_path": "/srv/scripts/run.sh",
                            "sql_file": "queries/report.sql",
                        },
                    },
                    {
                        "id": "py_ok_and_miss",
                        "display_name": "Python",
                        "operator": "python",
                        "config": {
                            "mode": "inline",
                            "code": (
                                "import taskops\n"
                                "from taskops import get_connection\n"
                                "taskops.get_connection('Visible SDK DB', kind='data_source')\n"
                                "taskops.get_connection('Hidden SDK DB', kind='data_source')\n"
                                "get_connection(name='Missing Any DB')\n"
                                "get_connection(dynamic_name)\n"
                            ),
                        },
                    },
                    {
                        "id": "py_file",
                        "display_name": "Python File",
                        "operator": "python_branch",
                        "config": {
                            "mode": "file",
                            "script": "branch/decide.py",
                            "code": "taskops.get_connection('Ignored In File Mode')",
                        },
                    },
                    {
                        "id": "py_bad_syntax",
                        "display_name": "Bad Python",
                        "operator": "python_sensor",
                        "config": {"code": "def broken(:\n  pass"},
                    },
                    {
                        "id": "custom_plugin",
                        "display_name": "Custom",
                        "operator": "acme_uninstalled_plugin",
                        "config": {"file_path": "/data/input.csv"},
                    },
                ],
                "edges": [],
            },
            "connection_refs": {},
            "task_refs": {},
            "failure_alerts": {
                "alert_on_failure": True,
                "email_enabled": True,
                "email_to": ["a@example.com", "b@example.com"],
                "email_cc": ["c@example.com"],
                "email_bcc": [],
                "webhook_enabled": True,
                "webhook_path": "/hooks/alert",
            },
        }
        preview = client.post(
            "/dags/import",
            headers=headers,
            json={"document": document, "folder_id": folder_id, "dry_run": True},
        )
        assert preview.status_code == 200, preview.text
        body = preview.json()
        assert body["warnings"]["missing_variables"] == [
            {"node_id": "shell", "key": "OTHER_TEAM_ONLY"},
            {"node_id": "shell", "key": "MISSING_VAR"},
        ]
        assert body["warnings"]["missing_connections"] == [
            {
                "node_id": "py_ok_and_miss",
                "field": "python_sdk",
                "kind": "data_source",
                "name": "Hidden SDK DB",
            },
            {
                "node_id": "py_ok_and_miss",
                "field": "python_sdk",
                "kind": "any",
                "name": "Missing Any DB",
            },
        ]
        assert body["warnings"]["missing_plugins"] == [
            {"node_id": "custom_plugin", "operator": "acme_uninstalled_plugin"}
        ]
        assert body["environment_notes"] == {
            "file_paths": [
                {"node_id": "shell", "field": "script_path", "path": "/srv/scripts/run.sh"},
                {"node_id": "shell", "field": "sql_file", "path": "queries/report.sql"},
                {"node_id": "py_file", "field": "script", "path": "branch/decide.py"},
                {"node_id": "custom_plugin", "field": "file_path", "path": "/data/input.csv"},
            ],
            "run_as_user": "taskrunner",
            "failure_alerts": {
                "alert_on_failure": False,
                "email_to_count": 2,
                "email_cc_count": 1,
                "email_bcc_count": 0,
                "has_webhook_path": True,
            },
        }

        # Draft import succeeds despite missing plugins, but publish returns 422.
        committed = client.post(
            "/dags/import",
            headers=headers,
            json={"document": document, "folder_id": folder_id, "dry_run": False},
        )
        assert committed.status_code == 201, committed.text
        imported_id = int(committed.json()["id"])
        publish = client.post(
            f"/dags/{imported_id}/versions",
            json={"definition": document["definition"]},
        )
        assert publish.status_code == 422, publish.text
        assert publish.json()["detail"] == "unknown operator: acme_uninstalled_plugin"
    finally:
        monkeypatch.delenv("OPERATOR_RUN_AS_USER", raising=False)
        get_settings.cache_clear()


def test_clean_import_hides_default_run_as_user_but_keeps_explicit_override(
    client, monkeypatch
) -> None:
    from app.config import get_settings

    monkeypatch.setenv("OPERATOR_RUN_AS_USER", "taskrunner")
    get_settings.cache_clear()
    try:
        clean_doc = {
            "schema_version": 1,
            "task": {"name": "Clean No Env Notes"},
            "definition": {
                "nodes": [
                    {
                        "id": "echo",
                        "display_name": "Echo",
                        "operator": "bash",
                        "config": {"command": "echo hi"},
                    }
                ],
                "edges": [],
            },
            "connection_refs": {},
            "task_refs": {},
        }
        clean_preview = client.post(
            "/dags/import",
            json={"document": clean_doc, "dry_run": True},
        )
        assert clean_preview.status_code == 200, clean_preview.text
        assert clean_preview.json()["environment_notes"] == {
            "file_paths": [],
            "run_as_user": None,
            "failure_alerts": {
                "alert_on_failure": False,
                "email_to_count": 0,
                "email_cc_count": 0,
                "email_bcc_count": 0,
                "has_webhook_path": False,
            },
        }

        custom_user_doc = {
            **clean_doc,
            "task": {"name": "Explicit Run-As Task", "run_as_user": "etl_user"},
        }
        custom_preview = client.post(
            "/dags/import",
            json={"document": custom_user_doc, "dry_run": True},
        )
        assert custom_preview.status_code == 200, custom_preview.text
        assert custom_preview.json()["environment_notes"]["run_as_user"] == "etl_user"
    finally:
        monkeypatch.delenv("OPERATOR_RUN_AS_USER", raising=False)
        get_settings.cache_clear()
