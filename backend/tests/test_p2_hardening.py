"""P2 hardening: auth limits, LDAP escaping, health, publish guards, housekeeping."""

from __future__ import annotations

from datetime import datetime

import pytest
from sqlalchemy import insert, select

from app.config import Settings, get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.audit import Audit
from app.models.connection_slot import SLOT_HELD, ConnectionSlot
from app.models.dag import Dag
from app.models.run import Run, RunStatus
from app.models.dag_version import DagVersion
from app.services import node_executor
from app.services.connection_gate import sweep_dead_slots
from app.services.ldap_auth import LdapDirectory
from app.services.lifecycle import utcnow
from tests.rbac_helpers import create_local_user, login, publish_task, role_id


def _definition(command: str = "true") -> dict:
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


def _dag(client, name: str) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 4})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions", json={"definition": _definition()}
    )
    assert version.status_code == 201, version.text
    return dag_id


def _exchange(client, client_id: str, client_secret: str, ip: str):
    return client.post(
        "/auth/token",
        json={"client_id": client_id, "client_secret": client_secret},
        headers={"X-Real-IP": ip},
    )


def _create_service_account(client, name: str) -> dict:
    created = client.post("/service-accounts", json={"name": name, "dag_ids": []})
    assert created.status_code == 201, created.text
    return created.json()


def test_health_returns_503_when_postgres_is_unreachable(client, monkeypatch):
    assert client.get("/health").json() == {"status": "ok"}
    monkeypatch.setattr("app.main.database_health", lambda: False)
    failed = client.get("/health")
    assert failed.status_code == 503, failed.text
    assert failed.json() == {"status": "unavailable"}


def test_roles_are_hidden_from_plain_viewers_but_visible_to_access_managers(client):
    create_local_user(client, "plain-viewer")
    headers = login(client, "plain-viewer")
    assert client.get("/roles", headers=headers).status_code == 403

    task = publish_task(client, "roles-for-access-manager")
    custom = client.post(
        "/roles",
        json={
            "name": "Access manager",
            "permissions": ["task.view", "task.manage_access"],
        },
    )
    assert custom.status_code == 201, custom.text
    saved = client.put(
        f"/dags/{task}/acls",
        json={
            "entries": [
                {
                    "subject_type": "user",
                    "subject_id": "plain-viewer",
                    "role_id": custom.json()["id"],
                    "effect": "allow",
                }
            ]
        },
    )
    assert saved.status_code == 200, saved.text
    assert client.get("/roles", headers=headers).status_code == 200
    assert client.get(f"/dags/{task}", headers=headers).status_code == 200


def test_token_exchange_is_rate_limited_per_ip_and_a_success_clears_it(client):
    account = _create_service_account(client, "p2-token-limit")
    wrong = "not-the-secret"

    for _index in range(4):
        failed = _exchange(client, account["client_id"], wrong, "10.20.0.1")
        assert failed.status_code == 401, failed.text
    good = _exchange(
        client, account["client_id"], account["client_secret"], "10.20.0.1"
    )
    assert good.status_code == 200, good.text

    for _index in range(5):
        failed = _exchange(client, account["client_id"], wrong, "10.20.0.1")
        assert failed.status_code == 401, failed.text
    locked = _exchange(
        client, account["client_id"], account["client_secret"], "10.20.0.1"
    )
    assert locked.status_code == 429, locked.text
    assert locked.json()["detail"] == "too many failed token attempts"
    assert locked.headers["Retry-After"].isdigit()


def test_login_success_clears_the_ip_counter_for_that_address(client):
    client.headers.pop("Authorization", None)
    for _index in range(4):
        failed = client.post(
            "/auth/login",
            json={"username": "local-admin", "password": "wrong"},
            headers={"X-Real-IP": "10.30.0.1"},
        )
        assert failed.status_code == 401, failed.text
    success = client.post(
        "/auth/login",
        json={"username": "local-admin", "password": "test-password"},
        headers={"X-Real-IP": "10.30.0.1"},
    )
    assert success.status_code == 200, success.text

    for _index in range(5):
        failed = client.post(
            "/auth/login",
            json={"username": "ghost", "password": "wrong"},
            headers={"X-Real-IP": "10.30.0.1"},
        )
        assert failed.status_code == 401, failed.text
    locked = client.post(
        "/auth/login",
        json={"username": "ghost", "password": "wrong"},
        headers={"X-Real-IP": "10.30.0.1"},
    )
    assert locked.status_code == 429, locked.text


