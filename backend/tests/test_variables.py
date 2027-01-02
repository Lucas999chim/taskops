"""Centralized Variables: RBAC, encryption, audit, templates, and Python SDK."""

from __future__ import annotations

import json
from datetime import timezone

import pytest
from sqlalchemy import select

import taskops
from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.audit import Audit
from app.models.variable import Variable
from app.services.node_runner import _mask_outcome
from app.services.operators.types import OperatorOutcome
from app.services.reschedule import wake_hidden
from app.services.secrets import decrypt_secret, encrypt_secret
from app.services.xcom import BoundInput, ExpandSite, TemplateScope, render_templates
from app.worker import poll_once
from tests.rbac_helpers import (
    add_team_member,
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    login,
)

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


@pytest.fixture()
def node_mode(monkeypatch):
    monkeypatch.setenv("NODE_LEVEL_CONCURRENCY", "1")
    monkeypatch.setenv("NODE_CANCEL_POLL_MS", "50")
    monkeypatch.setenv("NODE_LEASE_TTL_SECONDS", "60")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def _create_variable(
    client,
    key: str,
    value: str,
    *,
    team_id: int | None = None,
    is_secret: bool = False,
    description: str = "",
    headers: dict[str, str] | None = None,
):
    body: dict[str, object] = {
        "key": key,
        "value": value,
        "is_secret": is_secret,
        "description": description,
    }
    if team_id is not None:
        body["team_id"] = team_id
    return client.post("/variables", json=body, headers=headers or {})


def _variable(client, headers: dict[str, str], key: str) -> dict:
    response = client.get("/variables", headers=headers)
    assert response.status_code == 200, response.text
    for row in response.json():
        if row["key"] == key:
            return row
    raise AssertionError(f"variable {key} not listed")


def _audit_rows() -> list[Audit]:
    with get_session_factory()() as session:
        return list(
            session.scalars(select(Audit).where(Audit.resource_type == "variable")).all()
        )


def _publish_definition(
    client,
    name: str,
    definition: dict,
    *,
    folder_id: int | None = None,
    pass_output: bool = False,
) -> int:
    body: dict[str, object] = {"name": name, "concurrency": 2}
    if folder_id is not None:
        body["folder_id"] = folder_id
    if pass_output:
        body["pass_output_to_downstream"] = True
    created = client.post("/dags", json=body)
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": definition},
    )
    assert version.status_code == 201, version.text
    return dag_id


def _bash_definition(command: str, *, variables: list[dict] | None = None) -> dict:
    return {
        "nodes": [
            {
                "id": "run",
                "display_name": "run",
                "operator": "bash",
                "config": {"command": command},
            }
        ],
        "edges": [],
        "variables": variables or [],
    }


def _python_definition(code: str) -> dict:
    return {
        "nodes": [
            {
                "id": "py",
                "display_name": "py",
                "operator": "python",
                "config": {"code": code},
            }
        ],
        "edges": [],
        "variables": [],
    }


def _run_as(client, dag_id: int, headers: dict[str, str] | None = None) -> tuple[int, dict, str]:
    triggered = client.post(
        f"/dags/{dag_id}/trigger", json={"inputs": {}}, headers=headers or {}
    )
    assert triggered.status_code == 201, triggered.text
    run_id = int(triggered.json()["id"])
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    attempt = next(row for row in body["attempts"] if row.get("node_id"))
    log_response = client.get(f"/runs/{run_id}/attempts/{attempt['id']}/log").json()
    log = log_response["content"]
    return run_id, body, log


# ---------------------------------------------------------------------------
# CRUD, encryption, and audit
# ---------------------------------------------------------------------------


