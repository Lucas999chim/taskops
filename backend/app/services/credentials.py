"""Open a SQL connection from a DataSource row.

The plaintext password exists only inside this module, long enough to open
the connection. Callers receive a DB-API connection and never see the secret.
Operators must not read ``DataSource`` credential columns.
"""

from __future__ import annotations

import sqlite3

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.data_source import DataSource
from app.services.secrets import decrypt_secret


class DataSourceNotFound(Exception):
    def __init__(self, ref: str) -> None:
        self.ref = ref
        super().__init__("data source not found")


class UnsupportedSqlDriver(Exception):
    """This slice executes sqlite JDBC URLs only."""


def open_sql_connection(session: Session, ref: str | int) -> sqlite3.Connection:
    """Decrypt the DataSource password and return an open sqlite connection.

    The password is not returned. SQLite file URLs in this slice do not send
    the password to the driver; it is decrypted here and then dropped so the
    credential path stays in the backend.
    """
    row = _load(session, ref)
    if row is None or not row.jdbc_url:
        raise DataSourceNotFound(str(ref))
    # Decrypted here and discarded. sqlite3 has no password argument; operators
    # receive only the connection this function returns.
    if row.password_ciphertext:
        decrypt_secret(row.password_ciphertext)
    return sqlite3.connect(_sqlite_target(row.jdbc_url), timeout=30)


def _load(session: Session, ref: str | int) -> DataSource | None:
    if isinstance(ref, int) or (isinstance(ref, str) and ref.isdigit()):
        by_id = session.get(DataSource, int(ref))
        if by_id is not None:
            return by_id
    name = str(ref)
    return session.scalar(select(DataSource).where(DataSource.name == name).limit(1))


def _sqlite_target(jdbc_url: str) -> str:
    if jdbc_url.startswith("jdbc:sqlite:"):
        target = jdbc_url[len("jdbc:sqlite:") :]
    elif jdbc_url.startswith("sqlite:///"):
        target = jdbc_url[len("sqlite:///") :]
    else:
        raise UnsupportedSqlDriver
    if target == "":
        raise UnsupportedSqlDriver
    return target
