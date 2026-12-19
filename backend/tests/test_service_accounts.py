from __future__ import annotations

from app.database import get_session_factory
from app.models.dag_version import DagVersion
from app.models.run import CLEAR_CONFIRM_TEXT
from app.models.service_account import ServiceAccountSecret
from app.services.lifecycle import utcnow

_OPERATIONS = {
    ("post", "/auth/token"),
    ("get", "/auth/permissions"),
    ("get", "/dags/{dag_id}/versions"),
    ("get", "/dags/{dag_id}/input-schema"),
    ("post", "/dags/{dag_id}/trigger"),
    ("get", "/runs/{run_id}"),
    ("post", "/runs/{run_id}/cancel"),
    ("get", "/runs/{run_id}/attempts/{attempt_id}/log"),
}


def _dag(client, name: str, *, concurrency: int = 4) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": concurrency})
    assert created.status_code == 201, created.text
    return created.json()["id"]


def _bash(command: str = "true") -> dict:
    return {
        "nodes": [
            {
                "id": "write",
                "display_name": "write",
                "operator": "bash",
                "config": {"command": command},
            }
        ],
        "edges": [],
    }


def _with_region(command: str = "true") -> dict:
    return {
        "nodes": [
            {
                "id": "start",
                "display_name": "Start",
                "operator": "start",
                "config": {},
                "inputs": [{"name": "region", "type": "string", "required": True}],
            },
            {
                "id": "write",
                "display_name": "write",
                "operator": "bash",
                "config": {"command": command},
            },
        ],
        "edges": [{"source": "start", "target": "write"}],
    }


def _publish(client, dag_id: int, definition: dict | None = None) -> dict:
    created = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": _bash() if definition is None else definition},
    )
    assert created.status_code == 201, created.text
    return created.json()


def _archive_row(version_id: int) -> None:
    with get_session_factory()() as session:
        row = session.get(DagVersion, version_id)
        assert row is not None
        row.archived = True
        session.commit()


def _bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _create_account(client, name: str, dag_ids: list[int]) -> dict:
    created = client.post("/service-accounts", json={"name": name, "dag_ids": dag_ids})
    assert created.status_code == 201, created.text
    return created.json()


def _exchange(client, client_id: str, client_secret: str):
    return client.post(
        "/auth/token",
        json={"client_id": client_id, "client_secret": client_secret},
    )


def test_secret_is_shown_once_and_revoking_one_leaves_the_other(client):
    dag_id = _dag(client, "secret-task")
    _publish(client, dag_id)
    created = _create_account(client, "billing", [dag_id, dag_id])
    secret = created["client_secret"]
    assert isinstance(secret, str) and secret
    assert created["client_id"]
    assert created["enabled"] is True
    assert created["tasks"] == [{"id": dag_id, "name": "secret-task"}]
    assert len(created["secrets"]) == 1
    assert "secret_hash" not in created
    assert created["secrets"][0]["revoked_at"] is None

    listed = client.get("/service-accounts")
    assert listed.status_code == 200, listed.text
    row = next(item for item in listed.json() if item["id"] == created["id"])
    assert "client_secret" not in row
    assert secret not in listed.text
    detail = client.get(f"/service-accounts/{created['id']}")
    assert detail.status_code == 200, detail.text
    assert "client_secret" not in detail.json()
    assert secret not in detail.text

    minted = client.post(f"/service-accounts/{created['id']}/secrets")
    assert minted.status_code == 201, minted.text
    other = minted.json()["client_secret"]
    assert other != secret
    assert len(minted.json()["secrets"]) == 2
    again = client.get(f"/service-accounts/{created['id']}")
    assert other not in again.text
    assert secret not in again.text

    first = _exchange(client, created["client_id"], secret)
    second = _exchange(client, created["client_id"], other)
    assert first.status_code == 200, first.text
    assert second.status_code == 200, second.text

    revoked = client.post(
        f"/service-accounts/{created['id']}/secrets/{created['secrets'][0]['id']}/revoke"
    )
    assert revoked.status_code == 200, revoked.text
    assert revoked.json()["revoked_at"] is not None
    twice = client.post(
        f"/service-accounts/{created['id']}/secrets/{created['secrets'][0]['id']}/revoke"
    )
    assert twice.status_code == 409, twice.text
    missing = client.post(f"/service-accounts/{created['id']}/secrets/999999/revoke")
    assert missing.status_code == 404, missing.text

    blocked = _exchange(client, created["client_id"], secret)
    assert blocked.status_code == 401
    assert blocked.json()["detail"] == "invalid client"
    still = _exchange(client, created["client_id"], other)
    assert still.status_code == 200, still.text
    assert still.json()["access_token"] != first.json()["access_token"]
    conflict = client.post("/service-accounts", json={"name": "billing", "dag_ids": [dag_id]})
    assert conflict.status_code == 409
    assert client.get("/service-accounts/999999").status_code == 404


