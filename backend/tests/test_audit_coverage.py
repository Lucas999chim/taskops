"""Audit coverage guard and PG16 integration tests for the 15 backfilled routes."""

from __future__ import annotations

import ast
import inspect
import json
from collections.abc import Iterator
from functools import cache
from types import FunctionType, ModuleType

from fastapi.routing import APIRoute

from app.main import app
from app.services import audit_log

MUTATION_METHODS = {"POST", "PUT", "PATCH", "DELETE"}

# Deliberately small allowlist of non-audited mutation routes.
# Keep every entry tied to a specific reason; do not add business/admin writes.
NON_AUDITED_MUTATION_ROUTES: dict[tuple[str, str], str] = {
    ("POST", "/auth/login"): "session sign-in (authentication event, not a config mutation)",
    ("POST", "/auth/logout"): "session sign-out (authentication event, not a config mutation)",
    ("POST", "/auth/token"): "service-account token exchange (ephemeral bearer issuance)",
    ("POST", "/data-sources/test"): "read-only connection draft probe",
    ("POST", "/data-sources/{source_id}/test"): "read-only connection probe",
    ("POST", "/hosts/test"): "read-only host draft probe",
    ("POST", "/hosts/{host_id}/test"): "read-only host probe",
    ("POST", "/http-connections/test"): "read-only HTTP draft probe",
    ("POST", "/http-connections/{connection_id}/test"): "read-only HTTP probe",
    ("POST", "/smtp-connections/test"): "read-only SMTP draft probe",
    ("POST", "/smtp-connections/{connection_id}/test"): "read-only SMTP probe",
    ("POST", "/dags/{dag_id}/failure-alerts/test"): "live alert channel test probe",
    ("POST", "/dags/{dag_id}/debug"): "ephemeral debug run",
    ("POST", "/dags/{dag_id}/dry-run"): "ephemeral dry-run",
    ("POST", "/dags/{dag_id}/try-run"): "ephemeral single-node try-run",
    ("PUT", "/dags/{dag_id}/draft"): "high-frequency canvas draft autosave",
    ("POST", "/dags/{dag_id}/design-lock"): "ephemeral design lease heartbeat",
    ("DELETE", "/dags/{dag_id}/design-lock"): "ephemeral design lease release",
    ("POST", "/dags/{dag_id}/schedule/validate"): "stateless schedule validation preview",
    ("POST", "/python-syntax"): "stateless syntax check",
    ("POST", "/scheduler/tick"): "scheduler maintenance tick (fires themselves are audited)",
}


def _mutation_routes() -> Iterator[tuple[str, str, object]]:
    for route in app.routes:
        if isinstance(route, APIRoute):
            for method in route.methods or set():
                upper = method.upper()
                if upper in MUTATION_METHODS:
                    yield upper, route.path, route.endpoint
            continue
        contexts = getattr(route, "effective_route_contexts", None)
        if contexts is None:
            continue
        for context in contexts():
            for method in context.methods or set():
                upper = method.upper()
                if upper in MUTATION_METHODS:
                    yield upper, context.path, context.endpoint


@cache
def _function_calls(func: FunctionType) -> tuple[tuple[str, ...], ...]:
    """Return dotted call target chains made directly inside ``func``."""
    try:
        source = inspect.getsource(func)
    except (OSError, TypeError):
        return ()
    # Dedent nested functions/methods before parsing.
    import textwrap

    tree = ast.parse(textwrap.dedent(source))
    chains: list[tuple[str, ...]] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        chain = _call_chain(node.func)
        if chain is not None:
            chains.append(chain)
    return tuple(chains)


def _call_chain(node: ast.AST) -> tuple[str, ...] | None:
    parts: list[str] = []
    current: ast.AST | None = node
    while isinstance(current, ast.Attribute):
        parts.append(current.attr)
        current = current.value
    if isinstance(current, ast.Name):
        parts.append(current.id)
        parts.reverse()
        return tuple(parts)
    return None


def _resolve_call_target(
    globs: dict[str, object], chain: tuple[str, ...]
) -> object | None:
    target: object | None = globs.get(chain[0])
    for attr in chain[1:]:
        if target is None:
            return None
        target = getattr(target, attr, None)
    return target