def test_variable_crud_encrypts_secrets_and_audit_never_stores_values(client):
    team_id = create_team(client, "Variables Team")
    plaintext = "s3cr3t-value-98765"
    created_plain = _create_variable(
        client, "REPORT_ROOT", "/data/reports", description="Shared report root"
    )
    assert created_plain.status_code == 201, created_plain.text
    plain = created_plain.json()
    assert plain["key"] == "REPORT_ROOT"
    assert plain["value"] == "/data/reports"
    assert plain["is_secret"] is False
    assert plain["has_value"] is True
    assert plain["value_masked"] is None
    assert plain["team_id"] is None
    assert plain["team_name"] is None
    assert plain["description"] == "Shared report root"

    created_secret = _create_variable(
        client,
        "DB_PASSWORD",
        plaintext,
        team_id=team_id,
        is_secret=True,
        description="Warehouse password",
    )
    assert created_secret.status_code == 201, created_secret.text
    assert plaintext not in created_secret.text
    secret = created_secret.json()
    assert secret["value"] is None
    assert secret["is_secret"] is True
    assert secret["has_value"] is True
    assert secret["value_masked"] == "••••••••"
    assert secret["team_id"] == team_id
    assert secret["team_name"] == "Variables Team"

    with get_session_factory()() as session:
        row = session.scalar(select(Variable).where(Variable.key == "DB_PASSWORD"))
        assert row is not None
        assert row.value != plaintext
        assert plaintext not in row.value
        assert decrypt_secret(row.value) == plaintext
        assert row.is_secret is True

    listed = client.get("/variables")
    assert listed.status_code == 200, listed.text
    assert plaintext not in listed.text
    by_key = {row["key"]: row for row in listed.json()}
    assert by_key["REPORT_ROOT"]["value"] == "/data/reports"
    assert by_key["DB_PASSWORD"]["value"] is None
    assert by_key["DB_PASSWORD"]["has_value"] is True
    assert by_key["DB_PASSWORD"]["value_masked"] == "••••••••"

    # PATCH without value keeps the stored secret ciphertext intact.
    patched = client.patch(
        f"/variables/{secret['id']}", json={"description": "Rotated later"}
    )
    assert patched.status_code == 200, patched.text
    assert plaintext not in patched.text
    assert patched.json()["description"] == "Rotated later"
    assert patched.json()["value"] is None
    with get_session_factory()() as session:
        row = session.get(Variable, secret["id"])
        assert decrypt_secret(row.value) == plaintext

    # PATCH with a new value re-encrypts it.
    replacement = "n3w-s3cr3t-value-4444"
    rotated = client.patch(
        f"/variables/{secret['id']}", json={"value": replacement}
    )
    assert rotated.status_code == 200, rotated.text
    assert replacement not in rotated.text
    assert rotated.json()["value_masked"] == "••••••••"
    with get_session_factory()() as session:
        row = session.get(Variable, secret["id"])
        assert row.value != replacement
        assert decrypt_secret(row.value) == replacement

    # Toggling is_secret off reveals the stored plaintext once; toggling back
    # on encrypts it again without requiring a value in the request.
    revealed = client.patch(
        f"/variables/{secret['id']}", json={"is_secret": False}
    )
    assert revealed.status_code == 200, revealed.text
    assert revealed.json()["is_secret"] is False
    assert revealed.json()["value"] == replacement
    assert revealed.json()["value_masked"] is None
    with get_session_factory()() as session:
        row = session.get(Variable, secret["id"])
        assert row.value == replacement

    rehidden = client.patch(
        f"/variables/{secret['id']}", json={"is_secret": True}
    )
    assert rehidden.status_code == 200, rehidden.text
    assert rehidden.json()["value"] is None
    assert rehidden.json()["value_masked"] == "••••••••"
    with get_session_factory()() as session:
        row = session.get(Variable, secret["id"])
        assert row.value != replacement
        assert decrypt_secret(row.value) == replacement

    # Global admin may move a Team variable to Global and back.
    moved = client.patch(f"/variables/{secret['id']}", json={"team_id": None})
    assert moved.status_code == 200, moved.text
    assert moved.json()["team_id"] is None
    assert moved.json()["team_name"] is None

    deleted = client.delete(f"/variables/{secret['id']}")
    assert deleted.status_code == 204, deleted.text
    with get_session_factory()() as session:
        assert session.get(Variable, secret["id"]) is None

    audits = _audit_rows()
    actions = [row.action for row in audits]
    assert "variable_created" in actions
    assert "variable_updated" in actions
    assert actions.count("variable_deleted") >= 1
    for row in audits:
        dumped = json.dumps(row.detail)
        assert plaintext not in dumped
        assert replacement not in dumped
        assert "value" not in (row.detail or {})
    created_secret_audit = next(
        row for row in audits if row.action == "variable_created" and row.detail["key"] == "DB_PASSWORD"
    )
    assert created_secret_audit.detail["team_id"] == team_id
    assert created_secret_audit.detail["is_secret"] is True
    updated = next(
        row
        for row in audits
        if row.action == "variable_updated" and row.detail["key"] == "DB_PASSWORD"
    )
    assert "description" in updated.detail["changed_fields"]
    deleted_audit = next(
        row for row in audits if row.action == "variable_deleted" and row.detail["key"] == "DB_PASSWORD"
    )
    assert deleted_audit.detail["is_secret"] is True


def test_variable_key_validation_uniqueness_and_required_patch_fields(client):
    team_a = create_team(client, "Unique A")
    team_b = create_team(client, "Unique B")
    for bad in ("1BAD", "bad-key", "bad key", "bad.key", "", "x" * 129):
        response = _create_variable(client, bad, "value")
        assert response.status_code == 422, (bad, response.text)

    first = _create_variable(client, "SHARED_KEY", "global")
    assert first.status_code == 201, first.text
    global_id = first.json()["id"]
    duplicate_global = _create_variable(client, "SHARED_KEY", "again")
    assert duplicate_global.status_code == 409, duplicate_global.text

    # The same key is valid once per team alongside the Global row.
    team_a_row = _create_variable(client, "SHARED_KEY", "team-a", team_id=team_a)
    assert team_a_row.status_code == 201, team_a_row.text
    team_b_row = _create_variable(client, "SHARED_KEY", "team-b", team_id=team_b)
    assert team_b_row.status_code == 201, team_b_row.text
    duplicate_team = _create_variable(client, "SHARED_KEY", "again", team_id=team_a)
    assert duplicate_team.status_code == 409, duplicate_team.text

    missing_team = _create_variable(client, "OTHER_KEY", "value", team_id=99999)
    assert missing_team.status_code == 422, missing_team.text

    assert client.patch(f"/variables/{global_id}", json={"value": None}).status_code == 422
    assert client.patch(f"/variables/{global_id}", json={"description": None}).status_code == 422
    assert client.patch(f"/variables/{global_id}", json={"is_secret": None}).status_code == 422
    assert client.patch("/variables/999999", json={"description": "x"}).status_code == 404

    # A Team with Variables cannot be deleted and silently promoted to Global.
    blocked = client.delete(f"/teams/{team_a}")
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["detail"]["variables"][0]["key"] == "SHARED_KEY"
    assert client.delete(f"/variables/{team_a_row.json()['id']}").status_code == 204
    assert client.delete(f"/teams/{team_a}").status_code == 204