def test_ldap_username_is_escaped_as_one_dn_value(client, monkeypatch):
    import ldap3

    captured: dict[str, str] = {}

    class FakeConnection:
        def __init__(self, _server, user="", **_kwargs):
            captured["user"] = user
            self.entries = []

        def search(self, _dn, search_filter, **_kwargs):
            captured["filter"] = search_filter
            return True

        def unbind(self):
            return None

    monkeypatch.setattr(ldap3, "Server", lambda *_args, **_kwargs: object())
    monkeypatch.setattr(ldap3, "Connection", FakeConnection)
    monkeypatch.setenv("LDAP_URL", "ldap://directory.example")
    monkeypatch.setenv("LDAP_BASE_DN", "dc=example,dc=com")
    monkeypatch.setenv("LDAP_USER_DN_TEMPLATE", "uid={username},{base}")
    monkeypatch.setenv("LDAP_GROUP_ATTRIBUTE", "memberOf)(uid=*)")
    get_settings.cache_clear()
    try:
        username = "evil,uid=admin"
        assert LdapDirectory().authenticate(username, "password") == []
        assert captured["user"] == "uid=evil\\,uid\\=admin,dc=example,dc=com"
        assert captured["filter"] == "(objectClass=*)"
    finally:
        get_settings.cache_clear()


def test_ldap_user_without_group_attribute_returns_no_groups(client, monkeypatch):
    import ldap3

    class FakeConnection:
        def __init__(self, _server, **_kwargs):
            self.entries = []

        def search(self, *_args, **_kwargs):
            return True

        def unbind(self):
            return None

    monkeypatch.setattr(ldap3, "Server", lambda *_args, **_kwargs: object())
    monkeypatch.setattr(ldap3, "Connection", FakeConnection)
    monkeypatch.setenv("LDAP_URL", "ldap://directory.example")
    monkeypatch.setenv("LDAP_BASE_DN", "dc=example,dc=com")
    get_settings.cache_clear()
    try:
        assert LdapDirectory().authenticate("no-groups", "password") == []
    finally:
        get_settings.cache_clear()


def test_insecure_secret_key_detection_outside_local_environments():
    assert Settings(environment="development").insecure_secret_key() is False
    assert Settings(environment="test").insecure_secret_key() is False
    assert Settings(environment="production").insecure_secret_key() is True
    assert (
        Settings(environment="production", secret_key="a-long-random-value").insecure_secret_key()
        is True
    )
    assert (
        Settings(environment="production", secret_key="a" * 32).insecure_secret_key()
        is False
    )


def test_publish_rejects_duplicate_node_ids_and_cycles(client):
    dag_id = _dag(client, "p2-graph-guards")
    duplicate = {
        "nodes": [
            {"id": "a", "display_name": "a", "operator": "bash", "config": {}},
            {"id": "a", "display_name": "b", "operator": "bash", "config": {}},
        ],
        "edges": [],
    }
    refused = client.post(
        f"/dags/{dag_id}/versions", json={"definition": duplicate}
    )
    assert refused.status_code == 422, refused.text
    assert refused.json()["detail"] == "duplicate node id: a"

    cycle = {
        "nodes": [
            {"id": "a", "display_name": "a", "operator": "bash", "config": {}},
            {"id": "b", "display_name": "b", "operator": "bash", "config": {}},
        ],
        "edges": [
            {"source": "a", "target": "b"},
            {"source": "b", "target": "a"},
        ],
    }
    refused = client.post(f"/dags/{dag_id}/versions", json={"definition": cycle})
    assert refused.status_code == 422, refused.text
    assert refused.json()["detail"] == "graph contains a cycle"


def test_audit_purge_deletes_in_batches(client, monkeypatch):
    with get_session_factory()() as session:
        for index in range(5):
            session.add(
                Audit(
                    actor="local-admin",
                    action=f"old-{index}",
                    resource_type="run",
                    resource_id=str(index),
                    created_at=datetime(2020, 1, 1, 0, 0, index),
                )
            )
        session.commit()
    monkeypatch.setattr("app.services.audit_purge.PURGE_BATCH_SIZE", 2)
    purged = client.post("/audits/purge", json={"before": "2021-01-01T00:00:00"})
    assert purged.status_code == 200, purged.text
    assert purged.json() == {"deleted": 5}
    with get_session_factory()() as session:
        assert session.scalars(
            select(Audit).where(Audit.action.like("old-%"))
        ).all() == []


