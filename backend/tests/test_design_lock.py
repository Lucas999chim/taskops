"""Design lease: one editor per task draft, with heartbeat expiry and no steal."""

from __future__ import annotations

from datetime import datetime, timedelta

import pytest

from app.database import get_session_factory
from app.models.design_lock import DesignLock
from app.services import design_lock
from app.services.design_lock import LeaseKey
from app.services.ldap_auth import set_directory

KEY_A = "tab-a-0123456789abcdef"
KEY_B = "tab-b-0123456789abcdef"
KEYS = {"a": KEY_A, "b": KEY_B, None: None}

GRAPH = {
    "nodes": [{"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "true"}}],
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


class Clock:
    def __init__(self) -> None:
        self.now = datetime(2026, 11, 10, 12, 0, 0)

    def advance(self, seconds: float) -> None:
        self.now += timedelta(seconds=seconds)


@pytest.fixture()
def clock(monkeypatch) -> Clock:
    current = Clock()
    monkeypatch.setattr(design_lock, "utcnow", lambda: current.now)
    return current


@pytest.fixture()
def dag(client) -> dict[str, int]:
    created = client.post("/dags", json={"name": "leased"})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    first = client.post(f"/dags/{dag_id}/versions", json={"definition": GRAPH})
    second = client.post(f"/dags/{dag_id}/versions", json={"definition": GRAPH})
    assert first.status_code == 201 and second.status_code == 201
    return {"id": dag_id, "old_version": first.json()["id"]}


def _headers(key: str | None) -> dict[str, str]:
    return {} if key is None else {"X-Design-Lease": key}


def _claim(client, dag_id: int, key: str):
    return client.post(f"/dags/{dag_id}/design-lock", headers=_headers(key))


def _recorded(dag_id: int, now: datetime) -> tuple[str | None, bool]:
    """Which test key the row names, and whether that lease is still live."""
    with get_session_factory()() as session:
        row = session.get(DesignLock, dag_id)
        if row is None or row.holder_key_hash is None:
            return None, False
        names = {LeaseKey.parse(key).digest: name for name, key in KEYS.items() if key is not None}
        return names[row.holder_key_hash], row.expires_at > now


def _start(client, dag_id: int, clock: Clock, start: str) -> None:
    match start:
        case "free":
            return
        case "held_a":
            assert _claim(client, dag_id, KEY_A).status_code == 200
        case "lapsed_a":
            assert _claim(client, dag_id, KEY_A).status_code == 200
            clock.advance(46)
        case _:
            raise AssertionError(start)


def _perform(client, dag: dict[str, int], intent: str, key: str | None):
    dag_id = dag["id"]
    headers = _headers(key)
    match intent:
        case "save":
            return client.put(f"/dags/{dag_id}/draft", headers=headers, json={"definition": GRAPH})
        case "publish":
            return client.post(f"/dags/{dag_id}/versions", headers=headers, json={"definition": GRAPH})
        case "archive":
            return client.post(
                f"/dags/{dag_id}/versions/{dag['old_version']}/archive",
                headers=headers,
            )
        case _:
            raise AssertionError(intent)


@pytest.mark.parametrize(
    ("start", "key", "state", "fresh", "after"),
    [
        ("free", "a", "holding", True, ("a", True)),
        ("held_a", "a", "holding", False, ("a", True)),
        ("lapsed_a", "a", "holding", False, ("a", True)),
        ("lapsed_a", "b", "holding", True, ("b", True)),
        ("held_a", "b", "watching", None, ("a", True)),
    ],
)
def test_claim_rules(client, dag, clock, start, key, state, fresh, after):
    _start(client, dag["id"], clock, start)
    reply = _claim(client, dag["id"], KEYS[key])
    assert reply.status_code == 200, reply.text
    body = reply.json()
    assert body["state"] == state
    assert body["holder"] == "local-admin"
    assert body.get("fresh") == fresh
    assert _recorded(dag["id"], clock.now) == after


@pytest.mark.parametrize(
    ("start", "key", "after"),
    [
        ("held_a", "a", (None, False)),
        ("lapsed_a", "a", (None, False)),
        ("held_a", "b", ("a", True)),
        ("free", "b", (None, False)),
    ],
)
def test_release_rules(client, dag, clock, start, key, after):
    _start(client, dag["id"], clock, start)
    released = client.delete(f"/dags/{dag['id']}/design-lock", headers=_headers(KEYS[key]))
    assert released.status_code == 204, released.text
    assert _recorded(dag["id"], clock.now) == after


@pytest.mark.parametrize(
    ("start", "intent", "key", "status", "reason", "after"),
    [
        ("held_a", "save", "a", 200, None, ("a", True)),
        ("lapsed_a", "save", "a", 200, None, ("a", True)),
        ("free", "save", "a", 409, "lease_lost", (None, False)),
        ("lapsed_a", "save", "b", 409, "lease_lost", ("a", False)),
        ("held_a", "save", "b", 409, "design_locked", ("a", True)),
        ("free", "save", None, 200, None, (None, False)),
        ("lapsed_a", "save", None, 200, None, (None, False)),
        ("held_a", "save", None, 409, "design_locked", ("a", True)),
        ("held_a", "publish", "a", 201, None, ("a", True)),
        ("lapsed_a", "publish", "a", 201, None, ("a", True)),
        ("free", "publish", "a", 201, None, (None, False)),
        ("free", "publish", None, 201, None, (None, False)),
        ("lapsed_a", "publish", "b", 201, None, ("a", False)),
        ("held_a", "publish", "b", 409, "design_locked", ("a", True)),
        ("held_a", "publish", None, 409, "design_locked", ("a", True)),
        ("held_a", "archive", "a", 200, None, ("a", True)),
        ("free", "archive", "b", 200, None, (None, False)),
        ("lapsed_a", "archive", None, 200, None, ("a", False)),
        ("held_a", "archive", "b", 409, "design_locked", ("a", True)),
    ],
)
def test_guarded_write_rules(client, dag, clock, start, intent, key, status, reason, after):
    _start(client, dag["id"], clock, start)
    response = _perform(client, dag, intent, KEYS[key])
    assert response.status_code == status, response.text
    if reason is not None:
        detail = response.json()["detail"]
        assert detail["reason"] == reason
        assert detail["action"] == intent
        if reason == "design_locked":
            assert detail["holder"] == "local-admin"
    assert _recorded(dag["id"], clock.now) == after


def test_refused_write_changes_nothing(client, dag, clock):
    assert _claim(client, dag["id"], KEY_A).status_code == 200
    versions = len(client.get(f"/dags/{dag['id']}/versions").json())
    assert _perform(client, dag, "save", KEY_B).status_code == 409
    assert _perform(client, dag, "publish", KEY_B).status_code == 409
    assert _perform(client, dag, "archive", KEY_B).status_code == 409
    assert client.get(f"/dags/{dag['id']}/draft").json() == {"definition": None}
    rows = client.get(f"/dags/{dag['id']}/versions").json()
    assert len(rows) == versions
    assert not any(row["archived"] for row in rows)


def test_claim_reply_carries_ttl_and_heartbeat(client, dag, clock):
    body = _claim(client, dag["id"], KEY_A).json()
    assert body["ttl_seconds"] == 45
    assert body["heartbeat_seconds"] == 10
    assert body["expires_at"] == (clock.now + timedelta(seconds=45)).isoformat()


def test_heartbeat_keeps_the_lease_and_silence_lets_another_tab_in(client, dag, clock):
    assert _claim(client, dag["id"], KEY_A).json()["fresh"] is True
    for _ in range(6):
        clock.advance(10)
        assert _claim(client, dag["id"], KEY_A).json()["fresh"] is False
        assert _claim(client, dag["id"], KEY_B).json()["state"] == "watching"
    clock.advance(44)
    assert _claim(client, dag["id"], KEY_B).json()["state"] == "watching"
    clock.advance(1)
    taken = _claim(client, dag["id"], KEY_B).json()
    assert taken["state"] == "holding"
    assert taken["fresh"] is True
    assert _claim(client, dag["id"], KEY_A).json()["state"] == "watching"


def test_another_user_sees_the_holder_username(client, dag, clock):
    set_directory(FakeDirectory({"bob": ("secret", ["devs"])}))
    assert client.post("/role-mappings", json={"ldap_group": "devs", "role": "developer"}).status_code == 201
    assert client.post("/login-whitelist", json={"username": "bob"}).status_code == 201
    logged_in = client.post("/auth/login", json={"username": "bob", "password": "secret"})
    assert logged_in.status_code == 200, logged_in.text
    bob = {"Authorization": f"Bearer {logged_in.json()['token']}", "X-Design-Lease": KEY_B}

    held = client.post(f"/dags/{dag['id']}/design-lock", headers=bob)
    assert held.json()["state"] == "holding"
    assert held.json()["holder"] == "bob"

    watching = _claim(client, dag["id"], KEY_A).json()
    assert watching["state"] == "watching"
    assert watching["holder"] == "bob"
    refused = _perform(client, dag, "publish", KEY_A)
    assert refused.status_code == 409
    assert refused.json()["detail"]["holder"] == "bob"

    saved = client.put(f"/dags/{dag['id']}/draft", headers=bob, json={"definition": GRAPH})
    assert saved.status_code == 200, saved.text
    published = client.post(f"/dags/{dag['id']}/versions", headers=bob, json={"definition": GRAPH})
    assert published.status_code == 201, published.text


def test_debug_and_dry_run_ignore_the_lease(client, dag, clock):
    assert _claim(client, dag["id"], KEY_A).status_code == 200
    debug = client.post(f"/dags/{dag['id']}/debug", headers=_headers(KEY_B), json={"definition": GRAPH})
    assert debug.status_code == 201, debug.text
    dry = client.post(f"/dags/{dag['id']}/dry-run", headers=_headers(KEY_B), json={})
    assert dry.status_code == 201, dry.text
    tried = client.post(f"/dags/{dag['id']}/try-run", headers=_headers(KEY_B), json={"node_id": "n"})
    assert tried.status_code == 201, tried.text
    assert _recorded(dag["id"], clock.now) == ("a", True)


def test_bad_or_missing_key_and_missing_dag(client, dag, clock):
    assert client.post(f"/dags/{dag['id']}/design-lock").status_code == 400
    assert _claim(client, dag["id"], "short").status_code == 400
    assert _claim(client, dag["id"], "x" * 129).status_code == 400
    assert _perform(client, dag, "save", "bad key with spaces!").status_code == 400
    assert _claim(client, 999, KEY_A).status_code == 404
    assert client.delete("/dags/999/design-lock", headers=_headers(KEY_A)).status_code == 404
    assert client.put("/dags/999/draft", headers=_headers(KEY_A), json={"definition": GRAPH}).status_code == 404