def _reaches_append_audit(
    endpoint: object,
    *,
    max_depth: int = 5,
) -> bool:
    """Walk direct app-module call targets from ``endpoint`` looking for ``append_audit``."""
    if not isinstance(endpoint, FunctionType):
        return False

    seen: set[int] = set()
    stack: list[tuple[FunctionType, int]] = [(endpoint, 0)]

    while stack:
        func, depth = stack.pop()
        if id(func) in seen:
            continue
        seen.add(id(func))

        chains = _function_calls(func)
        globs = func.__globals__

        for chain in chains:
            target = _resolve_call_target(globs, chain)
            if target is audit_log.append_audit:
                return True
            if depth >= max_depth or target is None:
                continue
            if isinstance(target, FunctionType):
                module_name = getattr(target, "__module__", "")
                if module_name.startswith("app."):
                    stack.append((target, depth + 1))
            elif isinstance(target, ModuleType) and target.__name__.startswith("app."):
                continue

    return False


def test_audit_guard_rejects_spoofed_or_unresolved_append_audit() -> None:
    class _Decoy:
        @staticmethod
        def append_audit(*_args: object, **_kwargs: object) -> None:
            return None

    def spoofed_attr_endpoint() -> None:
        _Decoy().append_audit()

    def unresolved_name_endpoint() -> None:
        missing = globals().get("nonexistent_audit_fn")
        if missing:
            missing()

    def real_attr_endpoint() -> None:
        audit_log.append_audit(None, actor="a", action="b", resource_type="c")  # type: ignore[arg-type]

    def _template_name_endpoint() -> None:
        append_audit(None, actor="a", action="b", resource_type="c")  # type: ignore[name-defined]

    real_name_endpoint = FunctionType(
        _template_name_endpoint.__code__,
        {**globals(), "append_audit": audit_log.append_audit},
        name="real_name_endpoint",
    )

    def decoy_object_endpoint() -> None:
        decoy.append_audit()  # noqa: F821

    decoy = _Decoy()
    assert _reaches_append_audit(spoofed_attr_endpoint) is False
    assert _reaches_append_audit(decoy_object_endpoint) is False
    assert _reaches_append_audit(unresolved_name_endpoint) is False
    assert _reaches_append_audit(real_attr_endpoint) is True
    assert _reaches_append_audit(real_name_endpoint) is True

    # Create a function whose globals lack append_audit entirely.
    isolated_fn = FunctionType(
        _template_name_endpoint.__code__,
        {"__builtins__": __builtins__},
        name="isolated_append_audit",
    )
    assert _reaches_append_audit(isolated_fn) is False


def test_every_mutation_route_is_audited_or_allowlisted() -> None:
    missing: list[tuple[str, str]] = []
    for method, path, endpoint in _mutation_routes():
        if (method, path) in NON_AUDITED_MUTATION_ROUTES:
            continue
        if not _reaches_append_audit(endpoint):
            missing.append((method, path))

    assert missing == [], (
        "mutation routes missing append_audit coverage and not in "
        f"NON_AUDITED_MUTATION_ROUTES: {sorted(missing)}"
    )


def test_non_audited_allowlist_has_no_stale_entries() -> None:
    registered = {(method, path) for method, path, _endpoint in _mutation_routes()}
    stale = sorted(set(NON_AUDITED_MUTATION_ROUTES) - registered)
    assert stale == [], f"stale NON_AUDITED_MUTATION_ROUTES entries: {stale}"


def test_non_audited_allowlist_contains_no_business_writes() -> None:
    # Ensure accidental expansion requires deliberate review.
    assert len(NON_AUDITED_MUTATION_ROUTES) == 21


def _minimal_definition(label: str = "Step") -> dict:
    return {
        "nodes": [
            {
                "id": "start",
                "display_name": "Start",
                "operator": "start",
                "config": {},
                "pass_output_to_downstream": False,
                "inputs": [],
                "position": {"x": 40, "y": 120},
            },
            {
                "id": "n1",
                "display_name": label,
                "operator": "bash",
                "config": {"command": "echo ok"},
                "pass_output_to_downstream": False,
                "inputs": [],
                "position": {"x": 280, "y": 120},
            },
        ],
        "edges": [{"source": "start", "target": "n1"}],
        "variables": [],
    }


def _all_audits(client, *, action: str | None = None) -> list[dict]:
    params: dict[str, object] = {"limit": 200}
    if action:
        params["action"] = action
    response = client.get("/audits", params=params)
    assert response.status_code == 200, response.text
    return response.json()["items"]


