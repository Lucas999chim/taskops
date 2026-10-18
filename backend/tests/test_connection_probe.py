"""JDBC URL checks and connectivity probes. Secrets stay out of the response."""

from __future__ import annotations

from app.services.jdbc_url import JdbcUrlError, require_jdbc_url
from app.services.ldap_auth import set_directory


class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


def test_jdbc_url_shape():
    assert require_jdbc_url("  jdbc:sqlite:/tmp/demo.db  ") == "jdbc:sqlite:/tmp/demo.db"
    assert require_jdbc_url("jdbc:sqlite::memory:") == "jdbc:sqlite::memory:"
    assert require_jdbc_url("jdbc:postgresql://db.example/app") == "jdbc:postgresql://db.example/app"
    for value in ("", "sqlite:/tmp/demo.db", "jdbc:", "jdbc:sqlite", "http://db.example/app"):
        try:
            require_jdbc_url(value)
        except JdbcUrlError:
            continue
        raise AssertionError(value)


def test_invalid_jdbc_url_is_rejected_and_sqlite_can_be_saved(client, tmp_path):
    rejected = client.post("/data-sources", json={"name": "bad", "jdbc_url": "not-a-jdbc-url"})
    assert rejected.status_code == 422
    assert "jdbc:<subprotocol>" in rejected.text

    database = tmp_path / "warehouse.db"
    created = client.post(
        "/data-sources",
        json={"name": "warehouse", "jdbc_url": f"jdbc:sqlite:{database}", "password": "s3cret-db-pass"},
    )
    assert created.status_code == 201, created.text
    assert "s3cret-db-pass" not in created.text
    source_id = created.json()["id"]

    ok = client.post(f"/data-sources/{source_id}/test")
    assert ok.status_code == 200, ok.text
    assert ok.json() == {"ok": True}
    assert "s3cret-db-pass" not in ok.text

    missing_dir = tmp_path / "missing" / "nope.db"
    broken = client.post(
        "/data-sources",
        json={"name": "broken-file", "jdbc_url": f"jdbc:sqlite:{missing_dir}"},
    )
    assert broken.status_code == 201, broken.text
    failed = client.post(f"/data-sources/{broken.json()['id']}/test")
    assert failed.status_code == 200, failed.text
    assert failed.json()["ok"] is False
    assert failed.json()["error"]

    other = client.post(
        "/data-sources",
        json={"name": "pg", "jdbc_url": "jdbc:sqlserver://db.example/app", "password": "s3cret-db-pass"},
    )
    assert other.status_code == 201, other.text
    skipped = client.post(f"/data-sources/{other.json()['id']}/test")
    assert skipped.json() == {
        "ok": False,
        "error": 'JDBC subprotocol "sqlserver" is not supported. Choose sqlite, MySQL, PostgreSQL, or Oracle.',
    }
    assert "s3cret-db-pass" not in skipped.text
    assert client.post("/data-sources/999999/test").status_code == 404


def test_host_probe_reports_a_failure_without_the_secret(client):
    password = "s3cret-ssh-pass"
    created = client.post(
        "/hosts",
        json={"name": "closed", "hostname": "127.0.0.1", "port": 1, "username": "root", "password": password},
    )
    assert created.status_code == 201, created.text
    probed = client.post(f"/hosts/{created.json()['id']}/test")
    assert probed.status_code == 200, probed.text
    body = probed.json()
    assert body["ok"] is False
    assert body["error"]
    assert password not in probed.text
    assert "PRIVATE" not in probed.text

    bare = client.post("/hosts", json={"name": "bare", "hostname": "127.0.0.1", "port": 22})
    assert bare.status_code == 201, bare.text
    missing = client.post(f"/hosts/{bare.json()['id']}/test")
    assert missing.json() == {"ok": False, "error": "host has no password or private key"}
    assert client.post("/hosts/999999/test").status_code == 404


def test_viewer_cannot_test_connections(client, tmp_path):
    database = tmp_path / "warehouse.db"
    created = client.post(
        "/data-sources",
        json={"name": "warehouse", "jdbc_url": f"jdbc:sqlite:{database}"},
    )
    source_id = created.json()["id"]
    set_directory(FakeDirectory({"view": ("secret", ["readers"])}))
    assert client.post("/role-mappings", json={"ldap_group": "readers", "role": "viewer"}).status_code == 201
    assert client.post("/login-whitelist", json={"username": "view"}).status_code == 201
    logged_in = client.post("/auth/login", json={"username": "view", "password": "secret"})
    headers = {"Authorization": f"Bearer {logged_in.json()['token']}"}
    assert client.post(f"/data-sources/{source_id}/test", headers=headers).status_code == 403
    assert client.post("/hosts/1/test", headers=headers).status_code == 403
