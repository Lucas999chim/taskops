"""Open a SQL connection, an ssh launch, or an HTTP call from a stored credential.

The plaintext password or private key exists only inside this module, long
enough to open the connection or write a temp file. Callers receive a DB-API
connection or an ``SshLaunch`` and never see the secret. Operators must not
read ``DataSource`` or ``Host`` credential columns, and must not read
plaintext off the launch. SQL drivers are sqlite, MySQL, PostgreSQL, and Oracle.
"""

from __future__ import annotations

import os
import shutil
import sqlite3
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
from app.services.http_call import HttpBaseInvalid, HttpCall, HttpCallError, build_call, require_base_url
from app.services.sftp_session import SftpError, SftpSession
from app.services.connection_extra import (
    SshOptions,
    resolve_ssh_options,
    sql_connect_timeout,
    ssh_extra_note,
)
from app.services.operators.process_group import Budget, kept_env, rlimit_preexec
from app.services.secrets import CredentialError, decrypt_secret
from app.services.sql_driver import (
    UnsupportedSqlDriver,
    open_network_connection,
    plan_sql_target,
)


class DataSourceNotFound(Exception):
    def __init__(self, ref: str) -> None:
        self.ref = ref
        super().__init__("data source not found")


def open_sql_connection(session: Session, ref: str | int):
    """Decrypt the DataSource password and return an open DB-API connection.

    The password is not returned. sqlite receives no password. MySQL,
    PostgreSQL, and Oracle receive the username and password as connect
    arguments. Timeout and SSL come from ``extra`` where that driver supports
    them. See ``app.services.connection_extra``.
    """
    row = _load(session, ref)
    if row is None or not row.jdbc_url:
        raise DataSourceNotFound(str(ref))
    password = decrypt_secret(row.password_ciphertext) if row.password_ciphertext else None
    try:
        target = plan_sql_target(row.driver, row.jdbc_url)
        if target.driver == "sqlite":
            # sqlite3 has no password argument. Drop the plaintext here.
            if target.sqlite_database is None:
                raise UnsupportedSqlDriver("SQLite JDBC URL must look like jdbc:sqlite:<database>")
            return sqlite3.connect(
                target.sqlite_database,
                timeout=sql_connect_timeout(row.extra),
            )
        return open_network_connection(
            target,
            username=row.username,
            password=password,
            extra=row.extra,
        )
    finally:
        password = None


def resolve_data_source(session: Session, ref: str | int) -> None:
    """Prove a data source exists and its password decrypts. Does not connect."""
    row = _load(session, ref)
    if row is None or not row.jdbc_url:
        raise DataSourceNotFound(str(ref))
    plan_sql_target(row.driver, row.jdbc_url)
    if row.password_ciphertext:
        decrypt_secret(row.password_ciphertext)


def find_data_source(session: Session, ref: str | int) -> DataSource | None:
    """Resolve a name or id the same way operators do. Does not decrypt."""
    return _load(session, ref)


def _load(session: Session, ref: str | int) -> DataSource | None:
    if isinstance(ref, int) or (isinstance(ref, str) and ref.isdigit()):
        by_id = session.get(DataSource, int(ref))
        if by_id is not None:
            return by_id
    name = str(ref)
    return session.scalar(select(DataSource).where(DataSource.name == name).limit(1))


class HostNotFound(Exception):
    def __init__(self, ref: str) -> None:
        self.ref = ref
        super().__init__("host not found")


class HostCredentialMissing(Exception):
    """The host has neither a password nor a private key."""


class SshLaunch:
    """How to start one ssh process.

    ``hostname``, ``port``, and ``username`` are the connection coordinates.
    The password and private key are not attributes. ``start`` may pass ssh a
    temp identity path or an askpass program; it does not put the secret on
    the process object.
    """

    def __init__(
        self,
        *,
        hostname: str,
        port: int,
        username: str | None,
        starter,
        sftp_starter,
        cleanup,
        extra_note: str | None = None,
    ) -> None:
        self.hostname = hostname
        self.port = port
        self.username = username
        self.extra_note = extra_note
        self._starter = starter
        self._sftp_starter = sftp_starter
        self._cleanup = cleanup
        self._closed = False

    def start(self, command: str, stdout: BinaryIO, budget: Budget) -> subprocess.Popen[bytes]:
        return self._starter(command, stdout, budget)

    def start_sftp(self, budget: Budget) -> subprocess.Popen[bytes]:
        """Start ``ssh -s sftp``. stderr is discarded so a banner cannot enter the packet stream."""
        return self._sftp_starter(budget)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._cleanup()


