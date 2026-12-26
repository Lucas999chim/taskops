"""Choose a Python DB-API driver from a data source driver and JDBC URL.

Supported drivers are MySQL (PyMySQL), PostgreSQL (psycopg), and Oracle
(python-oracledb, Thin mode by default or optional Thick mode via
``ORACLE_CLIENT_LIB_DIR``). An empty driver is inferred from the JDBC
subprotocol.

``extra`` keys that each driver applies are documented in
``app.services.connection_extra``. Proxy, proxy jump, JDBC query parameters,
and any other key are stored and not sent to the driver.
"""

from __future__ import annotations

import logging
import ssl
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal
from urllib.parse import unquote, urlparse

import oracledb
import psycopg
import pymysql

from app.config import get_settings
from app.services.connection_extra import sql_connect_timeout, sql_ssl_enabled

logger = logging.getLogger("task_orchestrator.sql_driver")

_oracle_init_lock = threading.Lock()
_ORACLE_THICK_MODE_HINT = (
    "Oracle server version is not supported by python-oracledb in thin mode "
    "(Oracle 11g / <12.1 requires Thick mode). Mount Oracle Instant Client "
    "and set ORACLE_CLIENT_LIB_DIR, then restart the api and worker."
)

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
    """The driver refused the connection. The message does not include a password."""


@dataclass(frozen=True)
class SqlTarget:
    """Connection coordinates parsed from a JDBC URL. No password."""

    driver: str
    host: str | None = None
    port: int | None = None
    database: str | None = None
    service_name: str | None = None
    sid: str | None = None


def normalize_driver_name(value: str | None) -> str | None:
    """Return a canonical driver id, the stripped text, or None when empty."""
    if value is None:
        return None
    stripped = value.strip()
    if stripped == "":
        return None
    return _ALIASES.get(stripped.lower(), stripped)


def validate_saved_driver(driver: str | None, jdbc_url: str | None) -> None:
    """Reject a chosen driver that is unknown, mismatched, or not a usable URL.

    An empty driver is left alone. Connect time infers MySQL, PostgreSQL, or
    Oracle from the URL.
    """
    if driver is None or driver.strip() == "":
        return
    if jdbc_url is None or jdbc_url.strip() == "":
        raise UnsupportedSqlDriver("JDBC URL is required")
    plan_sql_target(driver, jdbc_url)


def plan_sql_target(driver: str | None, jdbc_url: str) -> SqlTarget:
    """Resolve the driver and parse the URL. Does not open a connection."""
    subprotocol, rest = _split_jdbc(jdbc_url)
    chosen = _resolve_driver(driver, subprotocol)
    if chosen == "mysql":
        return _parse_server(chosen, rest, example=_MYSQL_EXAMPLE, require_database=False)
    if chosen == "postgresql":
        return _parse_server(chosen, rest, example=_POSTGRES_EXAMPLE, require_database=True)
    if chosen == "oracle":
        return _parse_oracle(rest)
    raise UnsupportedSqlDriver(unsupported_driver_message(chosen))


def open_network_connection(
    target: SqlTarget,
    *,
    username: str | None,
    password: str | None,
    extra: object,
) -> Any:
    """Open MySQL, PostgreSQL, or Oracle. The password is not stored here."""
    secret = password
    try:
        if target.driver == "mysql":
            return _open_mysql(target, username=username, password=password, extra=extra)
        if target.driver == "postgresql":
            return _open_postgresql(target, username=username, password=password, extra=extra)
        if target.driver == "oracle":
            return _open_oracle(target, username=username, password=password, extra=extra)
        raise UnsupportedSqlDriver(unsupported_driver_message(target.driver))
    except SqlDriverError:
        raise
    except Exception as exc:
        raise SqlConnectError(_safe_connect_message(exc, secret)) from None


def unsupported_driver_message(driver: str) -> str:
    shown = driver.strip() or "empty"
    return f'Driver "{shown}" is not supported. {_CHOICES}'


def unsupported_subprotocol_message(subprotocol: str) -> str:
    return f'JDBC subprotocol "{subprotocol}" is not supported. {_CHOICES}'


def mismatch_message(subprotocol: str, driver: str) -> str:
    label = _LABELS.get(driver, driver)
    return f'JDBC URL subprotocol "{subprotocol}" does not match the {label} driver.'