# ---------------------------------------------------------------------------
# Team scope RBAC
# ---------------------------------------------------------------------------


def test_global_admin_team_admin_and_editor_variable_permissions(client):
    team_a = create_team(client, "RBAC Team A")
    team_b = create_team(client, "RBAC Team B")
    folder_id = create_folder(client, "RBAC Folder")

    global_row = _create_variable(client, "GLOBAL_SETTING", "global").json()
    team_a_row = _create_variable(
        client, "TEAM_SETTING", "team-a", team_id=team_a
    ).json()
    team_b_row = _create_variable(
        client, "TEAM_SETTING", "team-b", team_id=team_b
    ).json()

    # Team admin of Team A only: create/list/update/delete Team A variables.
    create_local_user(client, "team-admin-a")
    add_team_member(client, team_a, "team-admin-a", is_team_admin=True)
    admin_a = login(client, "team-admin-a")
    assert client.get("/auth/me", headers=admin_a).json()["can_read_variables"] is True

    listed = client.get("/variables", headers=admin_a)
    assert listed.status_code == 200, listed.text
    listed_rows = listed.json()
    assert {row["id"] for row in listed_rows} == {global_row["id"], team_a_row["id"]}
    assert "team-b" not in listed.text

    own = _create_variable(
        client, "NEW_TEAM_KEY", "own", team_id=team_a, headers=admin_a
    )
    assert own.status_code == 201, own.text
    assert own.json()["team_name"] == "RBAC Team A"
    assert _create_variable(client, "NO_SCOPE", "x", headers=admin_a).status_code == 403
    assert (
        _create_variable(
            client, "CROSS_TEAM", "x", team_id=team_b, headers=admin_a
        ).status_code
        == 403
    )

    # Team admin edits own team rows but cannot touch Global or Team B rows.
    assert (
        client.patch(
            f"/variables/{team_a_row['id']}",
            json={"description": "updated", "value": "new-team-a"},
            headers=admin_a,
        ).status_code
        == 200
    )
    assert (
        client.patch(
            f"/variables/{global_row['id']}",
            json={"description": "nope"},
            headers=admin_a,
        ).status_code
        == 403
    )
    assert (
        client.patch(
            f"/variables/{team_b_row['id']}",
            json={"description": "nope"},
            headers=admin_a,
        ).status_code
        == 403
    )
    assert (
        client.patch(
            f"/variables/{team_a_row['id']}",
            json={"team_id": None},
            headers=admin_a,
        ).status_code
        == 403
    )
    assert (
        client.patch(
            f"/variables/{team_a_row['id']}",
            json={"team_id": team_b},
            headers=admin_a,
        ).status_code
        == 403
    )
    assert (
        client.delete(f"/variables/{global_row['id']}", headers=admin_a).status_code
        == 403
    )
    assert (
        client.delete(f"/variables/{team_b_row['id']}", headers=admin_a).status_code
        == 403
    )
    assert (
        client.delete(f"/variables/{own.json()['id']}", headers=admin_a).status_code
        == 204
    )

    # Task editor (folder Editor, Team A member) reads Global + Team A, never writes.
    create_local_user(client, "variable-editor")
    add_team_member(client, team_a, "variable-editor")
    grant_folder_acl(client, folder_id, "variable-editor", "Editor")
    editor = login(client, "variable-editor")
    assert client.get("/auth/me", headers=editor).json()["can_read_variables"] is True
    editor_rows = client.get("/variables", headers=editor)
    assert editor_rows.status_code == 200, editor_rows.text
    assert {row["id"] for row in editor_rows.json()} == {
        global_row["id"],
        team_a_row["id"],
    }
    assert (
        _create_variable(
            client, "EDITOR_KEY", "x", team_id=team_a, headers=editor
        ).status_code
        == 403
    )
    assert (
        client.patch(
            f"/variables/{team_a_row['id']}",
            json={"description": "nope"},
            headers=editor,
        ).status_code
        == 403
    )
    assert (
        client.delete(f"/variables/{team_a_row['id']}", headers=editor).status_code
        == 403
    )

    # Viewer with no edit/admin role gets 403 and no variable metadata.
    create_local_user(client, "variable-viewer")
    grant_folder_acl(client, folder_id, "variable-viewer", "Viewer")
    viewer = login(client, "variable-viewer")
    assert client.get("/auth/me", headers=viewer).json()["can_read_variables"] is False
    forbidden = client.get("/variables", headers=viewer)
    assert forbidden.status_code == 403, forbidden.text
    assert "TEAM_SETTING" not in forbidden.text
    assert _create_variable(client, "VIEWER_KEY", "x", headers=viewer).status_code == 403