def open_ssh_launch(
    session: Session,
    ref: str | int,
    *,
    connect_timeout: int | None = None,
    probe: bool = False,
) -> SshLaunch:
    """Decrypt the host secret and return a launch that can start ssh.

    The secret is not returned. A private key is preferred when both a key
    and a password are stored. The key or password is written into a 0700
    temp directory and removed by ``SshLaunch.close``.

    Timeout, host-key checking, and proxy jump come from the host extra
    object. ``connect_timeout`` overrides that timeout when it is not None.
    ``probe`` selects the 5 second default used when extra does not set one.
    A task run leaves ConnectTimeout unset in that case.
    """
    row = _load_host(session, ref)
    if row is None or not row.hostname:
        raise HostNotFound(str(ref))
    private_key = (
        decrypt_secret(row.private_key_ciphertext) if row.private_key_ciphertext else None
    )
    if private_key is not None and private_key.strip() == "":
        private_key = None
    # A key wins, so a stored password is not decrypted in that case.
    password = None
    if private_key is None and row.password_ciphertext:
        password = decrypt_secret(row.password_ciphertext)
        if password == "":
            password = None
    if private_key is None and password is None:
        raise HostCredentialMissing

    options = resolve_ssh_options(row.extra, probe=probe)
    if connect_timeout is not None:
        options = SshOptions(
            connect_timeout=connect_timeout,
            proxy_jump=options.proxy_jump,
            verify_host_key=options.verify_host_key,
        )
    note = ssh_extra_note(row.extra, options)
    hostname = row.hostname
    port = int(row.port)
    username = row.username
    timeout = options.connect_timeout
    proxy_jump = options.proxy_jump
    verify_host_key = options.verify_host_key
    directory = Path(tempfile.mkdtemp(prefix="to-ssh-"))
    os.chmod(directory, 0o700)
    known_hosts = directory / "known_hosts"
    key_path: Path | None = None
    askpass: Path | None = None
    if private_key is not None:
        key_path = directory / "id_key"
        text = private_key if private_key.endswith("\n") else private_key + "\n"
        key_path.write_text(text, encoding="utf-8")
        os.chmod(key_path, 0o600)
        private_key = None
    else:
        assert password is not None
        secret_path = directory / "secret"
        secret_path.write_text(password, encoding="utf-8")
        os.chmod(secret_path, 0o600)
        password = None
        askpass = directory / "askpass"
        askpass.write_text(
            "#!/bin/sh\ncat " + _shell_quote(secret_path) + "\n",
            encoding="utf-8",
        )
        os.chmod(askpass, 0o700)
    host_key_mode = "accept-new" if verify_host_key else "no"
    host_key_file = str(known_hosts) if verify_host_key else "/dev/null"

    def cleanup() -> None:
        shutil.rmtree(directory, ignore_errors=True)

    def argv_for(command: str, *, subsystem: bool) -> list[str]:
        argv = [
            "ssh",
            "-F",
            "/dev/null",
            "-p",
            str(port),
        ]
        if proxy_jump is not None:
            argv.extend(["-J", proxy_jump])
        argv.extend(
            [
                "-o",
                f"StrictHostKeyChecking={host_key_mode}",
                "-o",
                f"UserKnownHostsFile={host_key_file}",
                "-o",
                "GlobalKnownHostsFile=/dev/null",
                "-o",
                "LogLevel=ERROR",
            ]
        )
        if timeout is not None:
            argv.extend(["-o", f"ConnectTimeout={timeout}"])
        if key_path is not None:
            argv.extend(
                [
                    "-i",
                    str(key_path),
                    "-o",
                    "IdentitiesOnly=yes",
                    "-o",
                    "BatchMode=yes",
                ]
            )
        else:
            argv.extend(
                [
                    "-o",
                    "BatchMode=no",
                    "-o",
                    "PreferredAuthentications=password",
                    "-o",
                    "PubkeyAuthentication=no",
                    "-o",
                    "NumberOfPasswordPrompts=1",
                    "-o",
                    "KbdInteractiveAuthentication=no",
                ]
            )
        if subsystem:
            argv.append("-s")
        target = f"{username}@{hostname}" if username else hostname
        argv.append(target)
        argv.append(command)
        return argv

    def child_env() -> dict[str, str]:
        env = kept_env()
        if key_path is None:
            assert askpass is not None
            env["SSH_ASKPASS"] = str(askpass)
            env["SSH_ASKPASS_REQUIRE"] = "force"
            env["DISPLAY"] = "none"
        return env

    def starter(command: str, stdout: BinaryIO, budget: Budget) -> subprocess.Popen[bytes]:
        return subprocess.Popen(
            argv_for(command, subsystem=False),
            stdout=stdout,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            env=child_env(),
            cwd=directory,
            start_new_session=True,
            preexec_fn=rlimit_preexec(budget),
        )

    def sftp_starter(budget: Budget) -> subprocess.Popen[bytes]:
        return subprocess.Popen(
            argv_for("sftp", subsystem=True),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=child_env(),
            cwd=directory,
            bufsize=0,
            start_new_session=True,
            preexec_fn=rlimit_preexec(budget),
        )

    return SshLaunch(
        hostname=hostname,
        port=port,
        username=username,
        starter=starter,
        sftp_starter=sftp_starter,
        cleanup=cleanup,
        extra_note=note,
    )