def test_token_exchange_is_not_a_user_login(client):
    dag_id = _dag(client, "token-task")
    _publish(client, dag_id)
    created = _create_account(client, "token-bot", [dag_id])
    exchanged = _exchange(client, created["client_id"], created["client_secret"])
    assert exchanged.status_code == 200, exchanged.text
    body = exchanged.json()
    assert body["expires_in"] == 3600
    assert body["token_type"] == "bearer"
    assert body["access_token"]
    assert "token" not in body

    login = client.post(
        "/auth/login",
        json={"username": "local-admin", "password": "test-password"},
    )
    assert login.status_code == 200, login.text
    assert "access_token" not in login.json()
    assert login.json()["token"] != body["access_token"]
    posed = client.post(
        "/auth/login",
        json={"username": created["client_id"], "password": created["client_secret"]},
    )
    assert posed.status_code == 401

    human = client.get("/auth/permissions")
    assert human.status_code == 403
    assert human.json()["detail"] == "forbidden"
    machine = client.get("/auth/permissions", headers=_bearer(body["access_token"]))
    assert machine.status_code == 200, machine.text
    assert machine.json()["tasks"] == [
        {"id": dag_id, "name": "token-task", "description": None}
    ]
    unknown = _exchange(client, "missing-client", "nope")
    assert unknown.status_code == 401
    assert unknown.json()["detail"] == "invalid client"


def test_service_trigger_requires_a_published_version_id(client):
    dag_id = _dag(client, "versioned")
    first = _publish(client, dag_id, _bash("echo v1"))
    second = _publish(client, dag_id, _bash("echo v2"))
    archived = client.post(f"/dags/{dag_id}/versions/{first['id']}/archive")
    assert archived.status_code == 200, archived.text
    created = _create_account(client, "runner", [dag_id])
    token = _exchange(client, created["client_id"], created["client_secret"]).json()["access_token"]
    headers = _bearer(token)

    missing_trigger = client.post(f"/dags/{dag_id}/trigger", headers=headers, json={})
    assert missing_trigger.status_code == 400
    assert missing_trigger.json()["detail"] == "dag_version_id is required"
    missing_schema = client.get(f"/dags/{dag_id}/input-schema", headers=headers)
    assert missing_schema.status_code == 400
    assert missing_schema.json()["detail"] == "dag_version_id is required"

    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": second["id"], "triggered_by": "local-admin"},
    )
    assert triggered.status_code == 201, triggered.text
    assert triggered.json()["dag_version_id"] == second["id"]
    assert triggered.json()["triggered_by"] == f"service:{created['client_id']}"
    schema = client.get(
        f"/dags/{dag_id}/input-schema",
        headers=headers,
        params={"dag_version_id": second["id"]},
    )
    assert schema.status_code == 200, schema.text
    assert schema.json()["dag_version_id"] == second["id"]

    debugged = client.post(f"/dags/{dag_id}/debug", json={"definition": _bash("echo draft")})
    assert debugged.status_code == 201, debugged.text
    snapshot_id = debugged.json()["dag_version_id"]
    assert snapshot_id not in {first["id"], second["id"]}
    draft_schema = client.get(
        f"/dags/{dag_id}/input-schema",
        headers=headers,
        params={"dag_version_id": snapshot_id},
    )
    assert draft_schema.status_code == 400
    draft_trigger = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": snapshot_id},
    )
    assert draft_trigger.status_code == 400
    human_draft = client.get(
        f"/dags/{dag_id}/input-schema",
        params={"dag_version_id": snapshot_id},
    )
    assert human_draft.status_code == 200, human_draft.text

    listed = client.get(f"/dags/{dag_id}/versions", headers=headers)
    assert listed.status_code == 200, listed.text
    rows = listed.json()
    assert [row["version"] for row in rows] == [2, 1]
    assert rows[0]["archived"] is False
    assert rows[1]["archived"] is True
    assert all("definition" not in row for row in rows)
    human = client.get(f"/dags/{dag_id}/versions")
    assert "definition" in human.json()[0]

    publish = client.post(
        f"/dags/{dag_id}/versions",
        headers=headers,
        json={"definition": _bash("echo no")},
    )
    assert publish.status_code == 403
    archive = client.post(f"/dags/{dag_id}/versions/{first['id']}/archive", headers=headers)
    assert archive.status_code == 403