def test_variable_team_scope_probing_returns_403_before_team_existence(client):
    team_a = create_team(client, "Probe Team A")
    team_b = create_team(client, "Probe Team B")
    created_row = _create_variable(client, "PROBE_KEY", "owned", team_id=team_a)
    assert created_row.status_code == 201, created_row.text
    row_id = created_row.json()["id"]

    create_local_user(client, "team-admin-probe")
    add_team_member(client, team_a, "team-admin-probe", is_team_admin=True)
    team_admin = login(client, "team-admin-probe")
    # An existing foreign Team and a nonexistent Team both return 403.
    for team_id in (team_b, 99999):
        created = _create_variable(
            client, "PROBE_NEW", "x", team_id=team_id, headers=team_admin
        )
        assert created.status_code == 403, (team_id, created.text)
        moved = client.patch(
            f"/variables/{row_id}", json={"team_id": team_id}, headers=team_admin
        )
        assert moved.status_code == 403, (team_id, moved.text)

    # A non-member viewer also sees 403 for both existing and missing Teams.
    create_local_user(client, "variable-probe-viewer")
    viewer = login(client, "variable-probe-viewer")
    for team_id in (team_a, 99999):
        created = _create_variable(
            client, "VIEWER_PROBE", "x", team_id=team_id, headers=viewer
        )
        assert created.status_code == 403, (team_id, created.text)
        patched = client.patch(
            f"/variables/{row_id}", json={"team_id": team_id}, headers=viewer
        )
        assert patched.status_code == 403, (team_id, patched.text)

    # Only fully authorized admins learn that a missing Team is invalid.
    missing = _create_variable(client, "ADMIN_PROBE", "x", team_id=99999)
    assert missing.status_code == 422, missing.text
    row = _variable(client, {}, "PROBE_KEY")
    assert row["team_id"] == team_a


def test_secret_variables_reject_empty_values_and_never_report_has_value(client):
    team_id = create_team(client, "Empty Secret Team")
    for team in (None, team_id):
        rejected = _create_variable(
            client, "EMPTY_SECRET", "", is_secret=True, team_id=team
        )
        assert rejected.status_code == 422, rejected.text
        assert "non-empty" in rejected.json()["detail"]

    created = _create_variable(
        client, "SECRET_TO_CLEAR", "initial", is_secret=True, team_id=team_id
    )
    assert created.status_code == 201, created.text
    secret_id = created.json()["id"]
    cleared = client.patch(f"/variables/{secret_id}", json={"value": ""})
    assert cleared.status_code == 422, cleared.text
    assert _variable(client, {}, "SECRET_TO_CLEAR")["has_value"] is True

    # An empty plaintext variable stays valid, but cannot be promoted to a secret.
    plain = _create_variable(client, "EMPTY_PLAIN", "", is_secret=False)
    assert plain.status_code == 201, plain.text
    assert plain.json()["has_value"] is False
    plain_id = plain.json()["id"]
    assert (
        client.patch(f"/variables/{plain_id}", json={"is_secret": True}).status_code
        == 422
    )
    assert (
        client.patch(
            f"/variables/{plain_id}", json={"is_secret": True, "value": ""}
        ).status_code
        == 422
    )
    plain_row = _variable(client, {}, "EMPTY_PLAIN")
    assert plain_row["is_secret"] is False
    assert plain_row["has_value"] is False

    # A legacy row holding the encryption of an empty string reports false.
    with get_session_factory()() as session:
        session.add(
            Variable(
                key="LEGACY_EMPTY_SECRET",
                value=encrypt_secret(""),
                is_secret=True,
                description="",
            )
        )
        session.commit()
    legacy = _variable(client, {}, "LEGACY_EMPTY_SECRET")
    assert legacy["is_secret"] is True
    assert legacy["has_value"] is False


# ---------------------------------------------------------------------------
# Template resolution and masking
# ---------------------------------------------------------------------------