def _resolve_driver(driver: str | None, subprotocol: str) -> str:
    url_driver = _SUBPROTOCOL.get(subprotocol.lower())
    chosen = normalize_driver_name(driver)
    if driver is not None and driver.strip() != "" and chosen not in _LABELS:
        raise UnsupportedSqlDriver(unsupported_driver_message(driver))
    if chosen is None:
        if url_driver is None:
            raise UnsupportedSqlDriver(unsupported_subprotocol_message(subprotocol))
        return url_driver
    if url_driver != chosen:
        raise UnsupportedSqlDriver(mismatch_message(subprotocol, chosen))
    return chosen


def _split_jdbc(jdbc_url: str) -> tuple[str, str]:
    text = jdbc_url.strip()
    if not text.startswith("jdbc:") or text.count(":") < 2:
        raise UnsupportedSqlDriver("JDBC URL must look like jdbc:<subprotocol>:<address>")
    _scheme, subprotocol, rest = text.split(":", 2)
    if subprotocol == "" or rest == "":
        raise UnsupportedSqlDriver("JDBC URL must look like jdbc:<subprotocol>:<address>")
    return subprotocol, rest


def _parse_server(
    driver: str,
    rest: str,
    *,
    example: str,
    require_database: bool,
) -> SqlTarget:
    label = _LABELS[driver]
    if not rest.startswith("//"):
        raise UnsupportedSqlDriver(f"{label} JDBC URL must look like {example}")
    try:
        parsed = urlparse("tcp:" + rest)
        port = parsed.port
    except ValueError as exc:
        raise UnsupportedSqlDriver(f"{label} JDBC URL must look like {example}") from exc
    host = parsed.hostname
    if host is None or host == "":
        raise UnsupportedSqlDriver(f"{label} JDBC URL must look like {example}")
    if port is None:
        port = _DEFAULT_PORT[driver]
    if port < 1 or port > 65535:
        raise UnsupportedSqlDriver(f"{label} JDBC URL must look like {example}")
    database = unquote(parsed.path[1:]) if parsed.path.startswith("/") else ""
    if "/" in database:
        database = database.split("/", 1)[0]
    if database == "":
        database = None
    if require_database and database is None:
        raise UnsupportedSqlDriver(
            f"{label} JDBC URL must include a database name, for example {example}"
        )
    return SqlTarget(driver=driver, host=host, port=port, database=database)


def _parse_oracle(rest: str) -> SqlTarget:
    marker = "thin:@"
    if not rest.startswith(marker):
        raise UnsupportedSqlDriver(f"Oracle JDBC URL must look like {_ORACLE_EXAMPLE}")
    body = rest[len(marker) :].split("?", 1)[0]
    if body.startswith("//"):
        try:
            parsed = urlparse("tcp:" + body)
            port = parsed.port
        except ValueError as exc:
            raise UnsupportedSqlDriver(f"Oracle JDBC URL must look like {_ORACLE_EXAMPLE}") from exc
        host = parsed.hostname
        service = unquote(parsed.path[1:]) if parsed.path.startswith("/") else ""
        if port is not None and (port < 1 or port > 65535):
            raise UnsupportedSqlDriver(f"Oracle JDBC URL must look like {_ORACLE_EXAMPLE}")
        if host is None or host == "" or service == "" or "/" in service:
            raise UnsupportedSqlDriver(f"Oracle JDBC URL must look like {_ORACLE_EXAMPLE}")
        return SqlTarget(
            driver="oracle",
            host=host,
            port=1521 if port is None else port,
            service_name=service,
        )
    if "/" in body:
        hostport, service = body.split("/", 1)
        host, port = _host_port(hostport, 1521)
        if host is None or service == "":
            raise UnsupportedSqlDriver(f"Oracle JDBC URL must look like {_ORACLE_EXAMPLE}")
        return SqlTarget(driver="oracle", host=host, port=port, service_name=service)
    parts = body.split(":")
    if len(parts) == 3 and parts[0] != "" and parts[1].isdigit() and parts[2] != "":
        port = int(parts[1])
        if 1 <= port <= 65535:
            return SqlTarget(driver="oracle", host=parts[0], port=port, sid=parts[2])
    raise UnsupportedSqlDriver(f"Oracle JDBC URL must look like {_ORACLE_EXAMPLE}")


def _host_port(hostport: str, default_port: int) -> tuple[str | None, int]:
    if hostport.startswith("["):
        bracket, sep, port_text = hostport.partition("]")
        host = bracket[1:] if sep else ""
        if host == "":
            return None, default_port
        if port_text == "":
            return host, default_port
        if not port_text.startswith(":") or not port_text[1:].isdigit():
            return None, default_port
        port = int(port_text[1:])
        if port < 1 or port > 65535:
            return None, default_port
        return host, port
    host, sep, port_text = hostport.rpartition(":")
    if sep == "":
        return hostport or None, default_port
    if not port_text.isdigit():
        return None, default_port
    port = int(port_text)
    if host == "" or port < 1 or port > 65535:
        return None, default_port
    return host, port


