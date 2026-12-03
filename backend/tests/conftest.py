from __future__ import annotations

import os
import uuid

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from app.config import get_settings

_TEST_CREDENTIAL_KEY = Fernet.generate_key().decode()


@pytest.fixture(autouse=True)
def operator_limits(tmp_path, monkeypatch):
    monkeypatch.setenv("OPERATOR_WORKDIR_ROOT", str(tmp_path / "work"))
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def _postgres_url_with_schema(base_url: str, schema: str) -> str:
    separator = "&" if "?" in base_url else "?"
    return f"{base_url}{separator}options=-csearch_path%3D{schema}"


def _create_schema(base_url: str, schema: str) -> None:
    engine = create_engine(base_url, isolation_level="AUTOCOMMIT")
    try:
        with engine.connect() as connection:
            connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    finally:
        engine.dispose()


def _drop_schema(base_url: str, schema: str) -> None:
    engine = create_engine(base_url, isolation_level="AUTOCOMMIT")
    try:
        with engine.connect() as connection:
            connection.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
    finally:
        engine.dispose()


@pytest.fixture()
def client(tmp_path, monkeypatch):
    # TEST_POSTGRES_URL runs the same suite against a real PostgreSQL server.
    # Each test gets its own schema so tests stay isolated and can run in any
    # order; without it the suite keeps using a temporary SQLite file.
    postgres_base = os.environ.get("TEST_POSTGRES_URL", "").strip()
    postgres_schema: str | None = None
    if postgres_base:
        postgres_schema = f"t_{uuid.uuid4().hex[:12]}"
        _create_schema(postgres_base, postgres_schema)
        database_url = _postgres_url_with_schema(postgres_base, postgres_schema)
    else:
        database_url = f"sqlite:///{tmp_path / 'test.db'}"
    monkeypatch.setenv("DATABASE_URL", database_url)
    monkeypatch.setenv("LOG_DIR", str(tmp_path / "logs"))
    monkeypatch.setenv("CREDENTIAL_KEY", _TEST_CREDENTIAL_KEY)
    monkeypatch.setenv("LOCAL_ADMIN_USERNAME", "local-admin")
    monkeypatch.setenv("LOCAL_ADMIN_PASSWORD", "test-password")
    monkeypatch.setenv("SECRET_KEY", "test-secret")
    monkeypatch.setenv("LDAP_URL", "")
    from app.config import get_settings
    from app.database import reset_engine
    from app.main import app
    from app.services.secrets import _key_material

    _key_material.cache_clear()
    get_settings.cache_clear()
    reset_engine()
    from app.services.ldap_auth import set_directory

    set_directory(None)
    try:
        with TestClient(app) as test_client:
            logged_in = test_client.post(
                "/auth/login",
                json={"username": "local-admin", "password": "test-password"},
            )
            assert logged_in.status_code == 200, logged_in.text
            test_client.headers["Authorization"] = f"Bearer {logged_in.json()['token']}"
            yield test_client
        set_directory(None)
    finally:
        set_directory(None)
        reset_engine()
        get_settings.cache_clear()
        _key_material.cache_clear()
        if postgres_schema is not None:
            _drop_schema(postgres_base, postgres_schema)