def test_centralized_variable_precedence_in_bash_templates(client):
    team_a = create_team(client, "Template Team A")
    team_b = create_team(client, "Template Team B")
    folder_id = create_folder(client, "Template Folder")
    create_local_user(client, "template-runner-a")
    create_local_user(client, "template-runner-b")
    add_team_member(client, team_a, "template-runner-a")
    add_team_member(client, team_b, "template-runner-b")
    grant_folder_acl(client, folder_id, "template-runner-a", "Runner")
    grant_folder_acl(client, folder_id, "template-runner-b", "Runner")
    runner_a = login(client, "template-runner-a")
    runner_b = login(client, "template-runner-b")

    assert _create_variable(client, "API_HOST", "global.example").status_code == 201
    assert (
        _create_variable(
            client, "API_HOST", "team-a.example", team_id=team_a
        ).status_code
        == 201
    )

    dag_global = _publish_definition(
        client,
        "Template precedence",
        _bash_definition('echo "host={{ var.API_HOST }}"'),
        folder_id=folder_id,
    )
    _, body_a, log_a = _run_as(client, dag_global, runner_a)
    assert body_a["status"] == "success"
    assert "host=team-a.example" in log_a
    assert "host=global.example" not in log_a

    _, body_b, log_b = _run_as(client, dag_global, runner_b)
    assert body_b["status"] == "success"
    assert "host=global.example" in log_b
    assert "host=team-a.example" not in log_b

    # Task-local variables beat both Team and Global centralized rows.
    dag_local = _publish_definition(
        client,
        "Template local precedence",
        _bash_definition(
            'echo "host={{ var.API_HOST }}"',
            variables=[{"name": "API_HOST", "value": "task-local.example"}],
        ),
        folder_id=folder_id,
    )
    _, body_local, log_local = _run_as(client, dag_local, runner_a)
    assert body_local["status"] == "success"
    assert "host=task-local.example" in log_local
    assert "host=team-a.example" not in log_local

    # A missing key without a task-local or centralized row fails cleanly.
    dag_missing = _publish_definition(
        client,
        "Template missing",
        _bash_definition('echo "{{ var.NO_SUCH_VAR }}"'),
        folder_id=folder_id,
    )
    _, body_missing, log_missing = _run_as(client, dag_missing, runner_a)
    assert body_missing["status"] == "failed"
    assert "variable missing: NO_SUCH_VAR" in log_missing
    assert body_missing["attempts"][0]["status"] == "failed"


def test_secret_variables_are_masked_in_logs_and_log_previews(client):
    team_id = create_team(client, "Secret Team")
    folder_id = create_folder(client, "Secret Folder")
    create_local_user(client, "secret-runner")
    add_team_member(client, team_id, "secret-runner")
    grant_folder_acl(client, folder_id, "secret-runner", "Runner")
    runner = login(client, "secret-runner")

    secret_value = "top-secret-value-4242"
    created = _create_variable(
        client,
        "DB_PASSWORD",
        secret_value,
        team_id=team_id,
        is_secret=True,
    )
    assert created.status_code == 201, created.text

    dag_id = _publish_definition(
        client,
        "Secret template masking",
        _bash_definition('echo "db password={{ var.DB_PASSWORD }}"'),
        folder_id=folder_id,
    )
    _, body, log = _run_as(client, dag_id, runner)
    assert body["status"] == "success"
    assert "db password=***" in log
    assert secret_value not in log

    # for_log() swaps every secret Variable for *** while real rendering keeps
    # the value; non-secret Variables are unchanged.
    scope = TemplateScope(
        variables={"TOKEN": secret_value, "PLAIN": "visible"},
        inputs={},
        secret_variables=frozenset({"TOKEN"}),
    )
    sites = (ExpandSite(("command",), "command"),)
    rendered = render_templates(
        {"command": "echo {{ var.TOKEN }} {{ var.PLAIN }}"},
        sites=sites,
        parents=set(),
        xcom={},
        scope=scope,
    )
    assert rendered["command"] == f"echo {secret_value} visible"
    visible = render_templates(
        {"command": "echo {{ var.TOKEN }} {{ var.PLAIN }}"},
        sites=sites,
        parents=set(),
        xcom={},
        scope=scope.for_log(),
    )
    assert visible["command"] == "echo *** visible"
    assert secret_value not in json.dumps(visible)

    # mask_text() also covers sensitive inputs and keeps longer secrets first.
    mixed = TemplateScope(
        variables={"TOKEN": secret_value},
        inputs={"pin": BoundInput("string", "1234", True, False)},
        secret_variables=frozenset({"TOKEN"}),
    )
    assert mixed.mask_text(f"token={secret_value} pin=1234") == "token=*** pin=***"
    assert secret_value in mixed.secret_values()
    assert "1234" in mixed.secret_values()