def _open_mysql(
    target: SqlTarget,
    *,
    username: str | None,
    password: str | None,
    extra: object,
) -> Any:
    # proxy and proxy_jump stay in extra. PyMySQL has no proxy argument.
    kwargs: dict[str, Any] = {
        "host": target.host,
        "port": target.port,
        "connect_timeout": sql_connect_timeout(extra),
    }
    if target.database is not None:
        kwargs["database"] = target.database
    if username is not None:
        kwargs["user"] = username
    if password is not None:
        kwargs["password"] = password
    _apply_mysql_ssl(kwargs, sql_ssl_enabled(extra))
    return pymysql.connect(**kwargs)


def _apply_mysql_ssl(kwargs: dict[str, Any], enabled: bool | None) -> None:
    # True requires TLS and does not verify a certificate. An empty dict is
    # ignored by PyMySQL, so verify_mode is set explicitly. False disables TLS.
    # None leaves preferred mode. Certificate paths in extra are stored only.
    if enabled is True:
        kwargs["ssl"] = {"verify_mode": False}
    elif enabled is False:
        kwargs["ssl_disabled"] = True


def _open_postgresql(
    target: SqlTarget,
    *,
    username: str | None,
    password: str | None,
    extra: object,
) -> Any:
    # proxy and proxy_jump stay in extra. libpq is not given a proxy URL.
    # connect_timeout below 2 seconds is raised to 2 by psycopg.
    kwargs: dict[str, Any] = {
        "host": target.host,
        "port": target.port,
        "dbname": target.database,
        "connect_timeout": sql_connect_timeout(extra),
    }
    if username is not None:
        kwargs["user"] = username
    if password is not None:
        kwargs["password"] = password
    enabled = sql_ssl_enabled(extra)
    if enabled is True:
        kwargs["sslmode"] = "require"
    elif enabled is False:
        kwargs["sslmode"] = "disable"
    return psycopg.connect(**kwargs)


def get_oracle_driver_mode() -> Literal["thin", "thick"]:
    """Return the active python-oracledb mode without initializing Thick mode."""
    return "thin" if oracledb.is_thin_mode() else "thick"


def _is_already_initialized_error(exc: BaseException) -> bool:
    return "DPY-2017" in str(exc)


def _is_thin_unsupported_server_error(exc: BaseException) -> bool:
    return "DPY-3010" in str(exc)


def init_oracle_thick_mode_if_configured(
    settings: Any | None = None,
) -> Literal["thin", "thick"]:
    """Idempotently initialize python-oracledb Thick mode when configured.

    When ``ORACLE_CLIENT_LIB_DIR`` is empty or whitespace, Thin mode is kept.
    Safe to call at API startup, worker startup, and lazily before opening an
    Oracle connection.
    """
    cfg = get_settings() if settings is None else settings
    lib_dir = str(getattr(cfg, "oracle_client_lib_dir", "") or "").strip()
    config_dir = str(getattr(cfg, "oracle_client_config_dir", "") or "").strip()
    if not lib_dir:
        return get_oracle_driver_mode()

    with _oracle_init_lock:
        if not oracledb.is_thin_mode():
            return "thick"
        if not Path(lib_dir).is_dir():
            message = (
                f"Oracle Instant Client directory not found: {lib_dir}. "
                "Verify ORACLE_CLIENT_LIB_DIR points to a mounted Instant Client directory."
            )
            logger.error(message)
            raise SqlDriverError(message)
        if config_dir and not Path(config_dir).is_dir():
            message = (
                f"Oracle client config directory not found: {config_dir}. "
                "Verify ORACLE_CLIENT_CONFIG_DIR points to a mounted directory."
            )
            logger.error(message)
            raise SqlDriverError(message)
        try:
            oracledb.init_oracle_client(
                lib_dir=lib_dir,
                config_dir=config_dir or None,
            )
        except Exception as exc:
            if _is_already_initialized_error(exc) or not oracledb.is_thin_mode():
                return "thick"
            safe_detail = _safe_init_message(exc)
            message = (
                f"Failed to initialize Oracle Thick mode from {lib_dir}: {safe_detail}. "
                "Verify Instant Client matches container architecture and libaio1 is installed."
            )
            logger.error(message)
            raise SqlDriverError(message) from None
        logger.info(
            "Oracle Thick mode enabled (lib_dir=%s%s)",
            lib_dir,
            f", config_dir={config_dir}" if config_dir else "",
        )
        return "thick"


