"""Open a SQL connection or an ssh launch from a stored credential.

The plaintext password or private key exists only inside this module, long
enough to open the connection or write a temp file. Callers receive a DB-API
connection or an ``SshLaunch`` and never see the secret. Operators must not
read ``DataSource`` or ``Host`` credential columns, and must not read
plaintext off the launch.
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

from app.models.data_source import DataSource
from app.models.host import Host
from app.services.connection_extra import (
    SshOptions,
    resolve_ssh_options,
    sql_connect_timeout,
    ssh_extra_note,
)
from app.services.operators.process_group import kept_env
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
    credential path stays in the backend. The busy timeout comes from extra
    ``connect_timeout`` or ``timeout``, and is 30 seconds when both are absent.
    """
    row = _load(session, ref)
    if row is None or not row.jdbc_url:
        raise DataSourceNotFound(str(ref))
    # Decrypted here and discarded. sqlite3 has no password argument; operators
    # receive only the connection this function returns.
    if row.password_ciphertext:
        decrypt_secret(row.password_ciphertext)
    return sqlite3.connect(
        _sqlite_target(row.jdbc_url),
        timeout=sql_connect_timeout(row.extra),
    )


def resolve_data_source(session: Session, ref: str | int) -> None:
    """Prove a data source exists and its password decrypts. Does not connect."""
    row = _load(session, ref)
    if row is None or not row.jdbc_url:
        raise DataSourceNotFound(str(ref))
    _sqlite_target(row.jdbc_url)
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

    def start(self, command: str, stdout: BinaryIO) -> subprocess.Popen[bytes]:
        return self._starter(command, stdout)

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

    def starter(command: str, stdout: BinaryIO) -> subprocess.Popen[bytes]:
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
        env = kept_env()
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
            assert askpass is not None
            env["SSH_ASKPASS"] = str(askpass)
            env["SSH_ASKPASS_REQUIRE"] = "force"
            env["DISPLAY"] = "none"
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
        return subprocess.Popen(
            argv,
            stdout=stdout,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            env=env,
            cwd=directory,
            start_new_session=True,
        )

    return SshLaunch(
        hostname=hostname,
        port=port,
        username=username,
        starter=starter,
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