def resolve_host(session: Session, ref: str | int) -> None:
    """Prove a host exists and a credential decrypts. Does not start ssh.

    The plaintext is discarded here. This matches the key-or-password check in
    ``open_ssh_launch`` without writing a temp file.
    """
    row = _load_host(session, ref)
    if row is None or not row.hostname:
        raise HostNotFound(str(ref))
    private_key = (
        decrypt_secret(row.private_key_ciphertext) if row.private_key_ciphertext else None
    )
    if private_key is not None and private_key.strip() == "":
        private_key = None
    password = None
    if private_key is None and row.password_ciphertext:
        password = decrypt_secret(row.password_ciphertext)
        if password == "":
            password = None
    if private_key is None and password is None:
        raise HostCredentialMissing
    del private_key, password


def open_sftp_session(
    session: Session,
    ref: str | int,
    *,
    cancel: object | None = None,
    timeout_seconds: float | None = None,
) -> SftpSession:
    """Start ``ssh -s sftp`` with the same key, askpass, jump, and host-key policy.

    The session names the Host row. The secret stays in the temp files the
    launch removes on close.
    """
    row = find_host(session, ref)
    if row is None or not row.hostname:
        raise HostNotFound(str(ref))
    launch = open_ssh_launch(session, ref)
    seconds = timeout_seconds if timeout_seconds is not None else get_settings().operator_timeout_seconds
    try:
        process = launch.start_sftp(Budget.start(seconds))
    except Exception:
        launch.close()
        raise
    stdin = process.stdin
    stdout = process.stdout
    if stdin is None or stdout is None:
        launch.close()
        raise OSError("sftp pipes are missing")
    return SftpSession(
        stdin,
        stdout,
        host_name=row.name,
        process=process,
        cleanup=launch.close,
        cancel=cancel,
        timeout_seconds=seconds,
    )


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
    """A username is stored and the password is not."""


def open_http(session: Session, ref: str | int) -> HttpCall:
    """Decrypt the HTTP password, if one is stored, and return a call.

    Username and password: Basic. Password only: Bearer. Neither: no
    Authorization header. The plaintext is not returned.
    """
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
    """Name or id, same order as ``find_host``. Does not decrypt."""
    return _load_http(session, ref)


def resolve_http_connection(session: Session, ref: str | int) -> None:
    """Prove the row exists, the base URL is http(s), and a password decrypts.

    Does not open a socket. The call is closed immediately, which discards the
    plaintext. Decryption stays in ``open_http``.
    """
    call = open_http(session, ref)
    call.close()


def _load_http(session: Session, ref: str | int) -> HttpConnection | None:
    if isinstance(ref, int) or (isinstance(ref, str) and ref.isdigit()):
        by_id = session.get(HttpConnection, int(ref))
        if by_id is not None:
            return by_id
    name = str(ref)
    return session.scalar(select(HttpConnection).where(HttpConnection.name == name).limit(1))


def _blank_as_none(value: str | None) -> str | None:
    if value is None:
        return None
    stripped = value.strip()
    return stripped or None