@pytest.mark.parametrize(
    ("key", "secret", "utc_iso"),
    [
        ("QA_WAKE_AT", "2099-01-01T00:00:00+00:00", "2099-01-01T00:00:00+00:00"),
        # Reformatting to UTC must not leak a secret that was written with an
        # offset: masking relies on the masked render, not substring matching.
        ("QA_WAKE_OFFSET", "2099-06-01T08:30:00+08:00", "2099-06-01T00:30:00+00:00"),
        ("QA_WAKE_Z", "2099-03-01T12:00:00Z", "2099-03-01T12:00:00+00:00"),
    ],
)
def test_wait_secret_target_masks_attempt_log_and_public_summary(
    client, node_mode, key, secret, utc_iso
):
    team_id = create_team(client, "Wait Secret Team")
    folder_id = create_folder(client, "Wait Secret Folder")
    create_local_user(client, "wait-runner")
    add_team_member(client, team_id, "wait-runner")
    grant_folder_acl(client, folder_id, "wait-runner", "Runner")
    runner = login(client, "wait-runner")

    created = _create_variable(client, key, secret, team_id=team_id, is_secret=True)
    assert created.status_code == 201, created.text
    dag_id = _publish_definition(
        client,
        "Wait secret masking",
        {
            "nodes": [
                {
                    "id": "wait",
                    "display_name": "wait",
                    "operator": "timedelta",
                    "config": {
                        "mode": "target_time",
                        "target_time": f"{{{{ var.{key} }}}}",
                    },
                }
            ],
            "edges": [],
            "variables": [],
        },
        folder_id=folder_id,
    )
    triggered = client.post(f"/dags/{dag_id}/trigger", json={"inputs": {}}, headers=runner)
    assert triggered.status_code == 201, triggered.text
    run_id = int(triggered.json()["id"])
    assert poll_once() is not None

    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "running"
    wait = next(row for row in body["attempts"] if row["node_id"] == "wait")
    assert wait["status"] == "rescheduled"
    # The real wake time stays internal for the scheduler; the Run API hides it.
    assert wait["reschedule_at"] is None
    assert wait["reschedule_summary"] == "wait until ***"
    assert wait["sensor_state"] == {
        "summary": "wait until ***",
        "__summary__": "wait until ***",
        "__round__": 1,
        "__soft_fail__": False,
        "__wake_hidden__": True,
    }
    serialized = json.dumps(body)
    assert secret not in serialized
    assert utc_iso not in serialized

    log = client.get(f"/runs/{run_id}/attempts/{wait['id']}/log").json()["content"]
    assert secret not in log
    assert utc_iso not in log
    assert "running timedelta: wait until ***" in log
    assert "rescheduled (round 1): wait until ***; next check at ***" in log

    with get_session_factory()() as session:
        attempt = session.get(Attempt, wait["id"])
        assert wake_hidden(attempt.sensor_state) is True
        assert attempt.reschedule_at is not None
        assert attempt.reschedule_at.astimezone(timezone.utc).isoformat() == utc_iso
        assert secret not in json.dumps(attempt.sensor_state)

    listed = client.get("/node-runs", params={"kind": "formal", "status": "rescheduled"})
    assert listed.status_code == 200, listed.text
    row = next(item for item in listed.json()["items"] if item["attempt_id"] == wait["id"])
    assert row["reschedule_at"] is None
    assert row["reschedule_summary"] == "wait until ***"
    row_text = json.dumps(row)
    assert secret not in row_text
    assert utc_iso not in row_text


def test_node_runner_masks_reschedule_summary_and_sensor_state():
    secret_value = "top-secret-value-4242"
    scope = TemplateScope(
        variables={"TOKEN": secret_value},
        inputs={},
        secret_variables=frozenset({"TOKEN"}),
    )
    outcome = OperatorOutcome(
        "reschedule",
        f"poll with {secret_value}",
        wake_at=None,
        sensor_state={
            "summary": f"waiting with {secret_value}",
            "nested": [f"path/{secret_value}", 3],
            "kept": True,
        },
        summary=f"waiting with {secret_value}",
    )
    masked = _mask_outcome(outcome, scope)
    assert secret_value not in json.dumps(masked.sensor_state)
    assert masked.summary == "waiting with ***"
    assert masked.message == "poll with ***"
    assert masked.sensor_state == {
        "summary": "waiting with ***",
        "nested": ["path/***", 3],
        "kept": True,
    }
    plain = OperatorOutcome("success", "completed", summary="no secrets")
    assert _mask_outcome(plain, scope) is plain


# ---------------------------------------------------------------------------
# Python SDK
# ---------------------------------------------------------------------------


def test_taskops_variable_resolves_scope_defaults_and_masks_secrets(client):
    team_id = create_team(client, "SDK Team")
    folder_id = create_folder(client, "SDK Folder")
    create_local_user(client, "sdk-runner")
    add_team_member(client, team_id, "sdk-runner")
    grant_folder_acl(client, folder_id, "sdk-runner", "Runner")
    runner = login(client, "sdk-runner")

    secret_value = "python-secret-value-777"
    assert _create_variable(client, "REPORT_ROOT", "/global/reports").status_code == 201
    assert (
        _create_variable(
            client, "REPORT_ROOT", "/team/reports", team_id=team_id
        ).status_code
        == 201
    )
    assert (
        _create_variable(
            client,
            "SDK_SECRET",
            secret_value,
            team_id=team_id,
            is_secret=True,
        ).status_code
        == 201
    )

    code = "\n".join(
        [
            "import json, taskops",
            'root = taskops.variable("REPORT_ROOT")',
            'missing = taskops.variable("MISSING_KEY", default="/tmp")',
            'secret = taskops.variable("SDK_SECRET")',
            'print("root=" + root)',
            'print("default=" + str(missing))',
            'print("secret=" + secret)',
            'print("XCOM " + json.dumps({"root": root, "default": str(missing)}))',
        ]
    )
    dag_id = _publish_definition(
        client,
        "SDK variables",
        _python_definition(code),
        folder_id=folder_id,
        pass_output=True,
    )
    _, body, log = _run_as(client, dag_id, runner)
    assert body["status"] == "success", log
    assert "root=/team/reports" in log
    assert "default=/tmp" in log
    assert "secret=***" in log
    assert "/global/reports" not in log
    assert secret_value not in log
    xcom = client.get(f"/runs/{body['id']}/xcom")
    assert xcom.status_code == 200, xcom.text
    attempts = xcom.json()["attempts"]
    values = next(row["xcom"]["values"] for row in attempts if row["node_id"] == "py")
    assert values["root"] == "/team/reports"
    assert values["default"] == "/tmp"

    # A missing key without a default raises KeyError and fails the node cleanly.
    missing_dag = _publish_definition(
        client,
        "SDK missing variable",
        _python_definition(
            'import taskops\nprint(taskops.variable("ABSENT_KEY"))'
        ),
        folder_id=folder_id,
    )
    _, missing_body, missing_log = _run_as(client, missing_dag, runner)
    assert missing_body["status"] == "failed"
    assert "KeyError" in missing_log
    assert "ABSENT_KEY" in missing_log

    # Invalid keys are refused before any broker request.
    with pytest.raises(taskops.TaskOpsError):
        taskops.variable("bad-key")


