"""Choose a Python DB-API driver from a data source driver and JDBC URL.

Supported drivers are MySQL (PyMySQL), PostgreSQL (psycopg), and Oracle
(python-oracledb, thin mode). An empty driver is inferred from the JDBC
subprotocol.

``extra`` keys that each driver applies are documented in
``app.services.connection_extra``. Proxy, proxy jump, JDBC query parameters,
and any other key are stored and not sent to the driver.
"""

from __future__ import annotations

import ssl
from dataclasses import dataclass
from typing import Any
from urllib.parse import unquote, urlparse

import oracledb
import psycopg
import pymysql

from app.services.connection_extra import sql_connect_timeout, sql_ssl_enabled

_CHOICES = "Choose MySQL, PostgreSQL, or Oracle."
_MYSQL_EXAMPLE = "jdbc:mysql://host[:port]/database"
_POSTGRES_EXAMPLE = "jdbc:postgresql://host[:port]/database"
_ORACLE_EXAMPLE = (
    "jdbc:oracle:thin:@host:port:sid or jdbc:oracle:thin:@//host:port/service"
)

_ALIASES = {
    "mysql": "mysql",
    "pymysql": "mysql",
    "com.mysql.cj.jdbc.driver": "mysql",
    "com.mysql.jdbc.driver": "mysql",
    "postgresql": "postgresql",
    "postgres": "postgresql",
    "psycopg": "postgresql",
    "org.postgresql.driver": "postgresql",
    "oracle": "oracle",
    "oracledb": "oracle",
    "oracle.jdbc.oracledriver": "oracle",
    "oracle.jdbc.driver.oracledriver": "oracle",
}

_SUBPROTOCOL = {
    "mysql": "mysql",
    "postgresql": "postgresql",
    "postgres": "postgresql",
    "oracle": "oracle",
}

_LABELS = {
    "mysql": "MySQL",
    "postgresql": "PostgreSQL",
    "oracle": "Oracle",
}

_DEFAULT_PORT = {"mysql": 3306, "postgresql": 5432, "oracle": 1521}


class SqlDriverError(Exception):
    """The driver, URL, or pair cannot be opened. The message is safe to show."""


class UnsupportedSqlDriver(SqlDriverError):
    """The driver or JDBC subprotocol is not one of the supported choices."""


class SqlConnectError(SqlDriverError):
    """The driver refused the connection. T…ne,
    extra: object,
) -> Any:
    # proxy, proxy_jump, and wallet paths stay in extra. The stored proxy
    # string is not oracledb ``https_proxy``. Thin mode gets a host, port,
    # service or SID, and an optional default TLS context.
    kwargs: dict[str, Any] = {
        "host": target.host,
        "port": target.port,
        "tcp_connect_timeout": float(sql_connect_timeout(extra)),
    }
    if target.service_name is not None:
        kwargs["service_name"] = target.service_name
    if target.sid is not None:
        kwargs["sid"] = target.sid
    if username is not None:
        kwargs["user"] = username
    if password is not None:
        kwargs["password"] = password
    if sql_ssl_enabled(extra) is True:
        kwargs["ssl_context"] = ssl.create_default_context()
    return oracledb.connect(**kwargs)


def apply_statement_timeout(
    connection: object, cursor: object, timeout_seconds: float | None
) -> bool:
    if timeout_seconds is None:
        # Unbounded mode: leave the driver's own default in place.
        return False
    milliseconds = int(timeout_seconds * 1000)
    if milliseconds < 1:
        milliseconds = 1
    if milliseconds > 2_147_483_647:
        milliseconds = 2_147_483_647
    module = type(connection).__module__
    try:
        if module.startswith("pymysql"):
            cursor.execute(f"SET SESSION max_execution_time = {milliseconds}")
            return True
        if module.startswith("psycopg"):
            cursor.execute("SELECT set_config('statement_timeout', %s, false)", (str(milliseconds),))
            return True
        if module.startswith("oracledb"):
            connection.call_timeout = milliseconds
            return True
    except Exception:
        return False
    return True


def _safe_connect_message(exc: BaseException, secret: str | None) -> str:
    text = str(exc).strip() or exc.__class__.__name__
    if secret:
        text = text.replace(secret, "***")
    line = text.splitlines()[0].strip()
   …