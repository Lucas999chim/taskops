"""Admin audit delete and cutoff purge. Business writes stay append-only."""

from __future__ import annotations

from datetime import datetime

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import DatabaseError, IntegrityError

from app.database import get_session_factory
from app.models.audit import Audit, AuditAppendOnlyError
from app.services.ldap_auth import set_directory


class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


def _headers(client, username: str) -> dict[str, str]:
    response = client.post("/auth/login", json={"username": username, "password": "secret"})
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['token']}"}


def _seed(client) -> None:
    with get_session_factory()() as session:
        session.add(
            Audit(
                actor="local-admin",
                action="old",
                resource_type="run",
                resource_id="1",
                created_at=datetime(2020, 1, 1, 0, 0, 0),
            )
        )
        session.add(
            Audit(
                actor="local-admin",
                action="new",
                resource_type="run",
                resource_id="2",
                created_at=datetime(2024, 6, 1, 0, 0, 0),
            )
        )
        session.commit()


def test_admin_deletes_one_row_and_plain_delete_stays_blocked(client):
    _seed(client)
    old_id = next(row["id"] for row in client.get("/audits").json()["items"] if row["action"] == "old")
    deleted = client.delete(f"/audits/{old_id}")
    assert deleted.status_code == 204, deleted.text
    actions = {row["action"]: row for row in client.get("/audits").json()["items"]}
    assert "old" not in actions
    assert "new" in actions
    assert actions["audit_purged"]["detail"]["audit_id"] == old_id
    assert client.delete("/audits/999999").status_code == 404

    with get_session_factory()() as session:
        with pytest.raises((IntegrityError, DatabaseError)):
            session.execute(text("DELETE FROM audits"))
            session.commit()
    with get_session_factory()() as session:
        row = session.scalars(select(Audit).where(Audit.action == "new")).one()
        row.actor = "mutated"
        with pytest.raises(AuditAppendOnlyError):
            session.flush()
    with get_session_factory()() as session:
        with pytest.raises((IntegrityError, DatabaseError)):
            session.execute(text("UPDATE audits SET actor = 'x'"))
            session.commit()
    with get_session_factory()() as session:
        assert session.scalars(select(Audit).where(Audit.action == "new")).one().actor == "local-admin"


def test_admin_purges_rows_older_than_cutoff(client):
    _seed(client)
    purged = client.post("/audits/purge", json={"before": "2021-01-01T00:00:00"})
    assert purged.status_code == 200, purged.text
    assert purged.json() == {"deleted": 1}
    actions = [row["action"] for row in client.get("/audits").json()["items"]]
    assert "old" not in actions
    assert "new" in actions
    assert actions.count("audit_purged") == 1

    empty = client.post("/audits/purge", json={"before": "2019-01-01T00:00:00"})
    assert empty.status_code == 200, empty.text
    assert empty.json() == {"deleted": 0}
    assert [row["action"] for row in client.get("/audits").json()["items"]].count("audit_purged") == 1


def test_non_admin_cannot_delete_or_purge_audits(client):
    _seed(client)
    set_directory(
        FakeDirectory(
            {
                "view": ("secret", ["readers"]),
                "dev": ("secret", ["builders"]),
                "ops": ("secret", ["runners"]),
            }
        )
    )
    assert client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"}).status_code == 201
    assert client.post("/role-mappings", json={"ldap_group": "builders", "role": "developer"}).status_code == 201
    assert client.post("/role-mappings", json={"ldap_group": "runners", "role": "operator"}).status_code == 201
    for username in ("view", "dev", "ops"):
        assert client.post("/login-whitelist", json={"username": username}).status_code == 201
    old_id = next(row["id"] for row in client.get("/audits").json()["items"] if row["action"] == "old")
    for username in ("view", "dev", "ops"):
        headers = _headers(client, username)
        assert client.delete(f"/audits/{old_id}", headers=headers).status_code == 403
        denied = client.post(
            "/audits/purge",
            json={"before": "2030-01-01T00:00:00"},
            headers=headers,
        )
        assert denied.status_code == 403
    still = [row["action"] for row in client.get("/audits").json()["items"]]
    assert "old" in still
    assert "new" in still
    assert "audit_purged" not in still


def test_audit_filters_and_totals_are_server_side(client):
    with get_session_factory()() as session:
        for index in range(12):
            session.add(
                Audit(
                    actor="filter-actor" if index % 2 == 0 else "other-actor",
                    action="filter-action",
                    resource_type="run",
                    resource_id=str(index),
                    detail={"needle": f"value-{index}"} if index == 0 else {},
                    created_at=datetime(2025, 1, 1, 0, 0, index),
                )
            )
        session.commit()

    filtered = client.get(
        "/audits",
        params={
            "actor": "filter-actor",
            "action": "filter-action",
            "q": "value-0",
        },
    )
    assert filtered.status_code == 200, filtered.text
    body = filtered.json()
    assert body["total"] == 1
    assert [row["actor"] for row in body["items"]] == ["filter-actor"]

    first = client.get(
        "/audits",
        params={"actor": "filter-actor", "limit": 5, "offset": 0},
    )
    second = client.get(
        "/audits",
        params={"actor": "filter-actor", "limit": 5, "offset": 5},
    )
    assert first.status_code == 200 and second.status_code == 200
    assert first.json()["total"] == 6
    assert second.json()["total"] == 6
    assert len(first.json()["items"]) == 5
    assert len(second.json()["items"]) == 1
    assert {
        row["id"] for row in first.json()["items"]
    }.isdisjoint({row["id"] for row in second.json()["items"]})