def test_taskops_variable_prefers_task_local_over_team_and_global(client):
    team_id = create_team(client, "SDK Local Team")
    folder_id = create_folder(client, "SDK Local Folder")
    create_local_user(client, "sdk-local-runner")
    add_team_member(client, team_id, "sdk-local-runner")
    grant_folder_acl(client, folder_id, "sdk-local-runner", "Runner")
    runner = login(client, "sdk-local-runner")

    secret_value = "local-team-secret-888"
    assert _create_variable(client, "REPORT_ROOT", "/global/reports").status_code == 201
    assert (
        _create_variable(
            client, "REPORT_ROOT", "/team/reports", team_id=team_id
        ).status_code
        == 201
    )
    assert (
        _create_variable(
            client, "TEAM_SECRET", secret_value, team_id=team_id, is_secret=True
        ).status_code
        == 201
    )

    code = "\n".join(
        [
            "import json, taskops",
            'root = taskops.variable("REPORT_ROOT")',
            'local_only = taskops.variable("LOCAL_ONLY")',
            'missing = taskops.variable("MISSING_KEY", default="/tmp")',
            'secret = taskops.variable("TEAM_SECRET")',
            'print("root=" + root)',
            'print("local_only=" + local_only)',
            'print("default=" + str(missing))',
            'print("secret=" + secret)',
            'print("XCOM " + json.dumps({"root": root, "local_only": local_only}))',
        ]
    )
    definition = {
        "nodes": [
            {
                "id": "py",
                "display_name": "py",
                "operator": "python",
                "config": {"code": code},
            }
        ],
        "edges": [],
        "variables": [
            {"name": "REPORT_ROOT", "value": "/local/reports"},
            {"name": "LOCAL_ONLY", "value": "local-only-value-152"},
        ],
    }
    dag_id = _publish_definition(
        client,
        "SDK local precedence",
        definition,
        folder_id=folder_id,
        pass_output=True,
    )
    _, body, log = _run_as(client, dag_id, runner)
    assert body["status"] == "success", log
    assert "root=/local/reports" in log
    assert "local_only=local-only-value-152" in log
    assert "default=/tmp" in log
    assert "secret=***" in log
    assert "/team/reports" not in log
    assert "/global/reports" not in log
    assert secret_value not in log
    xcom = client.get(f"/runs/{body['id']}/xcom")
    assert xcom.status_code == 200, xcom.text
    values = next(
        row["xcom"]["values"] for row in xcom.json()["attempts"] if row["node_id"] == "py"
    )
    assert values == {"root": "/local/reports", "local_only": "local-only-value-152"}

    # Python Branch uses the same parent-side broker and precedence.
    branch_definition = {
        "nodes": [
            {
                "id": "gate",
                "display_name": "gate",
                "operator": "python_branch",
                "config": {
                    "code": (
                        "import taskops\n"
                        "pick = taskops.variable('PICK')\n"
                        "print('BRANCH ' + ('\"left\"' if pick == 'left-local' else '\"right\"'))\n"
                    )
                },
            },
            {"id": "left", "display_name": "left", "operator": "bash", "config": {"command": "true"}},
            {"id": "right", "display_name": "right", "operator": "bash", "config": {"command": "true"}},
        ],
        "edges": [
            {"source": "gate", "target": "left"},
            {"source": "gate", "target": "right"},
        ],
        "variables": [{"name": "PICK", "value": "left-local"}],
    }
    branch_dag = _publish_definition(
        client, "SDK branch local precedence", branch_definition, folder_id=folder_id
    )
    triggered = client.post(
        f"/dags/{branch_dag}/trigger", json={"inputs": {}}, headers=runner
    )
    assert triggered.status_code == 201, triggered.text
    branch_run = int(triggered.json()["id"])
    assert poll_once() == branch_run
    branch_body = client.get(f"/runs/{branch_run}").json()
    statuses = {row["node_id"]: row["status"] for row in branch_body["attempts"]}
    assert branch_body["status"] == "success", branch_body
    assert statuses["gate"] == "success"
    assert statuses["left"] == "success"
    assert statuses["right"] == "skipped"


