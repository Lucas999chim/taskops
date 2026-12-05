from __future__ import annotations

import errno
import io
import os
import shutil
import socket
import stat
import subprocess
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import TypeVar

import paramiko

from app.services.connection_extra import SshOptions
from app.services.operators.process_group import kept_env, operator_new_session
from app.services.sftp_session import RemoteEntry, SftpError

_CHUNK = 32 * 1024
_T = TypeVar("_T")


class _Accept(paramiko.MissingHostKeyPolicy):
    def missing_host_key(self, client: object, hostname: object, key: object) -> None:
        return


class _Jump(paramiko.ProxyCommand):
    """``ssh -W`` with our environment. The parent constructor would start ssh without it."""

    def __init__(self, argv: list[str], env: dict[str, str]) -> None:
        self.cmd = list(argv)
        self.process = subprocess.Popen(
            argv,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            bufsize=0,
            start_new_session=operator_new_session(),
        )
        self.timeout = None


class HostSftp:
    def __init__(
        self,
        *,
        host_name: str,
        client: paramiko.SSHClient,
        sftp: paramiko.SFTPClient,
        jump: _Jump | None,
        cleanup: Callable[[], None] | None,
        cancel: object | None,
        deadline: float | None,
    ) -> None:
        self.host_name = host_name
        self._client = client
        self._sftp = sftp
        self._jump = jump
        self._cleanup = cleanup
        self._cancel = cancel
        self._deadline = deadline
        self._closed = False

    def put(self, local: Path, remote: str) -> int:
        partial = remote + ".partial"
        remote_file: paramiko.SFTPFile | None = None
        try:
            if self._is_dir(remote):
                raise SftpError("not a directory")
            written = 0
…kpass, 0o700)
    return None, askpass


def _jump_argv(
    *,
    hostname: str,
    port: int,
    proxy_jump: str,
    verify_host_key: bool,
    known_hosts: Path,
    key_path: Path | None,
    connect_cap: float | None,
) -> list[str]:
    host_key_mode = "accept-new" if verify_host_key else "no"
    host_key_file = str(known_hosts) if verify_host_key else "/dev/null"
    argv = [
        "ssh",
        "-F",
        "/dev/null",
        "-W",
        f"{hostname}:{port}",
        "-o",
        f"StrictHostKeyChecking={host_key_mode}",
        "-o",
        f"UserKnownHostsFile={host_key_file}",
        "-o",
        "GlobalKnownHostsFile=/dev/null",
        "-o",
        "LogLevel=ERROR",
    ]
    if connect_cap is not None:
        argv.extend(["-o", f"ConnectTimeout={max(1, int(connect_cap))}"])
    if key_path is not None:
        argv.extend(["-i", str(key_path), "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes"])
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
    argv.append(proxy_jump)
    return argv


def _abort(client: paramiko.SSHClient, cleanup: Callable[[], None] | None) -> None:
    try:
        client.close()
    except Exception:
        pass
    if cleanup is not None:
        try:
            cleanup()
        except Exception:
            return


def _discard(path: Path) -> None:
    try:
        path.unlink()
    except OSError:
        return


def _shell_quote(path: Path) -> str:
    return "'" + str(path).replace("'", "'\\''") + "'"