def test_auth_me_chunks_a_wide_visible_task_set(client, monkeypatch):
    create_local_user(client, "wide-viewer")
    headers = login(client, "wide-viewer")
    monkeypatch.setattr(
        "app.api.auth_routes.visible_dag_ids",
        lambda _session, _actor: set(range(70_000)),
    )
    response = client.get("/auth/me", headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["can_clear_any"] is False


def _running_node_run(session, dag_id: int, version_id: int) -> Run:
    run = Run(
        dag_id=dag_id,
        dag_version_id=version_id,
        status=RunStatus.RUNNING,
        triggered_by="local-admin",
        node_mode=True,
        inputs={},
    )
    session.add(run)
    return run


def test_node_finalizer_walks_past_the_first_fifty_runs(client, monkeypatch):
    dag_id = _dag(client, "p2-finalizer")
    with get_session_factory()() as session:
        version_id = _version_id(session, dag_id)
        runs = [_running_node_run(session, dag_id, version_id) for _index in range(55)]
        session.flush()
        expected = {run.id for run in runs}
        session.commit()

    seen: set[int] = set()

    def fake_finalize(run_id: int):
        seen.add(run_id)
        return RunStatus.SUCCESS

    monkeypatch.setattr(node_executor, "_running_executable_count", lambda *_a, **_k: 0)
    monkeypatch.setattr(node_executor, "finalize_run_if_done", fake_finalize)
    monkeypatch.setattr(node_executor, "_cleanup_terminal_node_runs", lambda: None)
    node_executor.finalize_completed_node_runs(batch_size=10)
    assert seen == expected


def _activated_node_run(client, name: str) -> int:
    dag_id = _dag(client, name)
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    assert node_executor.activate_queued_node_run("worker-summary") == run_id
    return run_id


@pytest.mark.parametrize(
    ("kept_summary", "expected"),
    [
        ("operator: specific cause", "operator: specific cause"),
        (None, "failed: run finished"),
    ],
)
def test_finalize_bulk_summary_coalesces_the_placeholder_error(
    client, kept_summary, expected
):
    """The terminal bulk update keeps a specific summary and fills only NULL."""
    run_id = _activated_node_run(client, "p2-finalize-summary")
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        assert run is not None
        attempts = list(
            session.scalars(
                select(Attempt).where(
                    Attempt.run_id == run_id, Attempt.read_only.is_(False)
                )
            ).all()
        )
        node = next(row for row in attempts if row.node_id is not None)
        placeholder = next(row for row in attempts if row.node_id is None)
        node.status = AttemptStatus.FAILED
        node.failure_cause = "operator_failed"
        placeholder.status = AttemptStatus.QUEUED
        placeholder.error_summary = kept_summary
        run.last_progress_at = utcnow()
        session.commit()

    assert node_executor.finalize_run_if_done(run_id) == "failed"

    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        placeholder = session.scalar(
            select(Attempt).where(
                Attempt.run_id == run_id,
                Attempt.node_id.is_(None),
                Attempt.status == AttemptStatus.FAILED,
            )
        )
        assert run is not None and run.status is RunStatus.FAILED
        assert placeholder is not None
        assert placeholder.error_summary == expected


def test_cleanup_terminal_node_runs_settles_the_placeholder_directly(client):
    """The housekeeping pass settles a leftover placeholder without a mock."""
    dag_id = _dag(client, "p2-cleanup-placeholder")
    with get_session_factory()() as session:
        run = Run(
            dag_id=dag_id,
            dag_version_id=_version_id(session, dag_id),
            status=RunStatus.FAILED,
            triggered_by="local-admin",
            node_mode=True,
            inputs={},
        )
        session.add(run)
        session.flush()
        session.add(
            Attempt(
                run_id=run.id,
                node_id=None,
                attempt_number=1,
                status=AttemptStatus.RUNNING,
                error_summary="engine: kept cause",
            )
        )
        session.commit()
        run_id = run.id

    node_executor._cleanup_terminal_node_runs()

    with get_session_factory()() as session:
        placeholder = session.scalar(
            select(Attempt).where(
                Attempt.run_id == run_id, Attempt.node_id.is_(None)
            )
        )
        assert placeholder is not None
        assert placeholder.status.value == AttemptStatus.FAILED.value
        assert placeholder.error_summary == "engine: kept cause"


def test_cleanup_terminal_node_runs_waits_for_a_running_executable(client):
    """A live executable attempt keeps its run's placeholder untouched."""
    dag_id = _dag(client, "p2-cleanup-live")
    with get_session_factory()() as session:
        run = Run(
            dag_id=dag_id,
            dag_version_id=_version_id(session, dag_id),
            status=RunStatus.FAILED,
            triggered_by="local-admin",
            node_mode=True,
            inputs={},
        )
        session.add(run)
        session.flush()
        session.add(
            Attempt(
                run_id=run.id,
                node_id=None,
                attempt_number=1,
                status=AttemptStatus.RUNNING,
            )
        )
        session.add(
            Attempt(
                run_id=run.id,
                node_id="write",
                attempt_number=1,
                status=AttemptStatus.RUNNING,
            )
        )
        session.commit()
        run_id = run.id

    node_executor._cleanup_terminal_node_runs()

    with get_session_factory()() as session:
        placeholder = session.scalar(
            select(Attempt).where(
                Attempt.run_id == run_id, Attempt.node_id.is_(None)
            )
        )
        assert placeholder is not None
        assert placeholder.status.value == AttemptStatus.RUNNING.value


def test_dead_connection_slots_are_swept_without_touching_live_attempts(client):
    dag_id = _dag(client, "p2-slots")
    with get_session_factory()() as session:
        live_run = _running_node_run(session, dag_id, _version_id(session, dag_id))
        dead_run = Run(
            dag_id=dag_id,
            dag_version_id=_version_id(session, dag_id),
            status=RunStatus.FAILED,
            triggered_by="local-admin",
            node_mode=True,
            inputs={},
        )
        session.add(dead_run)
        session.flush()
        live_attempt = Attempt(
            run_id=live_run.id,
            node_id="write",
            attempt_number=1,
            retry_index=0,
            status=RunStatus.RUNNING,
        )
        dead_attempt = Attempt(
            run_id=dead_run.id,
            node_id="write",
            attempt_number=1,
            retry_index=0,
            status=RunStatus.FAILED,
        )
        session.add_all([live_attempt, dead_attempt])
        session.flush()
        now = utcnow()
        session.add_all(
            [
                ConnectionSlot(
                    attempt_id=live_attempt.id,
                    run_id=live_run.id,
                    worker_id="dead-worker-1",
                    connection_kind="data_source",
                    connection_id=1,
                    state=SLOT_HELD,
                    polled_at=now,
                ),
                ConnectionSlot(
                    attempt_id=dead_attempt.id,
                    run_id=dead_run.id,
                    worker_id="dead-worker-2",
                    connection_kind="data_source",
                    connection_id=1,
                    state=SLOT_HELD,
                    polled_at=now,
                ),
            ]
        )
        session.commit()
        live_id = live_attempt.id

    assert sweep_dead_slots() == 1
    with get_session_factory()() as session:
        ids = set(session.scalars(select(ConnectionSlot.attempt_id)).all())
    assert ids == {live_id}


def _version_id(session, dag_id: int) -> int:
    return int(
        session.scalar(
            select(DagVersion.id)
            .where(DagVersion.dag_id == dag_id)
            .order_by(DagVersion.version.desc())
        )
    )


def test_auth_me_chunks_sixty_six_thousand_real_dags(client):
    folder = client.post("/folders", json={"name": "wide-real-dags"})
    assert folder.status_code == 201, folder.text
    folder_id = folder.json()["id"]
    total = 66_000
    with get_session_factory()() as session:
        session.execute(
            insert(Dag),
            [
                {
                    "name": f"wide-real-{index:05d}",
                    "folder_id": folder_id,
                    "concurrency": 1,
                }
                for index in range(total)
            ],
        )
        session.commit()

    create_local_user(client, "wide-real-viewer")
    headers = login(client, "wide-real-viewer")
    granted = client.put(
        f"/folders/{folder_id}/acls",
        json={
            "entries": [
                {
                    "subject_type": "user",
                    "subject_id": "wide-real-viewer",
                    "role_id": role_id(client, "Viewer"),
                    "effect": "allow",
                }
            ]
        },
    )
    assert granted.status_code == 200, granted.text

    response = client.get("/auth/me", headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["can_clear_any"] is False


def test_worker_compose_passes_worker_hostname():
    """The compose worker and its healthcheck must see the same identity."""
    import re
    from pathlib import Path

    root = Path(__file__).resolve().parents[2]
    compose = (root / "docker-compose.yml").read_text(encoding="utf-8")
    worker = compose.split("\n  worker:", 1)[1].split("\n  frontend:", 1)[0]
    assert "WORKER_HOSTNAME: ${WORKER_HOSTNAME:-}" in worker
    env_example = (root / ".env.example").read_text(encoding="utf-8")
    assert re.search(r"^WORKER_HOSTNAME=$", env_example, re.MULTILINE)


def test_deployment_examples_bind_loopback_and_allow_ten_megabyte_uploads():
    from pathlib import Path

    root = Path(__file__).resolve().parents[2]
    compose = (root / "docker-compose.live-sql.yml").read_text(encoding="utf-8")
    assert '"127.0.0.1:${LIVE_SQL_MYSQL_PORT:-3306}:3306"' in compose
    assert '"127.0.0.1:${LIVE_SQL_POSTGRES_PORT:-5432}:5432"' in compose
    nginx = (root / "docs/nginx.example.conf").read_text(encoding="utf-8")
    assert "client_max_body_size 10m;" in nginx