def test_grants_follow_the_published_task_list(client):
    granted = _dag(client, "granted")
    other = _dag(client, "other")
    unpublished = _dag(client, "draft-only")
    _publish(client, granted)
    _publish(client, other)
    refused = client.post("/service-accounts", json={"name": "draft-bot", "dag_ids": [unpublished]})
    assert refused.status_code == 400
    assert refused.json()["detail"] == "task is not a published task"

    empty = _create_account(client, "empty-bot", [])
    empty_token = _exchange(client, empty["client_id"], empty["client_secret"]).json()["access_token"]
    empty_headers = _bearer(empty_token)
    empty_tasks = client.get("/auth/permissions", headers=empty_headers)
    assert empty_tasks.status_code == 200, empty_tasks.text
    assert empty_tasks.json() == {"tasks": []}
    version = _publish(client, _dag(client, "unused"))
    blocked = client.post(
        f"/dags/{granted}/trigger",
        headers=empty_headers,
        json={"dag_version_id": client.get(f"/dags/{granted}/versions").json()[0]["id"]},
    )
    assert blocked.status_code == 403
    assert blocked.json()["detail"] == "forbidden"

    account = _create_account(client, "scoped-bot", [granted])
    token = _exchange(client, account["client_id"], account["client_secret"]).json()["access_token"]
    headers = _bearer(token)
    other_version = client.get(f"/dags/{other}/versions").json()[0]["id"]
    off_list = client.post(
        f"/dags/{other}/trigger",
        headers=headers,
        json={"dag_version_id": other_version},
    )
    assert off_list.status_code == 403
    never = client.post(
        f"/dags/{unpublished}/trigger",
        headers=headers,
        json={"dag_version_id": version["id"]},
    )
    assert never.status_code == 403

    older = _publish(client, granted, _bash("echo old"))
    newer = _publish(client, granted, _bash("echo new"))
    archived = client.post(f"/dags/{granted}/versions/{older['id']}/archive")
    assert archived.status_code == 200, archived.text
    stale = client.post(
        f"/dags/{granted}/trigger",
        headers=headers,
        json={"dag_version_id": older["id"]},
    )
    assert stale.status_code == 400
    assert stale.json()["detail"] == "version is archived"
    fresh = client.post(
        f"/dags/{granted}/trigger",
        headers=headers,
        json={"dag_version_id": newer["id"]},
    )
    assert fresh.status_code == 201, fresh.text

    sole = _dag(client, "sole")
    only = _publish(client, sole)
    sole_account = _create_account(client, "sole-bot", [sole])
    sole_token = _exchange(client, sole_account["client_id"], sole_account["client_secret"]).json()[
        "access_token"
    ]
    sole_headers = _bearer(sole_token)
    _archive_row(only["id"])
    hidden_trigger = client.post(
        f"/dags/{sole}/trigger",
        headers=sole_headers,
        json={"dag_version_id": only["id"]},
    )
    assert hidden_trigger.status_code == 403
    hidden_schema = client.get(
        f"/dags/{sole}/input-schema",
        headers=sole_headers,
        params={"dag_version_id": only["id"]},
    )
    assert hidden_schema.status_code == 403

    node = client.get(
        f"/dags/{granted}/input-schema",
        headers=headers,
        params={"dag_version_id": newer["id"], "node_id": "write"},
    )
    assert node.status_code == 403
    patched = client.patch(f"/dags/{granted}", headers=headers, json={"concurrency": 2})
    assert patched.status_code == 403
    connection = client.post(
        "/data-sources",
        headers=headers,
        json={
            "name": "service-db",
            "jdbc_url": "jdbc:postgresql://db.example/warehouse",
            "driver": "postgresql",
        },
    )
    assert connection.status_code == 403
    assert client.post(
        f"/dags/{granted}/debug",
        headers=headers,
        json={"dag_version_id": newer["id"]},
    ).status_code == 403
    assert client.get("/runs", headers=headers).status_code == 403
    assert client.get("/dags", headers=headers).status_code == 403


