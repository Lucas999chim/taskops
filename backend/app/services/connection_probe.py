"""Connectivity checks for a stored data source, host, HTTP connection, or SMTP connection.

The response is ok plus a short error. Passwords and private keys are not
included. MySQL, PostgreSQL, and Oracle are opened. Any other driver returns a
clear error and does not open a connection.
"""

from __future__ import annotations

import os
import signal
import subprocess
import tempfile
from collections.abc import Iterable

from sqlalchemy.orm import Session

from app.models.data_source import DataSource
from app.models.host import Host
from app.models.http_connection import HttpConnection
from app.models.smtp_connection import SmtpConnection
from app.services.connection_extra import probe_command_timeout, ssh_connect_timeout
from app.services.credentials import (
    CredentialError,
    HostCredentialMissing,
    HttpAuthIncomplete,
    SmtpAuthIncomplete,
    SmtpConnectionNotFound,
    open_http,
    open_http_values,
    open_smtp,
    open_smtp_values,
    open_sql_connection,
    open_sql_connection_values,
    open_ssh_launch,
    open_ssh_launch_values,
)
from app.services.mail_address import MailboxInvalid
from app.services.smtp_session import SmtpDeliveryError, SmtpHostInvalid
from app.services.http_call import HttpBaseInvalid, HttpCallError
from app.services.operators.process_group import Budget
from app.services.sql_driver import SqlDriverError


class ProbeTargetMissing(Exception):
    def __init__(self, detail: str) -> None:
        self.detail = detail
        super().__init__(detail)


def probe_data_source(
    session: Session,
    source_id: int,
    *,
    row: DataSource | None = None,
) -> dict:
    if row is None:
        row = session.get(DataSource, source_id)
    if row is None:
        raise ProbeTargetMissing("data source not found")
    if not row.jdbc_url:
        return {"ok": False, "error": "JDBC URL is required"}
    try:
        connection = open_sql_connection(session, source_id)
    except SqlDriverError as exc:
        return {"ok": False, "error": str(exc)}
    except Exception as exc:
        return {"ok": False, "error": public_error(exc)}
    try:
        cursor = connection.cursor()
        try:
            cursor.execute("SELECT 1")
            fetchone = getattr(cursor, "fetchone", None)
            if callable(fetchone):
                fetchone()
            else:
                cursor.fetchmany(1)
        finally:
            cursor.close()
    except Exception as exc:
        return {"ok": False, "error": public_error(exc)}
    finally:
        connection.close()
    return {"ok": True}


def probe_data_source_draft(
    *,
    driver: str | None,
    jdbc_url: str | None,
    username: str | None,
    password: str | None,
    extra: object,
) -> dict:
    if not jdbc_url:
        return {"ok": False, "error": "JDBC URL is required"}
    try:
        connection = open_sql_connection_values(
            driver=driver,
            jdbc_url=jdbc_url,
            username=username,
            password=password,
            extra=extra,
        )
    except SqlDriverError as exc:
        return {"ok": False, "error": _redact(str(exc), password)}
    except Exception as exc:
        return {"ok": False, "error": public_error(exc, password)}
    try:
        cursor = connection.cursor()
        try:
            cursor.execute("SELECT 1")
            fetchone = getattr(cursor, "fetchone", None)
            if callable(fetchone):
                fetchone()
            else:
                cursor.fetchmany(1)
        finally:
            cursor.close()
    except Exception as exc:
        return {"ok": False, "error": public_error(exc, password)}
    finally:
        connection.close()
    return {"ok": True}


def probe_host(
    session: Session,
    host_id: int,
    *,
    row: Host | None = None,
) -> dict:
    if row is None:
        row = session.get(Host, host_id)
    if row is None:
        raise ProbeTargetMissing("host not found")
    connect_timeout = ssh_connect_timeout(row.extra, probe=True)
    redacted_secrets = _host_row_secrets(row)
    try:
        launch = open_ssh_launch(session, host_id, probe=True)
    except HostCredentialMissing:
        return {"ok": False, "error": "host has no password or private key"}
    except Exception as exc:
        return {"ok": False, "error": public_error(exc, redacted_secrets)}
    return _run_ssh_probe(launch, connect_timeout, redacted_secrets)


