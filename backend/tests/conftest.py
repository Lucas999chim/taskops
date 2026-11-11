from __future__ import annotations

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from app.config import get_settings

_TEST_CREDENTIAL_KEY = Fernet.generate_key().decode()


@pytest.fixture(autouse=True)
def operator_limits(tmp_path, monkeypatch):
    monkeypatch.setenv("OPERATOR_WORKDIR_ROOT", str(tmp_path / "work"))
    # RLIMIT_NPROC counts every thread of this uid, and a developer machine
    # already runs more than the default 64, so bash could not fork at all.
    monkeypatch.setenv("OPERATOR_RLIMIT_NPROC", "4096")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'test.db'}")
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
    with TestClient(app) as test_client:
        logged_in = test_client.post(
            "/auth/login",
            json={"username": "local-admin", "password": "test-password"},
        )
        assert logged_in.status_code == 200, logged_in.text
        test_client.headers["Authorization"] = f"Bearer {logged_in.json()['token']}"
        yield test_client
    set_directory(None)
    reset_engine()
    get_settings.cache_clear()
    _key_material.cache_clear()