def test_disable_blocks_exchange_and_live_tokens_until_enabled(client):
    dag_id = _dag(client, "switch-task")
    version = _publish(client, dag_id)
    created = _create_account(client, "switch-bot", [dag_id])
    issued = _exchange(client, created["client_id"], created["client_secret"])
    assert issued.status_code == 200, issued.text
    token = issued.json()["access_token"]
    headers = _bearer(token)
    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": version["id"]},
    )
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]

    disabled = client.patch(f"/service-accounts/{created['id']}", json={"enabled": False})
    assert disabled.status_code == 200, disabled.text
    assert disabled.json()["enabled"] is False
    assert disabled.json()["tasks"] == [{"id": dag_id, "name": "switch-task"}]
    assert len(disabled.json()["secrets"]) == 1
    assert "client_secret" not in disabled.json()

    refused = _exchange(client, created["client_id"], created["client_secret"])
    assert refused.status_code == 403
    assert refused.json()["detail"] == "service account is disabled"
    live = client.get("/auth/permissions", headers=headers)
    assert live.status_code == 401
    kept = client.get(f"/runs/{run_id}")
    assert kept.status_code == 200, kept.text
    assert kept.json()["id"] == run_id

    enabled = client.patch(f"/service-accounts/{created['id']}", json={"enabled": True})
    assert enabled.status_code == 200, enabled.text
    assert enabled.json()["enabled"] is True
    again = _exchange(client, created["client_id"], created["client_secret"])
    assert again.status_code == 200, again.text
    assert again.json()["expires_in"] == 3600
    assert again.json()["access_token"] != token
    restored = client.get("/auth/permissions", headers=headers)
    assert restored.status_code == 200, restored.text
    fresh = client.get("/auth/permissions", headers=_bearer(again.json()["access_token"]))
    assert fresh.status_code == 200, fresh.text


def test_revoking_a_secret_revokes_its_issued_tokens(client):
    dag_id = _dag(client, "revoke-token-task")
    _publish(client, dag_id)
    created = _create_account(client, "revoke-token-bot", [dag_id])
    first = _exchange(client, created["client_id"], created["client_secret"])
    assert first.status_code == 200, first.text
    first_token = first.json()["access_token"]
    minted = client.post(f"/service-accounts/{created['id']}/secrets")
    assert minted.status_code == 201, minted.text
    second_secret = minted.json()["client_secret"]
    second = _exchange(client, created["client_id"], second_secret)
    assert second.status_code == 200, second.text
    second_token = second.json()["access_token"]

    assert client.get("/auth/permissions", headers=_bearer(first_token)).status_code == 200
    assert client.get("/auth/permissions", headers=_bearer(second_token)).status_code == 200

    revoked = client.post(
        f"/service-accounts/{created['id']}/secrets/{created['secrets'][0]['id']}/revoke"
    )
    assert revoked.status_code == 200, revoked.text

    assert client.get("/auth/permissions", headers=_bearer(first_token)).status_code == 401
    assert client.get("/auth/permissions", headers=_bearer(second_token)).status_code == 200
    assert _exchange(client, created["client_id"], created["client_secret"]).status_code == 401
    still = _exchange(client, created["client_id"], second_secret)
    assert still.status_code == 200, still.text


def test_revoked_secret_rejects_token_even_if_row_remains(client):
    dag_id = _dag(client, "revoke-race-task")
    _publish(client, dag_id)
    created = _create_account(client, "revoke-race-bot", [dag_id])
    token = _exchange(client, created["client_id"], created["client_secret"]).json()[
        "access_token"
    ]
    assert client.get("/auth/permissions", headers=_bearer(token)).status_code == 200

    # Simulate a token exchange that won the race and inserted its row after
    # the revoke transaction deleted the known rows. Authentication must still
    # reject it because the issuing secret is revoked.
    with get_session_factory()() as session:
        secret = session.get(ServiceAccountSecret, created["secrets"][0]["id"])
        assert secret is not None
        secret.revoked_at = utcnow()
        session.commit()

    assert client.get("/auth/permissions", headers=_bearer(token)).status_code == 401


