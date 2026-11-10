"""List kind is a filter. Display kind is derived. Version is the dag version number."""

from __future__ import annotations

from sqlalchemy import select

from app.database import get_session_factory
from app.models.run import Run, RunStatus, list_kind_of
from app.services.ldap_auth import set_directory
from app.services.lifecycle import utcnow

_GRAPH = {
    "nodes": [
        {
            "id": "n",
            "display_name": "n",
            "operator": "bash",
            "config": {"command": "true"},
        }
    ],
    "edges": [],
}


class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


def _dag(client, name: str, *, concurrency: int = 1) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": concurrency})
    assert created.status_code == 201, created.text
    return created.json()["id"]


def _publish(client, dag_id: int) -> dict:
    created = client.post(f"/dags/{dag_id}/versions", json={"definition": _GRAPH})
    assert created.status_code == 201, created.text
    return created.json()


def _ids(client, kind: str | None = None, headers: dict | None = None) -> set[int]:
    params = {} if kind is None else {"kind": kind}
    listed = client.get("/runs", params=params, headers=headers)
    assert listed.status_code == 200, listed.text
    return {row["id"] for row in listed.json()["items"]}


def test_runs_kind_filter_version_and_flag_matrix(client):
    spacer = _dag(client, "spacer")
    _publish(client, spacer)
    dag_id = _dag(client, "kinds")
    published = _publish(client, dag_id)
    assert published["version"] == 1
    assert published["id"] != published["version"]

    expected: dict[tuple[bool, bool, str | None], str] = {
        (True, True, "n"): "dry",
        (True, True, None): "dry",
        (True, False, "n"): "dry",
        (True, False, None): "dry",
        (False, False, "n"): "formal",
        (False, False, None): "formal",
        (False, True, "n"): "try",
        (False, True, None): "debug",
    }
    created: dict[tuple[bool, bool, str | None], int] = {}
    with get_session_factory()() as session:
        for dry_run, debug, try_node_id in expected:
            run = Run(
                dag_id=dag_id,
                dag_version_id=published["id"],
                status=RunStatus.QUEUED,
                triggered_by="local-admin",
                debug=debug,
                dry_run=dry_run,
                try_node_id=try_node_id,
                created_at=utcnow(),
            )
            session.add(run)
            session.flush()
            created[(dry_run, debug, try_node_id)] = run.id
            assert list_kind_of(run.kind) == {
                "formal": "formal",
                "debug": "debug",
                "try": "debug",
                "dry": "dry",
            }[expected[(dry_run, debug, try_node_id)]]
        session.commit()
        for flags, run_id in created.items():
            row = session.get(Run, run_id)
            assert row is not None
            listed = list_kind_of(row.kind)
            for kind in ("formal", "debug", "dry"):
                found = session.scalar(
                    select(Run.id).where(Run.id == run_id, Run.listed_as(kind))
                )
                assert (found == run_id) is (kind == listed)

    by_kind = {"formal": set(), "debug": set(), "try": set(), "dry": set()}
    for flags, run_id in created.items():
        by_kind[expected[flags]].add(run_id)
        detail = client.get(f"/runs/{run_id}")
        assert detail.status_code == 200, detail.text
        body = detail.json()
        assert body["kind"] == expected[flags]
        assert type(body["version"]) is int
        assert body["version"] == published["version"]
        assert body["dag_version_id"] == published["id"]
        assert body["debug"] is flags[1]
        assert body["dry_run"] is flags[0]
        assert body["try_node_id"] == flags[2]

    formal_ids = by_kind["formal"]
    debug_ids = by_kind["debug"] | by_kind["try"]
    dry_ids = by_kind["dry"]
    assert _ids(client) == formal_ids
    listed = client.get("/runs")
    for row in listed.json()["items"]:
        assert row["kind"] == "formal"
        assert type(row["version"]) is int
        assert row["version"] == 1
    assert _ids(client, "debug") == debug_ids
    assert _ids(client, "dry") == dry_ids
    assert client.get("/runs", params={"kind": "try"}).status_code == 422

    assert {row["id"] for row in client.get(f"/dags/{dag_id}/runs").json()["items"]} == formal_ids
    assert {row["id"] for row in client.get(f"/dags/{dag_id}/debug-runs").json()["items"]} == debug_ids
    assert {row["id"] for row in client.get(f"/dags/{dag_id}/dry-runs").json()["items"]} == dry_ids
    summary = client.get(f"/dags/{dag_id}/runs").json()["items"][0]
    assert summary["kind"] == "formal"
    assert type(summary["version"]) is int


