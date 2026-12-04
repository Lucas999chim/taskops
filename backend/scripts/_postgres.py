"""Ephemeral PostgreSQL helpers for the manual exercise scripts.

The scripts need a real PostgreSQL 16 server. By default they use the test
server from ``docker-compose.live-sql.yml``. Set ``EXERCISE_DATABASE_URL`` to
point them at another PostgreSQL database.
"""

from __future__ import annotations

import atexit
import os
import uuid

import psycopg
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url

DEFAULT_URL = (
    "postgresql+psycopg://orchestrator:live-sql-secret@127.0.0.1:5432/orchestrator"
)


def base_url() -> str:
    return (
        os.environ.get("EXERCISE_DATABASE_URL")
        or os.environ.get("TEST_POSTGRES_URL")
        or DEFAULT_URL
    )


def use_isolated_schema() -> str:
    """Create a schema for one script run and point DATABASE_URL at it."""
    base = base_url()
    schema = f"exercise_{uuid.uuid4().hex[:10]}"
    admin = create_engine(base, isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))

    def cleanup() -> None:
        with admin.connect() as connection:
            connection.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
        admin.dispose()

    atexit.register(cleanup)
    separator = "&" if "?" in base else "?"
    url = f"{base}{separator}options=-csearch_path%3D{schema}"
    os.environ["DATABASE_URL"] = url
    return url


class ExternalDatabase:
    """A disposable PostgreSQL database used as an external data source."""

    def __init__(self) -> None:
        base = make_url(base_url()).set(drivername="postgresql")
        self.host = base.host or "127.0.0.1"
        self.port = base.port or 5432
        self.username = base.username or "orchestrator"
        self.password = base.password or ""
        self.name = f"exercise_source_{uuid.uuid4().hex[:10]}"
        self._maintenance = base.database or "postgres"
        self._admin = psycopg.connect(
            host=self.host,
            port=self.port,
            dbname=self._maintenance,
            user=self.username,
            password=self.password,
            autocommit=True,
        )
        self._admin.execute(f'CREATE DATABASE "{self.name}"')
        atexit.register(self.close)

    @property
    def jdbc_url(self) -> str:
        return f"jdbc:postgresql://{self.host}:{self.port}/{self.name}"

    def connect(self) -> psycopg.Connection:
        return psycopg.connect(
            host=self.host,
            port=self.port,
            dbname=self.name,
            user=self.username,
            password=self.password,
        )

    def close(self) -> None:
        if self._admin.closed:
            return
        self._admin.execute(f'DROP DATABASE IF EXISTS "{self.name}" WITH (FORCE)')
        self._admin.close()