def test_delete_removes_the_identity_and_leaves_the_run(client):
    dag_id = _dag(client, "delete-task")
    version = _publish(client, dag_id)
    created = _create_account(client, "delete-bot", [dag_id])
    token = _exchange(client, created["client_id"], created["client_secret"]).json()["access_token"]
    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        headers=_bearer(token),
        json={"dag_version_id": version["id"]},
    )
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]

    removed = client.delete(f"/service-accounts/{created['id']}")
    assert removed.status_code == 204, removed.text
    missing = client.delete(f"/service-accounts/{created['id']}")
    assert missing.status_code == 404
    listed = client.get("/service-accounts")
    assert all(item["id"] != created["id"] for item in listed.json())
    assert all(item["name"] != "delete-bot" for item in listed.json())
    exchanged = _exchange(client, created["client_id"], created["client_secret"])
    assert exchanged.status_code == 401
    assert client.get("/auth/permissions", headers=_bearer(token)).status_code == 401
    kept = client.get(f"/runs/{run_id}")
    assert kept.status_code == 200, kept.text
    assert kept.json()["triggered_by"] == f"service:{created['client_id']}"


def test_each_version_keeps_its_own_input_schema(client):
    dag_id = _dag(client, "inputs-task")
    first = _publish(client, dag_id, _bash("echo plain"))
    second = _publish(client, dag_id, _with_region("echo region"))
    created = _create_account(client, "inputs-bot", [dag_id])
    headers = _bearer(
        _exchange(client, created["client_id"], created["client_secret"]).json()["access_token"]
    )
    old_schema = client.get(
        f"/dags/{dag_id}/input-schema",
        headers=headers,
        params={"dag_version_id": first["id"]},
    )
    new_schema = client.get(
        f"/dags/{dag_id}/input-schema",
        headers=headers,
        params={"dag_version_id": second["id"]},
    )
    assert old_schema.status_code == 200, old_schema.text
    assert new_schema.status_code == 200, new_schema.text
    assert old_schema.json() != new_schema.json()
    assert old_schema.json()["fields"] == []
    assert new_schema.json()["fields"][0]["name"] == "region"
    assert new_schema.json()["fields"][0]["required"] is True

    # A service account is locked to the active version (second).
    old_run = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": first["id"]},
    )
    assert old_run.status_code == 403, old_run.text
    assert old_run.json()["detail"] == (
        "Only admins and editors can run a non-active version."
    )

    activated = client.post(f"/dags/{dag_id}/versions/{first['id']}/activate")
    assert activated.status_code == 200, activated.text
    old_run = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": first["id"]},
    )
    assert old_run.status_code == 201, old_run.text
    assert old_run.json()["dag_version_id"] == first["id"]
    not_active = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": second["id"]},
    )
    assert not_active.status_code == 403, not_active.text
    activated = client.post(f"/dags/{dag_id}/versions/{second['id']}/activate")
    assert activated.status_code == 200, activated.text
    new_run = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": second["id"]},
    )
    assert new_run.status_code == 422, new_run.text
    human = client.post(f"/dags/{dag_id}/trigger", json={"inputs": {"region": "eu"}})
    assert human.status_code == 201, human.text
    assert human.json()["dag_version_id"] == second["id"]
    assert human.json()["triggered_by"] == "local-admin"


def test_service_can_read_cancel_and_download_only_its_own_run(client):
    dag_id = _dag(client, "owned-task")
    version = _publish(client, dag_id)
    created = _create_account(client, "owned-bot", [dag_id])
    headers = _bearer(
        _exchange(client, created["client_id"], created["client_secret"]).json()["access_token"]
    )
    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": version["id"]},
    )
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    attempt_id = triggered.json()["attempts"][0]["id"]

    detail = client.get(f"/runs/{run_id}", headers=headers)
    assert detail.status_code == 200, detail.text
    assert detail.json()["triggered_by"] == f"service:{created['client_id']}"
    assert "dag_version_id" not in str(detail.request.url)

    log = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log", headers=headers)
    assert log.status_code == 200, log.text
    downloaded = client.get(
        f"/runs/{run_id}/attempts/{attempt_id}/log",
        headers=headers,
        params={"download": "true"},
    )
    assert downloaded.status_code == 200, downloaded.text
    assert "dag_version_id" not in str(downloaded.request.url)

    foreign = client.post(f"/dags/{dag_id}/trigger", json={"dag_version_id": version["id"]})
    assert foreign.status_code == 201, foreign.text
    foreign_id = foreign.json()["id"]
    foreign_attempt = foreign.json()["attempts"][0]["id"]
    assert client.get(f"/runs/{foreign_id}", headers=headers).status_code == 403
    assert client.post(f"/runs/{foreign_id}/cancel", headers=headers).status_code == 403
    assert (
        client.get(
            f"/runs/{foreign_id}/attempts/{foreign_attempt}/log",
            headers=headers,
            params={"download": "true"},
        ).status_code
        == 403
    )

    cancelled = client.post(f"/runs/{run_id}/cancel", headers=headers)
    assert cancelled.status_code == 200, cancelled.text
    assert cancelled.json()["status"] == "cancelled"
    cleared = client.post(
        f"/runs/{run_id}/clear",
        headers=headers,
        json={"confirm_text": CLEAR_CONFIRM_TEXT},
    )
    assert cleared.status_code == 403
    assert client.get(f"/runs/{run_id}").json()["status"] == "cancelled"


