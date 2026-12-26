"""Open a SQL connection, an ssh launch, an HTTP call, or an SMTP session.

The plaintext password or private key exists only inside this module, long
enough to open the connection or write a temp file. Callers receive a DB-API
connection, an ``SshLaunch``, an ``HttpCall``, or an ``SmtpSession`` and never
see the secret. Operators must not read credential columns.
"""

from __future__ import annotations

import base64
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
from app.services.operators.identity import hand_to_operator, operator_popen_kwargs
from app.services.operators.process_group import (
    Budget,
    kept_env,
    operator_new_session,
    rlimit_preexec,
)
from app.services.mail_address import MailboxInvalid, require_mailbox
from app.services.secrets import CredentialError, decrypt_secret
from app.services.smtp_session import (
    TIMEOUT_SECONDS as SMTP_TIMEOUT_SECONDS,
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


def open_sql_connection_values(
    *,
    driver: str | None,
    jdbc_url: str,
    username: str | None,
    password: str | None,
    extra: object,
):
    """Open a DB-API connection from resolved values without reading or writing DB."""
    try:
        target = plan_sql_target(driver, jdbc_url)
        return open_network_connection(
            target,
            username=username,
            password=password,
            extra=extra,
        )
    finally:
        password = None


def open_sql_connection(session: Session, ref: str | int):
    """Decrypt the DataSource password and return an open DB-API connection.

    The password is not returned. MySQL, PostgreSQL, and Oracle receive the
    username and password as connect arguments. Timeout and SSL come from
    ``extra`` where that driver supports them. See
    ``app.services.connection_extra``.
    """
    row = _load(session, ref)
    if row is None or not row.jdbc_url:
        raise DataSourceNotFound(str(ref))
    password = decrypt_secret(row.password_ciphertext) if row.password_ciphertext else None
    try:
        return open_sql_connection_values(
            driver=row.driver,
            jdbc_url=row.jdbc_url,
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
        cleanup,
        extra_note: str | None = None,
    ) -> None:
        self.hostname = hostname
        self.port = port
        self.username = username
        self.extra_note = extra_note
        self._starter = starter
        self._cleanup = cleanup
        self._closed = False

    def start(
        self,
        command: str,
        stdout: BinaryIO,
        budget: Budget,
        stderr: BinaryIO | None = None,
    ) -> subprocess.Popen[bytes]:
        return self._starter(command, stdout, budget, stderr)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._cleanup()


def open_ssh_launch_values(
    *,
    hostname: str,
    port: int,
    username: str | None,
    private_key: str | None,
    password: str | None,
    extra: object,
    connect_timeout: int | None = None,
    probe: bool = False,
) -> SshLaunch:
    """Return an ``SshLaunch`` from resolved values without reading or writing DB."""
    if private_key is not None and private_key.strip() == "":
        private_key = None
    if private_key is None and password == "":
        password = None
    if private_key is None and password is None:
        raise HostCredentialMissing

    options = resolve_ssh_options(extra, probe=probe)
    if connect_timeout is not None:
        options = SshOptions(
            connect_timeout=connect_timeout,
            proxy_jump=options.proxy_jump,
            verify_host_key=options.verify_host_key,
        )
    note = ssh_extra_note(extra, options)
    port = int(port)
    timeout = options.connect_timeout
    proxy_jump = options.proxy_jump
    verify_host_key = options.verify_host_key
    directory = Path(tempfile.mkdtemp(prefix="to-ssh-"))
    os.chmod(directory, 0o700)
    known_hosts = directory / "known_hosts"
    key_path: Path | None = None
    askpass: Path | None = None
    scratch: list[Path] = []
    if private_key is not None:
        key_path = directory / "id_key"
        text = private_key if private_key.endswith("\n") else private_key + "\n"
        key_path.write_text(text, encoding="utf-8")
        os.chmod(key_path, 0o600)
        private_key = None
        scratch.append(key_path)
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
        scratch.extend((secret_path, askpass))
    # The ssh child may run as the unprivileged operator account, so the
    # scratch directory and every secret file in it become that account's.
    # Root still removes the directory afterwards.
    hand_to_operator(directory)
    for item in scratch:
        hand_to_operator(item)
    host_key_mode = "accept-new" if verify_host_key else "no"
    host_key_file = str(known_hosts) if verify_host_key else "/dev/null"

    def cleanup() -> None:
        shutil.rmtree(directory, ignore_errors=True)

    def argv_for(command: str) -> list[str]:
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

    def starter(
        command: str,
        stdout: BinaryIO,
        budget: Budget,
        stderr: BinaryIO | None = None,
    ) -> subprocess.Popen[bytes]:
        return subprocess.Popen(
            argv_for(command),
            stdout=stdout,
            stderr=subprocess.STDOUT if stderr is None else stderr,
            stdin=subprocess.DEVNULL,
            env=child_env(),
            cwd=directory,
            start_new_session=operator_new_session(),
            preexec_fn=rlimit_preexec(budget),
            **operator_popen_kwargs(),
        )

    return SshLaunch(
        hostname=hostname,
        port=port,
        username=username,
        starter=starter,
        cleanup=cleanup,
        extra_note=note,
    )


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
    private_key, password = _plaintext_credentials(row)
    try:
        return open_ssh_launch_values(
            hostname=row.hostname,
            port=int(row.port),
            username=row.username,
            private_key=private_key,
            password=password,
            extra=row.extra,
            connect_timeout=connect_timeout,
            probe=probe,
        )
    finally:
        private_key = None
        password = None


def resolve_host(session: Session, ref: str | int) -> None:
    """Prove a host exists and a credential decrypts. Does not start ssh.

    The plaintext is discarded here. This matches the key-or-password check in
    ``open_ssh_launch`` without writing a temp file.
    """
    row = _load_host(session, ref)
    if row is None or not row.hostname:
        raise HostNotFound(str(ref))
    private_key, password = _plaintext_credentials(row)
    del private_key, password


def open_sftp_session(
    session: Session,
    ref: str | int,
    *,
    cancel: object | None = None,
    timeout_seconds: float | None = None,
) -> HostSftp:
    row = find_host(session, ref)
    if row is None or not row.hostname:
        raise HostNotFound(str(ref))
    private_key: str | None = None
    password: str | None = None
    try:
        private_key, password = _plaintext_credentials(row)
        if cancel is not None and bool(getattr(cancel, "cancelled", False)):
            raise SftpError("cancelled")
        # None (or 0) means no deadline. The caller already resolved the
        # node/default/legacy precedence.
        seconds = timeout_seconds if timeout_seconds else None
        return open_host_sftp(
            host_name=row.name,
            hostname=row.hostname,
            port=int(row.port),
            username=row.username,
            private_key=private_key,
            password=password,
            options=resolve_ssh_options(row.extra, probe=False),
            cancel=cancel,
            timeout_seconds=seconds,
        )
    except SftpError:
        raise
    except OSError:
        raise OSError("failed to start") from None
    finally:
        private_key = None
        password = None


def _plaintext_credentials(row: Host) -> tuple[str | None, str | None]:
    private_key = decrypt_secret(row.private_key_ciphertext) if row.private_key_ciphertext else None
    if private_key is not None and private_key.strip() == "":
        private_key = None
    password = None
    if private_key is None and row.password_ciphertext:
        password = decrypt_secret(row.password_ciphertext)
        if password == "":
            password = None
    if private_key is None and password is None:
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


def open_http_values(
    *,
    base_url: str,
    username: str | None,
    password: str | None,
) -> HttpCall:
    """Build an ``HttpCall`` from resolved values without reading or writing DB."""
    require_base_url(base_url)
    clean_username = _blank_as_none(username)
    clean_password = None if password == "" else password
    try:
        if clean_username is not None and clean_password is None:
            raise HttpAuthIncomplete
        return build_call(
            base_url=base_url, username=clean_username, password=clean_password
        )
    finally:
        clean_password = None


def open_http(session: Session, ref: str | int) -> HttpCall:
    row = _load_http(session, ref)
    if row is None or not row.base_url:
        raise HttpConnectionNotFound(str(ref))
    password = decrypt_secret(row.password_ciphertext) if row.password_ciphertext else None
    try:
        return open_http_values(
            base_url=row.base_url, username=row.username, password=password
        )
    finally:
        password = None


def find_http_connection(session: Session, ref: str | int) -> HttpConnection | None:
    return _load_http(session, ref)


def resolve_http_connection(session: Session, ref: str | int) -> None:
    call = open_http(session, ref)
    call.close()


def _load_http(session: Session, ref: str | int) -> HttpConnection | None:
    if isinstance(ref, int) or (isinstance(ref, str) and ref.isdigit()):
        by_id = session.get(HttpConnection, int(ref))
        if by_id is not None:
            return by_id
    name = str(ref)
    return session.scalar(select(HttpConnection).where(HttpConnection.name == name).limit(1))


class SmtpConnectionNotFound(Exception):
    def __init__(self, ref: str) -> None:
        self.ref = ref
        super().__init__("smtp connection not found")


class SmtpAuthIncomplete(Exception):
    pass


def open_smtp_values(
    *,
    host: str,
    port: int,
    security: str,
    username: str | None,
    password: str | None,
    from_address: str,
    timeout: float = SMTP_TIMEOUT_SECONDS,
) -> SmtpSession:
    """Open an ``SmtpSession`` from resolved values without reading or writing DB."""
    require_smtp_host(host)
    sender = require_mailbox(from_address)
    clean_username = _blank_as_none(username)
    clean_password = None if password == "" else password
    if clean_username is not None and clean_password is None:
        raise SmtpAuthIncomplete
    try:
        return open_session(
            host=host,
            port=port,
            security=security,
            username=clean_username,
            password=clean_password,
            sender=sender,
            timeout=timeout,
        )
    finally:
        clean_password = None


def open_smtp(
    session: Session,
    ref: str | int,
    *,
    timeout: float = SMTP_TIMEOUT_SECONDS,
) -> SmtpSession:
    row, username, password, sender = _smtp_material(session, ref)
    try:
        return open_session(
            host=row.host,
            port=row.port,
            security=row.security,
            username=username,
            password=password,
            sender=sender,
            timeout=timeout,
        )
    finally:
        password = None


def find_smtp_connection(session: Session, ref: str | int) -> SmtpConnection | None:
    return _load_smtp(session, ref)


def resolve_smtp_connection(session: Session, ref: str | int) -> str:
    """Return the from address. Does not open SMTP."""
    _row, _username, password, sender = _smtp_material(session, ref)
    password = None
    return sender


def _smtp_material(
    session: Session,
    ref: str | int,
) -> tuple[SmtpConnection, str | None, str | None, str]:
    row = _load_smtp(session, ref)
    if row is None:
        raise SmtpConnectionNotFound(str(ref))
    require_smtp_host(row.host)
    sender = require_mailbox(row.from_address)
    username = _blank_as_none(row.username)
    password = decrypt_secret(row.password_ciphertext) if row.password_ciphertext else None
    if password == "":
        password = None
    if username is not None and password is None:
        raise SmtpAuthIncomplete
    return row, username, password, sender


def _load_smtp(session: Session, ref: str | int) -> SmtpConnection | None:
    if isinstance(ref, int) or (isinstance(ref, str) and ref.isdigit()):
        by_id = session.get(SmtpConnection, int(ref))
        if by_id is not None:
            return by_id
    name = str(ref)
    return session.scalar(select(SmtpConnection).where(SmtpConnection.name == name).limit(1))


def _blank_as_none(value: str | None) -> str | None:
    if value is None:
        return None
    stripped = value.strip()
    return stripped or None


# ---------------------------------------------------------------------------
# Secret values for the connection broker's live log masker
# ---------------------------------------------------------------------------
#
# The broker performs every operation in the parent, so plaintext never reaches
# a task-node script. These helpers exist only so the broker can register each
# decrypted value with the attempt's ``LogMasker`` before it opens a connection
# and a driver error could echo it. They return strings, so the broker must not
# put the result in a response or a log line.


def data_source_secrets(session: Session, ref: str | int) -> list[str]:
    row = _load(session, ref)
    if row is None or not row.password_ciphertext:
        return []
    return [decrypt_secret(row.password_ciphertext)]


def host_secrets(session: Session, ref: str | int) -> list[str]:
    row = _load_host(session, ref)
    if row is None:
        return []
    found: list[str] = []
    if row.private_key_ciphertext:
        found.append(decrypt_secret(row.private_key_ciphertext))
    if row.password_ciphertext:
        found.append(decrypt_secret(row.password_ciphertext))
    return [value for value in found if value]


def http_secrets(session: Session, ref: str | int) -> list[str]:
    row = _load_http(session, ref)
    if row is None or not row.password_ciphertext:
        return []
    password = decrypt_secret(row.password_ciphertext)
    if not password:
        return []
    found = [password]
    if row.username:
        token = base64.b64encode(f"{row.username}:{password}".encode()).decode("ascii")
        found.extend([token, f"Basic {token}"])
    else:
        found.append(f"Bearer {password}")
    return found


def smtp_secrets(session: Session, ref: str | int) -> list[str]:
    row = _load_smtp(session, ref)
    if row is None or not row.password_ciphertext:
        return []
    return [decrypt_secret(row.password_ciphertext)]