def test_non_admin_visibility_stays_per_kind(client):
    set_directory(FakeDirectory({"dev": ("secret", ["builders"])}))
    assert client.post("/role-mappings", json={"ldap_group": "builders", "role": "developer"}).status_code == 201
    assert client.post("/login-whitelist", json={"username": "dev"}).status_code == 201
    dag_id = _dag(client, "visible", concurrency=4)
    _publish(client, dag_id)
    logged_in = client.post("/auth/login", json={"username": "dev", "password": "secret"})
    assert logged_in.status_code == 200, logged_in.text
    headers = {"Authorization": f"Bearer {logged_in.json()['token']}"}

    admin_formal = client.post(f"/dags/{dag_id}/trigger", json={})
    admin_debug = client.post(f"/dags/{dag_id}/debug", json={})
    admin_try = client.post(f"/dags/{dag_id}/try-run", json={"node_id": "n"})
    admin_dry = client.post(f"/dags/{dag_id}/dry-run", json={})
    own_formal = client.post(f"/dags/{dag_id}/trigger", headers=headers, json={})
    own_debug = client.post(f"/dags/{dag_id}/debug", headers=headers, json={})
    own_try = client.post(f"/dags/{dag_id}/try-run", headers=headers, json={"node_id": "n"})
    own_dry = client.post(f"/dags/{dag_id}/dry-run", headers=headers, json={})
    for response in (
        admin_formal,
        admin_debug,
        admin_try,
        admin_dry,
        own_formal,
        own_debug,
        own_try,
        own_dry,
    ):
        assert response.status_code == 201, response.text

    with get_session_factory()() as session:
        scheduled = Run(
            dag_id=dag_id,
            dag_version_id=admin_formal.json()["dag_version_id"],
            status=RunStatus.QUEUED,
            triggered_by="scheduler",
            debug=False,
            dry_run=False,
            scheduled=True,
            created_at=utcnow(),
        )
        session.add(scheduled)
        session.commit()
        scheduled_id = scheduled.id

    formal_seen = {own_formal.json()["id"], scheduled_id}
    debug_seen = {own_debug.json()["id"], own_try.json()["id"]}
    dry_seen = {own_dry.json()["id"]}
    assert _ids(client, headers=headers) == formal_seen
    assert _ids(client, "debug", headers) == debug_seen
    assert _ids(client, "dry", headers) == dry_seen
    assert admin_formal.json()["id"] not in _ids(client, headers=headers)
    assert admin_debug.json()["id"] not in _ids(client, "debug", headers)
    assert admin_try.json()["id"] not in _ids(client, "debug", headers)
    assert admin_dry.json()["id"] not in _ids(client, "dry", headers)

    task_formal = client.get(f"/dags/{dag_id}/runs", headers=headers)
    task_debug = client.get(f"/dags/{dag_id}/debug-runs", headers=headers)
    task_dry = client.get(f"/dags/{dag_id}/dry-runs", headers=headers)
    assert {row["id"] for row in task_formal.json()["items"]} == formal_seen
    assert {row["id"] for row in task_debug.json()["items"]} == debug_seen
    assert {row["id"] for row in task_dry.json()["items"]} == dry_seen

    assert _ids(client) == formal_seen | {admin_formal.json()["id"]}
    assert _ids(client, "debug") == debug_seen | {admin_debug.json()["id"], admin_try.json()["id"]}
    assert _ids(client, "dry") == dry_seen | {admin_dry.json()["id"]}
