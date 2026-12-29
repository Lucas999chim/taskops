from __future__ import annotations

import os
import shutil
import subprocess
import uuid
from pathlib import Path

import psycopg
import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url

from app.config import get_settings

_TEST_CREDENTIAL_KEY = Fernet.generate_key().decode()


@pytest.fixture(scope="session", autouse=True)
def artifact_trace_library(tmp_path_factory):
    """Build the native run-artifact tracer when the environment has no build."""
    if os.environ.get("TASKOPS_RUNATTR_LIB"):
        yield
        return
    source = Path(__file__).resolve().parents[1] / "native" / "taskops_runattr.c"
    compiler = shutil.which("cc") or shutil.which("gcc")
    if compiler is None or not source.is_file():
        yield
        return
    target = tmp_path_factory.mktemp("runattr") / "libtaskops_runattr.so"
    subprocess.run(
        [
            compiler,
            "-shared",
            "-fPIC",
            "-O2",
            "-o",
            str(target),
            str(source),
            "-ldl",
        ],
        check=True,
    )
    previous = os.environ.get("TASKOPS_RUNATTR_LIB")
    os.environ["TASKOPS_RUNATTR_LIB"] = str(target)
    try:
        yield
    finally:
        if previous is None:
            os.environ.pop("TASKOPS_RUNATTR_LIB", None)
        else:
            os.environ["TASKOPS_RUNATTR_LIB"] = previous


@pytest.fixture()
def sequential_executor_for_legacy_tests(monkeypatch):
    """Opt-in pin to the legacy sequential executor.

    The product default is ``NODE_LEVEL_CONCURRENCY=1``. Most of the suite runs
    on that default; only a test that drives the legacy queue directly
    (``claim_next_job`` / ``execute_claimed_run`` on a formal run) requests this
    fixture so its run snapshots ``node_mode=False``. Node-mode tests keep
    setting ``NODE_LEVEL_CONCURRENCY=1`` through their own fixtures.
    """
    monkeypatch.setenv("NODE_LEVEL_CONCURRENCY", "0")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture(autouse=True)
def fresh_run_directory_sweep(monkeypatch):
    """Each test starts like a fresh worker, so its first poll sweeps once."""
    from app import worker

    monkeypatch.setattr(worker, "_run_directory_sweep_at", 0.0)
    yield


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


class ExternalPostgres:
    """A disposable PostgreSQL database used as a real external data source."""

    def __init__(self, prefix: str = "ext") -> None:
        base = make_url(_require_postgres()).set(drivername="postgresql")
        self._host = base.host or "127.0.0.1"
        self._port = base.port or 5432
        self._user = base.username or "orchestrator"
        self._password = base.password or ""
        self.username = self._user
        self.password = self._password
        self.name = f"{prefix}_{uuid.uuid4().hex[:12]}"
        self._admin = psycopg.connect(
            host=self._host,
            port=self._port,
            dbname=base.database or "postgres",
            user=self._user,
            password=self._password,
            autocommit=True,
        )
        self._admin.execute(f'CREATE DATABASE "{self.name}"')

    @property
    def jdbc_url(self) -> str:
        return f"jdbc:postgresql://{self._host}:{self._port}/{self.name}"

    def connect(self) -> psycopg.Connection:
        return psycopg.connect(
            host=self._host,
            port=self._port,
            dbname=self.name,
            user=self._user,
            password=self._password,
        )

    def execute(self, statement: str, params: object | None = None) -> None:
        with self.connect() as connection:
            connection.execute(statement, params)
            connection.commit()

    def fetchone(self, statement: str):
        with self.connect() as connection:
            return connection.execute(statement).fetchone()

    def table_names(self) -> set[str]:
        with self.connect() as connection:
            rows = connection.execute(
                "SELECT table_name FROM information_schema.tables "
                "WHERE table_schema = 'public'"
            ).fetchall()
        return {row[0] for row in rows}

    def close(self) -> None:
        self._admin.execute(f'DROP DATABASE IF EXISTS "{self.name}" WITH (FORCE)')
        self._admin.close()


def _require_postgres() -> str:
    base = os.environ.get("TEST_POSTGRES_URL", "").strip()
    if not base:
        pytest.fail(
            "TEST_POSTGRES_URL is required; SQLite support was removed. "
            "Example: postgresql+psycopg://orchestrator:live-sql-secret@127.0.0.1:5432/orchestrator"
        )
    return base


@pytest.fixture()
def pg_target():
    target = ExternalPostgres()
    try:
        yield target
    finally:
        target.close()


@pytest.fixture()
def pg_schema_engine():
    from sqlalchemy import create_engine

    base = _require_postgres()
    schema = f"t_{uuid.uuid4().hex[:12]}"
    _create_schema(base, schema)
    engine = create_engine(_postgres_url_with_schema(base, schema))
    try:
        yield engine
    finally:
        engine.dispose()
        _drop_schema(base, schema)


@pytest.fixture()
def client(tmp_path, monkeypatch):
    # The suite needs a real PostgreSQL 16 server. Each test gets its own
    # schema so tests stay isolated and can run in any order.
    postgres_base = _require_postgres()
    postgres_schema = f"t_{uuid.uuid4().hex[:12]}"
    _create_schema(postgres_base, postgres_schema)
    database_url = _postgres_url_with_schema(postgres_base, postgres_schema)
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
