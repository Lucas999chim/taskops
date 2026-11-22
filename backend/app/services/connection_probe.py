"""Connectivity checks for a stored data source, host, HTTP connection, or SMTP connection.

The response is ok plus a short error. Passwords and private keys are not
included. sqlite, MySQL, PostgreSQL, and Oracle are opened. Any other driver
returns a clear error and does not open a connection.
"""

from __future__ import annotations

import os
import signal
import subprocess
import tempfile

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
    open_smtp,
    open_sql_connection,
    open_ssh_launch,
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


def probe_data_source(session: Session, source_id: int) -> dict:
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


def probe_host(session: Session, host_id: int) -> dict:
    row = session.get(Host, host_id)
    if row is None:
        raise ProbeTargetMissing("host not found")
    connect_timeout = ssh_connect_timeout(row.extra, probe=True)
    try:
        launch = open_ssh_launch(session, host_id, probe=True)
    except HostCredentialMissing:
        return {"ok": False, "error": "host has no password or private key"}
    except Exception as exc:
        return {"ok": False, "error": public_error(exc)}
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
        return {"ok": False, "error": public_text(output) or "ssh connection failed"}
    return {"ok": True}


def probe_http(session: Session, connection_id: int) -> dict:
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
    try:
        call.probe()
    except HttpCallError as exc:
        return {"ok": False, "error": exc.reason}
    except Exception as exc:
        return {"ok": False, "error": public_error(exc)}
    finally:
        call.close()
    return {"ok": True}


def probe_smtp(session: Session, connection_id: int) -> dict:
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
    try:
        client.quit()
    except SmtpDeliveryError as exc:
        return {"ok": False, "error": exc.reason}
    except Exception as exc:
        return {"ok": False, "error": public_error(exc)}
    return {"ok": True}


def public_error(exc: BaseException) -> str:
    text = str(exc).strip()
    if not text:
        return exc.__class__.__name__
    return public_text(text)


def public_text(value: str) -> str:
    line = value.strip().splitlines()[0].strip() if value.strip() else ""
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