def probe_host_draft(
    *,
    hostname: str,
    port: int,
    username: str | None,
    private_key: str | None,
    password: str | None,
    extra: object,
) -> dict:
    connect_timeout = ssh_connect_timeout(extra, probe=True)
    redacted_secrets = _host_secrets(password, private_key)
    try:
        launch = open_ssh_launch_values(
            hostname=hostname,
            port=port,
            username=username,
            private_key=private_key,
            password=password,
            extra=extra,
            probe=True,
        )
    except HostCredentialMissing:
        return {"ok": False, "error": "host has no password or private key"}
    except Exception as exc:
        return {"ok": False, "error": public_error(exc, redacted_secrets)}
    return _run_ssh_probe(launch, connect_timeout, redacted_secrets)


def _run_ssh_probe(
    launch,
    connect_timeout: int,
    secret: str | Iterable[str | None] | None = None,
) -> dict:
    stdout = tempfile.TemporaryFile()
    command_timeout = probe_command_timeout(connect_timeout)
    try:
        try:
            process = launch.start("true", stdout, Budget.start(command_timeout))
        except FileNotFoundError:
            return {"ok": False, "error": "ssh is not available"}
        try:
            code = process.wait(timeout=command_timeout)
        except subprocess.TimeoutExpired:
            _stop(process)
            return {"ok": False, "error": "connection timed out"}
        stdout.seek(0)
        output = stdout.read().decode("utf-8", errors="replace")
    finally:
        stdout.close()
        launch.close()
    if code != 0:
        return {"ok": False, "error": public_text(output, secret) or "ssh connection failed"}
    return {"ok": True}


def probe_http(
    session: Session,
    connection_id: int,
    *,
    row: HttpConnection | None = None,
) -> dict:
    if row is None:
        row = session.get(HttpConnection, connection_id)
    if row is None:
        raise ProbeTargetMissing("http connection not found")
    try:
        call = open_http(session, connection_id)
    except HttpAuthIncomplete:
        return {"ok": False, "error": "username requires a password"}
    except CredentialError:
        return {"ok": False, "error": "credential decrypt failed"}
    except HttpBaseInvalid as exc:
        return {"ok": False, "error": exc.reason}
    except Exception as exc:
        return {"ok": False, "error": public_error(exc)}
    return _run_http_probe(call)


def probe_http_draft(
    *,
    base_url: str,
    username: str | None,
    password: str | None,
) -> dict:
    try:
        call = open_http_values(
            base_url=base_url,
            username=username,
            password=password,
        )
    except HttpAuthIncomplete:
        return {"ok": False, "error": "username requires a password"}
    except CredentialError:
        return {"ok": False, "error": "credential decrypt failed"}
    except HttpBaseInvalid as exc:
        return {"ok": False, "error": exc.reason}
    except Exception as exc:
        return {"ok": False, "error": public_error(exc, password)}
    return _run_http_probe(call, password)


def _run_http_probe(call, secret: str | None = None) -> dict:
    try:
        call.probe()
    except HttpCallError as exc:
        return {"ok": False, "error": _redact(exc.reason, secret)}
    except Exception as exc:
        return {"ok": False, "error": public_error(exc, secret)}
    finally:
        call.close()
    return {"ok": True}