def _open_oracle(
    target: SqlTarget,
    *,
    username: str | None,
    password: str | None,
    extra: object,
) -> Any:
    # proxy, proxy_jump, and wallet paths stay in extra. The stored proxy
    # string is not oracledb ``https_proxy``. Thick mode must not receive
    # ``ssl_context`` (Thin-only, raises DPY-3001); it uses ConnectParams
    # with protocol="tcps" instead.
    mode = init_oracle_thick_mode_if_configured()
    timeout = float(sql_connect_timeout(extra))
    ssl_enabled = sql_ssl_enabled(extra) is True
    if mode == "thick":
        params_kwargs: dict[str, Any] = {
            "host": target.host,
            "port": target.port,
            "tcp_connect_timeout": timeout,
        }
        if target.service_name is not None:
            params_kwargs["service_name"] = target.service_name
        if target.sid is not None:
            params_kwargs["sid"] = target.sid
        if ssl_enabled:
            params_kwargs["protocol"] = "tcps"
        connect_kwargs: dict[str, Any] = {
            "params": oracledb.ConnectParams(**params_kwargs),
        }
        if username is not None:
            connect_kwargs["user"] = username
        if password is not None:
            connect_kwargs["password"] = password
        return oracledb.connect(**connect_kwargs)

    kwargs: dict[str, Any] = {
        "host": target.host,
        "port": target.port,
        "tcp_connect_timeout": timeout,
    }
    if target.service_name is not None:
        kwargs["service_name"] = target.service_name
    if target.sid is not None:
        kwargs["sid"] = target.sid
    if username is not None:
        kwargs["user"] = username
    if password is not None:
        kwargs["password"] = password
    if ssl_enabled:
        kwargs["ssl_context"] = ssl.create_default_context()
    return oracledb.connect(**kwargs)


def sql_dialect(connection: object) -> str:
    """Canonical driver name for a live DB-API connection.

    DB-API connections do not expose a portable dialect attribute, so the
    driver package is read from the connection class. A test double may carry
    a canonical ``dialect`` or ``driver`` attribute instead.
    """
    module = type(connection).__module__
    if module.startswith("pymysql"):
        return "mysql"
    if module.startswith("psycopg"):
        return "postgresql"
    if module.startswith("oracledb"):
        return "oracle"
    for attribute in ("dialect", "driver"):
        value = getattr(connection, attribute, None)
        if isinstance(value, str):
            normalized = normalize_driver_name(value)
            if normalized in _LABELS:
                return normalized
    # Unknown test doubles use the common PostgreSQL quoting/placeholder form.
    return "postgresql"


def quote_sql_identifier(
    connection: object, identifier: str, *, qualified: bool = False
) -> str:
    """Quote one validated identifier, or a validated ``schema.table`` name.

    Callers validate identifiers before calling this helper. Escaping the
    quote character here is still deliberate defense in depth for reuse.
    """
    quote = "`" if sql_dialect(connection) == "mysql" else '"'
    parts = identifier.split(".") if qualified else [identifier]
    return ".".join(f"{quote}{part.replace(quote, quote * 2)}{quote}" for part in parts)


def insert_placeholders(connection: object, count: int) -> str:
    """Parameter placeholders for one INSERT row on the connection dialect."""
    if count < 1:
        raise ValueError("at least one column is required")
    if sql_dialect(connection) == "oracle":
        return ", ".join(f":{index}" for index in range(1, count + 1))
    return ", ".join(["%s"] * count)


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


def _sanitize_error_text(exc: BaseException, secret: str | None) -> str:
    text = str(exc).strip() or exc.__class__.__name__
    if secret:
        text = text.replace(secret, "***")
    line = text.splitlines()[0].strip()
    if line == "" or "PRIVATE KEY" in line or "BEGIN " in line or len(line) > 240:
        return "connection failed"
    return line


def _safe_init_message(exc: BaseException) -> str:
    """Sanitize Thick-mode init errors without applying the Thin-mode DPY-3010 hint."""
    return _sanitize_error_text(exc, None)


def _safe_connect_message(exc: BaseException, secret: str | None) -> str:
    if _is_thin_unsupported_server_error(exc) and get_oracle_driver_mode() == "thin":
        return f"DPY-3010: {_ORACLE_THICK_MODE_HINT}"
    return _sanitize_error_text(exc, secret)