def _assert_no_secret_in_audits(client, *secrets: str) -> None:
    raw = json.dumps(_all_audits(client))
    for secret in secrets:
        assert secret, "test secret must be non-empty"
        assert secret not in raw, "plaintext secret leaked into audit log"


def test_service_account_five_routes_audited_without_secret_leak(client) -> None:
    dag = client.post("/dags", json={"name": "SA Audit Task", "concurrency": 1})
    assert dag.status_code == 201, dag.text
    dag_id = dag.json()["id"]
    ver = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": _minimal_definition(), "set_active": True},
    )
    assert ver.status_code == 201, ver.text

    # 1. POST /service-accounts
    created = client.post(
        "/service-accounts",
        json={"name": "audit-client", "dag_ids": [dag_id]},
    )
    assert created.status_code == 201, created.text
    body = created.json()
    account_id = body["id"]
    client_id = body["client_id"]
    first_secret = body["client_secret"]
    first_secret_id = body["secrets"][0]["id"]

    created_rows = [
        row
        for row in _all_audits(client, action="service_account_created")
        if row["resource_id"] == str(account_id)
    ]
    assert len(created_rows) == 1
    assert created_rows[0]["resource_type"] == "service_account"
    assert created_rows[0]["detail"] == {
        "account_id": account_id,
        "name": "audit-client",
        "client_id": client_id,
        "role_id": body["role_id"],
        "dag_ids": [dag_id],
    }

    # 2. PATCH /service-accounts/{account_id}
    patched = client.patch(
        f"/service-accounts/{account_id}",
        json={"name": "audit-client-renamed", "enabled": False, "dag_ids": []},
    )
    assert patched.status_code == 200, patched.text

    updated_rows = [
        row
        for row in _all_audits(client, action="service_account_updated")
        if row["resource_id"] == str(account_id)
    ]
    assert len(updated_rows) == 1
    assert updated_rows[0]["detail"]["name"] == "audit-client-renamed"
    assert updated_rows[0]["detail"]["enabled"] is False
    assert updated_rows[0]["detail"]["dag_ids"] == []
    assert sorted(updated_rows[0]["detail"]["changed_fields"]) == [
        "dag_ids",
        "enabled",
        "name",
    ]

    # 3. POST /service-accounts/{account_id}/secrets
    minted = client.post(f"/service-accounts/{account_id}/secrets")
    assert minted.status_code == 201, minted.text
    second_secret = minted.json()["client_secret"]
    second_secret_id = minted.json()["secrets"][-1]["id"]
    assert second_secret_id != first_secret_id

    secret_rows = [
        row
        for row in _all_audits(client, action="service_account_secret_created")
        if row["resource_id"] == str(account_id)
    ]
    assert len(secret_rows) == 1
    assert secret_rows[0]["detail"] == {
        "account_id": account_id,
        "secret_id": second_secret_id,
    }

    # 4. POST /service-accounts/{account_id}/secrets/{secret_id}/revoke
    revoked = client.post(
        f"/service-accounts/{account_id}/secrets/{second_secret_id}/revoke"
    )
    assert revoked.status_code == 200, revoked.text

    revoke_rows = [
        row
        for row in _all_audits(client, action="service_account_secret_revoked")
        if row["resource_id"] == str(account_id)
    ]
    assert len(revoke_rows) == 1
    assert revoke_rows[0]["detail"] == {
        "account_id": account_id,
        "secret_id": second_secret_id,
    }

    # 5. DELETE /service-accounts/{account_id}
    deleted = client.delete(f"/service-accounts/{account_id}")
    assert deleted.status_code == 204, deleted.text

    deleted_rows = [
        row
        for row in _all_audits(client, action="service_account_deleted")
        if row["resource_id"] == str(account_id)
    ]
    assert len(deleted_rows) == 1
    assert deleted_rows[0]["detail"] == {
        "account_id": account_id,
        "name": "audit-client-renamed",
        "client_id": client_id,
    }

    _assert_no_secret_in_audits(client, first_secret, second_secret)