def test_variable_references_visibility_overrides_and_malformed_defs(client):
    from app.models.dag import Dag

    team_a = create_team(client, "VarRef Team A")
    team_b = create_team(client, "VarRef Team B")
    visible_folder = create_folder(client, "VarRef Visible Folder")
    hidden_folder = create_folder(client, "VarRef Hidden Folder")
    create_local_user(client, "varref-editor-a")
    create_local_user(client, "varref-editor-b")
    create_local_user(client, "varref-viewer")
    add_team_member(client, team_a, "varref-editor-a")
    add_team_member(client, team_b, "varref-editor-b")
    grant_folder_acl(client, visible_folder, "varref-editor-a", "Editor")
    grant_folder_acl(client, visible_folder, "varref-viewer", "Viewer")
    grant_folder_acl(client, hidden_folder, "varref-editor-b", "Editor")
    editor_a = login(client, "varref-editor-a")
    editor_b = login(client, "varref-editor-b")
    viewer = login(client, "varref-viewer")

    global_var = _create_variable(client, "SHARED_REF", "val")
    assert global_var.status_code == 201, global_var.text
    global_var_id = int(global_var.json()["id"])

    team_a_var = _create_variable(client, "TEAM_A_REF", "val", team_id=team_a)
    assert team_a_var.status_code == 201, team_a_var.text
    team_a_var_id = int(team_a_var.json()["id"])

    # Task A: draft-only reference.
    task_a = client.post(
        "/dags", json={"name": "Ref Draft Task", "folder_id": visible_folder}
    )
    assert task_a.status_code == 201, task_a.text
    task_a_id = int(task_a.json()["id"])
    assert (
        client.put(
            f"/dags/{task_a_id}/draft",
            json={"definition": _bash_definition("echo {{ var.SHARED_REF }}")},
        ).status_code
        == 200
    )

    # Task B: active version references var, draft no longer does.
    task_b_id = _publish_definition(
        client,
        "Ref Active Task",
        _bash_definition("echo {{ var.SHARED_REF }}"),
        folder_id=visible_folder,
    )
    assert (
        client.put(
            f"/dags/{task_b_id}/draft",
            json={"definition": _bash_definition("echo plain")},
        ).status_code
        == 200
    )

    # Task C: local Start variable overrides centralized SHARED_REF.
    _publish_definition(
        client,
        "Ref Overridden Task",
        _bash_definition(
            "echo {{ var.SHARED_REF }}",
            variables=[{"name": "SHARED_REF", "value": "local-override"}],
        ),
        folder_id=visible_folder,
    )

    # Task D: hidden from editor_a; active version references SHARED_REF.
    task_d_id = _publish_definition(
        client,
        "Ref Hidden Secret Task",
        _bash_definition("echo {{ var.SHARED_REF }}"),
        folder_id=hidden_folder,
    )

    # Task E: malformed definition must be skipped safely without 500.
    with get_session_factory()() as session:
        session.add(
            Dag(
                name="Ref Malformed Task",
                folder_id=visible_folder,
                draft_definition={
                    "nodes": [{"id": "n1", "operator": "bash", "config": {"command": "{{ var.SHARED_REF }}"}}],
                    "edges": [],
                    "variables": "not-a-list",
                },
            )
        )
        session.commit()

    # Non-admin editor sees A, B, and E (malformed variables list didn't crash or hide ref),
    # excludes C (overridden), and hides D's name in hidden_count.
    resp_a = client.get(f"/variables/{global_var_id}/references", headers=editor_a)
    assert resp_a.status_code == 200, resp_a.text
    assert "Ref Hidden Secret Task" not in resp_a.text
    body_a = resp_a.json()
    assert body_a["variable_id"] == global_var_id
    assert body_a["key"] == "SHARED_REF"
    assert [item["name"] for item in body_a["tasks"]] == [
        "Ref Active Task",
        "Ref Draft Task",
        "Ref Malformed Task",
    ]
    assert body_a["hidden_count"] == 1

    # Global admin sees every task including hidden task D.
    resp_admin = client.get(f"/variables/{global_var_id}/references")
    assert resp_admin.status_code == 200, resp_admin.text
    admin_body = resp_admin.json()
    assert [item["name"] for item in admin_body["tasks"]] == [
        "Ref Active Task",
        "Ref Draft Task",
        "Ref Hidden Secret Task",
        "Ref Malformed Task",
    ]
    assert any(item["id"] == task_d_id for item in admin_body["tasks"])
    assert admin_body["hidden_count"] == 0

    # Scope authorization matches variable read access.
    assert (
        client.get(f"/variables/{team_a_var_id}/references", headers=editor_b).status_code
        == 403
    )
    assert (
        client.get(f"/variables/{global_var_id}/references", headers=viewer).status_code
        == 403
    )
    assert client.get("/variables/999999/references").status_code == 404