def test_integration_openapi_is_public_and_omits_admin_routes(client):
    dag_id = _dag(client, "docs-task")
    _publish(client, dag_id)
    created = _create_account(client, "docs-bot", [dag_id])
    opened = client.get("/openapi.json", headers={"Authorization": "Bearer not-a-session"})
    assert opened.status_code == 200, opened.text
    schema = opened.json()
    assert schema["info"]["title"] == "TaskOps Integration API"
    listed = {
        (method, path)
        for path, item in schema["paths"].items()
        for method in item
    }
    assert listed == _OPERATIONS
    text = opened.text
    assert "/service-accounts" not in text
    assert "DagVersionCreate" not in text
    assert created["client_secret"] not in text
    example = schema["paths"]["/auth/token"]["post"]["requestBody"]["content"]["application/json"][
        "example"
    ]
    assert example == {"client_id": "your-client-id", "client_secret": "your-client-secret"}
    trigger = _body_schema(schema, "/dags/{dag_id}/trigger", "post")
    assert "dag_version_id" in trigger["required"]
    query = next(
        item
        for item in schema["paths"]["/dags/{dag_id}/input-schema"]["get"]["parameters"]
        if item["name"] == "dag_version_id"
    )
    assert query["required"] is True
    assert all(item["name"] != "node_id" for item in schema["paths"]["/dags/{dag_id}/input-schema"]["get"]["parameters"])
    version_props = schema["paths"]["/dags/{dag_id}/versions"]["get"]["responses"]["200"]["content"][
        "application/json"
    ]["schema"]["items"]["properties"]
    assert "definition" not in version_props
    assert schema["components"]["securitySchemes"]["bearerAuth"]["scheme"] == "bearer"
    assert schema["paths"]["/auth/token"]["post"]["security"] == []
    assert schema["paths"]["/dags/{dag_id}/trigger"]["post"]["security"] == [{"bearerAuth": []}]

    docs = client.get("/docs", headers={"Authorization": "Bearer not-a-session"})
    assert docs.status_code == 200, docs.text
    assert "TaskOps Integration API" in docs.text
    assert "/openapi.json" in docs.text
    assert "/service-accounts" not in docs.text
    assert created["client_secret"] not in docs.text


def _body_schema(schema: dict, path: str, method: str) -> dict:
    body = schema["paths"][path][method]["requestBody"]["content"]["application/json"]["schema"]
    if "$ref" in body:
        name = body["$ref"].rsplit("/", 1)[-1]
        return schema["components"]["schemas"][name]
    return body


def test_service_account_run_payload_has_no_graph_definition(client):
    """A service account gets run state, never the complete nodes/edges snapshot."""
    dag_id = _dag(client, "strip-graph")
    version = _publish(client, dag_id, _bash())
    created = _create_account(client, "stripper", [dag_id])
    headers = _bearer(_exchange(client, created["client_id"], created["client_secret"]).json()["access_token"])

    triggered = client.post(
        f"/dags/{dag_id}/trigger",
        headers=headers,
        json={"dag_version_id": version["id"]},
    )
    assert triggered.status_code == 201, triggered.text
    assert "definition" not in triggered.json()
    run_id = triggered.json()["id"]

    detail = client.get(f"/runs/{run_id}", headers=headers)
    assert detail.status_code == 200, detail.text
    assert "definition" not in detail.json()
    assert '"edges"' not in detail.text

    cancelled = client.post(f"/runs/{run_id}/cancel", headers=headers)
    assert cancelled.status_code == 200, cancelled.text
    assert "definition" not in cancelled.json()

    # A human caller still receives the immutable snapshot.
    human = client.get(f"/runs/{run_id}")
    assert human.status_code == 200, human.text
    assert isinstance(human.json()["definition"], dict)