def probe_smtp(
    session: Session,
    connection_id: int,
    *,
    row: SmtpConnection | None = None,
) -> dict:
    if row is None:
        row = session.get(SmtpConnection, connection_id)
    if row is None:
        raise ProbeTargetMissing("smtp connection not found")
    try:
        client = open_smtp(session, connection_id)
    except SmtpAuthIncomplete:
        return {"ok": False, "error": "username requires a password"}
    except SmtpConnectionNotFound:
        return {"ok": False, "error": "smtp connection not found"}
    except SmtpHostInvalid as exc:
        return {"ok": False, "error": exc.reason}
    except MailboxInvalid as exc:
        return {"ok": False, "error": exc.reason}
    except CredentialError:
        return {"ok": False, "error": "credential decrypt failed"}
    except SmtpDeliveryError as exc:
        return {"ok": False, "error": exc.reason}
    except Exception as exc:
        return {"ok": False, "error": public_error(exc)}
    return _quit_smtp_probe(client)


def probe_smtp_draft(
    *,
    host: str,
    port: int,
    security: str,
    username: str | None,
    password: str | None,
    from_address: str,
) -> dict:
    try:
        client = open_smtp_values(
            host=host,
            port=port,
            security=security,
            username=username,
            password=password,
            from_address=from_address,
        )
    except SmtpAuthIncomplete:
        return {"ok": False, "error": "username requires a password"}
    except SmtpHostInvalid as exc:
        return {"ok": False, "error": exc.reason}
    except MailboxInvalid as exc:
        return {"ok": False, "error": exc.reason}
    except CredentialError:
        return {"ok": False, "error": "credential decrypt failed"}
    except SmtpDeliveryError as exc:
        return {"ok": False, "error": _redact(exc.reason, password)}
    except Exception as exc:
        return {"ok": False, "error": public_error(exc, password)}
    return _quit_smtp_probe(client, password)


def _quit_smtp_probe(client, secret: str | None = None) -> dict:
    try:
        client.quit()
    except SmtpDeliveryError as exc:
        return {"ok": False, "error": _redact(exc.reason, secret)}
    except Exception as exc:
        return {"ok": False, "error": public_error(exc, secret)}
    return {"ok": True}


def _host_row_secrets(row: Host) -> tuple[str, ...]:
    from app.services.secrets import decrypt_secret

    private_key: str | None = None
    password: str | None = None
    if row.private_key_ciphertext:
        try:
            private_key = decrypt_secret(row.private_key_ciphertext)
        except CredentialError:
            private_key = None
    if row.password_ciphertext:
        try:
            password = decrypt_secret(row.password_ciphertext)
        except CredentialError:
            password = None
    return _host_secrets(password, private_key)


def _host_secrets(password: str | None, private_key: str | None) -> tuple[str, ...]:
    values: set[str] = set()
    if password:
        values.add(password)
    if private_key:
        values.add(private_key)
        stripped_key = private_key.strip()
        if stripped_key:
            values.add(stripped_key)
        for line in private_key.splitlines():
            stripped = line.strip()
            if stripped and len(stripped) >= 4:
                values.add(stripped)
    return tuple(sorted(values, key=len, reverse=True))


def _redact(
    value: str, secret: str | Iterable[str | None] | None = None
) -> str:
    if not secret:
        return value
    if isinstance(secret, str):
        return value.replace(secret, "***")
    items = sorted(
        {item for item in secret if item},
        key=len,
        reverse=True,
    )
    for item in items:
        value = value.replace(item, "***")
    return value


def public_error(
    exc: BaseException, secret: str | Iterable[str | None] | None = None
) -> str:
    text = str(exc).strip()
    if not text:
        return exc.__class__.__name__
    return public_text(text, secret)


def public_text(
    value: str, secret: str | Iterable[str | None] | None = None
) -> str:
    text = _redact(value, secret)
    line = text.strip().splitlines()[0].strip() if text.strip() else ""
    if not line or "PRIVATE KEY" in line or "BEGIN " in line or len(line) > 240:
        return "connection failed"
    return line


def _stop(process: subprocess.Popen[bytes]) -> None:
    if process.poll() is not None:
        return
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        process.kill()
    try:
        process.wait(timeout=2)
    except subprocess.TimeoutExpired:
        process.kill()
