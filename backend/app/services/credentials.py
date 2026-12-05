"""Open a SQL connection, an ssh launch, an HTTP call, or an SMTP session.

The plaintext password or private key exists only inside this module, long
enough to open the connection or write a temp file. Callers receive a DB-API
connection, an ``SshLaunch``, an ``HttpCall``, or an ``SmtpSession`` and never
see the secret. Operators must not read credential columns.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import BinaryIO

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models.data_source import DataSource
from app.models.host import Host
from app.models.http_connection import HttpConnection
from app.models.smtp_connection import SmtpConnection
from app.services.http_call import HttpBaseInvalid, HttpCall, HttpCallError, build_call, require_base_url
from app.services.sftp_client import HostSftp, open_host_sftp
from app.services.sftp_session import SftpError
from app.services.connection_extra import (
    SshOptions,
    resolve_ssh_options,
    ssh_extra_note,
)
from app.services.operators.process_group import (
    Budget,
    kept_env,
    operator_new_session,
    rlimit_preexec,
)
from app.services.mail_address import MailboxInvalid, require_mailbox
from app.services.secrets import CredentialError, decrypt_secret
from app.services.smtp_session import (
    SmtpDeliveryError,
    SmtpHostInvalid,
    SmtpSession,
    open_session,
    require_smtp_host,
)
from app.services.sql_driver import open_network_connection, plan_sql_target


class DataSourceNotFound(Exception):
    def __init__(self, ref: str) -> None:
        self.ref = ref
        super().__init__("data source not found")


def open_sql_connection(session: Session, ref: str | int):
    """Decrypt the DataSource password and return an open DB-API connection.

    The password is not returned. MySQL, PostgreSQL, and Oracle receive the
    username and p…if private_key is None and password is None:
        raise HostCredentialMissing
    return private_key, password


def find_host(session: Session, ref: str | int) -> Host | None:
    """Resolve a name or id the same way operators do. Does not decrypt."""
    return _load_host(session, ref)


def _load_host(session: Session, ref: str | int) -> Host | None:
    if isinstance(ref, int) or (isinstance(ref, str) and ref.isdigit()):
        by_id = session.get(Host, int(ref))
        if by_id is not None:
            return by_id
    name = str(ref)
    return session.scalar(select(Host).where(Host.name == name).limit(1))


def _shell_quote(path: Path) -> str:
    return "'" + str(path).replace("'", "'\\''") + "'"


class HttpConnectionNotFound(Exception):
    def __init__(self, ref: str) -> None:
        self.ref = ref
        super().__init__("http connection not found")


class HttpAuthIncomplete(Exception):
    pass


def open_http(session: Session, ref: str | int) -> HttpCall:
    row = _load_http(session, ref)
    if row is None or not row.base_url:
        raise HttpConnectionNotFound(str(ref))
    require_base_url(row.base_url)
    username = _blank_as_none(row.username)
    password = decrypt_secret(row.password_ciphertext) if row.password_ciphertext else None
    if password == "":
        password = None
    try:
        if username is not None and password is None:
            raise HttpAuthIncomplete
        return build_call(base_url=row.base_url, username=username, password=password)
    finally:
        password = None


def find_http_connection(session: Session, ref: str | int) -> HttpConnection | None:
    return _load_http(session, ref)


def resolve_http_connection(session: Session, ref: str | int) -> None:
    call = open_http(session, ref)
    call.close()


def _load_http(session: Session, ref: str | int) -> HttpConnection | None:
    if isinstance(ref, int) or (isinstance(ref, str) and ref.isdigit()):
        by_id = session.get(HttpConnection, in…