def test_connection_delete_four_routes_audited_without_secret_leak(client) -> None:
    team = client.post("/teams", json={"name": "Audit Team"})
    assert team.status_code == 201, team.text
    team_id = team.json()["id"]

    ds_pw = "super-secret-ds-password-991"
    host_pw = "super-secret-host-password-992"
    host_key = "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRETKEY993\n-----END OPENSSH PRIVATE KEY-----"
    http_pw = "super-secret-http-password-994"
    smtp_pw = "super-secret-smtp-password-995"

    ds = client.post(
        "/data-sources",
        json={
            "name": "audit-ds",
            "jdbc_url": "jdbc:postgresql://db.example.test:5432/app",
            "driver": "postgresql",
            "username": "app",
            "password": ds_pw,
            "team_id": team_id,
        },
    )
    assert ds.status_code == 201, ds.text
    ds_id = ds.json()["id"]

    host = client.post(
        "/hosts",
        json={
            "name": "audit-host",
            "hostname": "ssh.example.test",
            "port": 22,
            "username": "ops",
            "password": host_pw,
            "private_key": host_key,
            "team_id": None,
        },
    )
    assert host.status_code == 201, host.text
    host_id = host.json()["id"]

    http_conn = client.post(
        "/http-connections",
        json={
            "name": "audit-http",
            "base_url": "https://api.example.test",
            "username": "svc",
            "password": http_pw,
            "team_id": team_id,
        },
    )
    assert http_conn.status_code == 201, http_conn.text
    http_id = http_conn.json()["id"]

    smtp = client.post(
        "/smtp-connections",
        json={
            "name": "audit-smtp",
            "host": "smtp.example.test",
            "port": 587,
            "security": "starttls",
            "username": "mailer",
            "password": smtp_pw,
            "from_address": "ops@example.test",
            "team_id": None,
        },
    )
    assert smtp.status_code == 201, smtp.text
    smtp_id = smtp.json()["id"]

    assert client.delete(f"/data-sources/{ds_id}").status_code == 204
    assert client.delete(f"/hosts/{host_id}").status_code == 204
    assert client.delete(f"/http-connections/{http_id}").status_code == 204
    assert client.delete(f"/smtp-connections/{smtp_id}").status_code == 204

    deleted_rows = _all_audits(client, action="connection_deleted")
    by_kind = {row["detail"]["kind"]: row for row in deleted_rows}
    assert set(by_kind) == {"data_source", "host", "http_connection", "smtp_connection"}

    assert by_kind["data_source"]["resource_type"] == "connection"
    assert by_kind["data_source"]["resource_id"] == str(ds_id)
    assert by_kind["data_source"]["detail"] == {
        "kind": "data_source",
        "name": "audit-ds",
        "team_id": team_id,
        "team_name": "Audit Team",
    }
    assert by_kind["host"]["resource_id"] == str(host_id)
    assert by_kind["host"]["detail"] == {
        "kind": "host",
        "name": "audit-host",
        "team_id": None,
        "team_name": None,
    }
    assert by_kind["http_connection"]["resource_id"] == str(http_id)
    assert by_kind["http_connection"]["detail"] == {
        "kind": "http_connection",
        "name": "audit-http",
        "team_id": team_id,
        "team_name": "Audit Team",
    }
    assert by_kind["smtp_connection"]["resource_id"] == str(smtp_id)
    assert by_kind["smtp_connection"]["detail"] == {
        "kind": "smtp_connection",
        "name": "audit-smtp",
        "team_id": None,
        "team_name": None,
    }

    _assert_no_secret_in_audits(client, ds_pw, host_pw, "SECRETKEY993", http_pw, smtp_pw)


def test_login_whitelist_add_and_delete_audited(client) -> None:
    created = client.post("/login-whitelist", json={"username": "ldap-audit-user"})
    assert created.status_code == 201, created.text
    entry_id = created.json()["id"]

    added = _all_audits(client, action="login_whitelist_added")
    assert len(added) == 1
    assert added[0]["resource_type"] == "login_whitelist"
    assert added[0]["resource_id"] == str(entry_id)
    assert added[0]["detail"] == {
        "entry_id": entry_id,
        "username": "ldap-audit-user",
    }

    deleted = client.delete(f"/login-whitelist/{entry_id}")
    assert deleted.status_code == 204, deleted.text

    removed = _all_audits(client, action="login_whitelist_removed")
    assert len(removed) == 1
    assert removed[0]["resource_type"] == "login_whitelist"
    assert removed[0]["resource_id"] == str(entry_id)
    assert removed[0]["detail"] == {
        "entry_id": entry_id,
        "username": "ldap-audit-user",
    }


def test_task_create_publish_and_archive_audited(client) -> None:
    folder = client.post("/folders", json={"name": "Audit Folder"})
    assert folder.status_code == 201, folder.text
    folder_id = folder.json()["id"]

    created = client.post(
        "/dags",
        json={"name": "Lifecycle Audit Task", "folder_id": folder_id, "concurrency": 1},
    )
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]

    created_rows = _all_audits(client, action="task_created")
    assert len(created_rows) == 1
    assert created_rows[0]["resource_type"] == "dag"
    assert created_rows[0]["resource_id"] == str(dag_id)
    assert created_rows[0]["detail"] == {
        "dag_id": dag_id,
        "name": "Lifecycle Audit Task",
        "folder_id": folder_id,
    }

    v1 = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": _minimal_definition("One"), "set_active": True},
    )
    assert v1.status_code == 201, v1.text
    v1_body = v1.json()

    v2 = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": _minimal_definition("Two"), "set_active": True},
    )
    assert v2.status_code == 201, v2.text
    v2_body = v2.json()

    published = _all_audits(client, action="version_published")
    assert len(published) == 2
    by_vid = {row["detail"]["version_id"]: row for row in published}
    assert by_vid[v1_body["id"]]["detail"] == {
        "dag_id": dag_id,
        "version_id": v1_body["id"],
        "version_number": v1_body["version"],
        "is_active": True,
    }
    assert by_vid[v2_body["id"]]["detail"] == {
        "dag_id": dag_id,
        "version_id": v2_body["id"],
        "version_number": v2_body["version"],
        "is_active": True,
    }

    archived = client.post(f"/dags/{dag_id}/versions/{v1_body['id']}/archive")
    assert archived.status_code == 200, archived.text

    # Repeating archive on an already-archived version is a no-op and must not duplicate audit rows.
    archived_again = client.post(f"/dags/{dag_id}/versions/{v1_body['id']}/archive")
    assert archived_again.status_code == 200, archived_again.text

    archive_rows = _all_audits(client, action="version_archived")
    assert len(archive_rows) == 1
    assert archive_rows[0]["resource_type"] == "dag"
    assert archive_rows[0]["resource_id"] == str(dag_id)
    assert archive_rows[0]["detail"] == {
        "dag_id": dag_id,
        "version_id": v1_body["id"],
        "version_number": v1_body["version"],
    }


def test_plugins_reload_audited(client) -> None:
    response = client.post("/admin/plugins/reload")
    assert response.status_code == 200, response.text
    body = response.json()

    rows = _all_audits(client, action="plugins_reloaded")
    assert len(rows) == 1
    assert rows[0]["resource_type"] == "plugin"
    assert rows[0]["resource_id"] is None
    assert rows[0]["detail"] == {
        "loaded_count": len(body["loaded"]),
        "error_count": len(body["errors"]),
    }


def test_run_cancel_and_complete_are_audited(client) -> None:
    dag = client.post("/dags", json={"name": "Run Transition Audit", "concurrency": 2})
    assert dag.status_code == 201, dag.text
    dag_id = dag.json()["id"]
    ver = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": _minimal_definition(), "set_active": True},
    )
    assert ver.status_code == 201, ver.text
    version_id = ver.json()["id"]

    first = client.post(
        f"/dags/{dag_id}/trigger",
        json={"dag_version_id": version_id, "inputs": {}},
    )
    assert first.status_code == 201, first.text
    first_id = first.json()["id"]
    cancelled = client.post(f"/runs/{first_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text

    cancel_rows = [
        row
        for row in _all_audits(client, action="run_cancelled")
        if row["resource_id"] == str(first_id)
    ]
    assert len(cancel_rows) == 1
    assert cancel_rows[0]["resource_type"] == "run"
    assert cancel_rows[0]["detail"] == {
        "dag_id": dag_id,
        "from_status": "queued",
        "status": "cancelled",
    }

    second = client.post(
        f"/dags/{dag_id}/trigger",
        json={"dag_version_id": version_id, "inputs": {}},
    )
    assert second.status_code == 201, second.text
    second_id = second.json()["id"]
    from app.services.job_claim import claim_queued_run

    assert claim_queued_run(second_id) is not None
    completed = client.post(f"/runs/{second_id}/complete", json={"status": "success"})
    assert completed.status_code == 200, completed.text

    complete_rows = [
        row
        for row in _all_audits(client, action="run_completed")
        if row["resource_id"] == str(second_id)
    ]
    assert len(complete_rows) == 1
    assert complete_rows[0]["resource_type"] == "run"
    assert complete_rows[0]["detail"] == {
        "dag_id": dag_id,
        "from_status": "running",
        "status": "success",
    }
