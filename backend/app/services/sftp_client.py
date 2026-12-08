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
from typing import BinaryIO, TypeVar

import paramiko

from app.services.connection_extra import SshOptions
from app.services.operators.process_group import kept_env, operator_new_session
from app.services.safe_local import atomic_write, open_read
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
        with open_read(local.parent, local) as source:
            return self._put_stream(source, remote)

    def put_fo(self, source: BinaryIO, remote: str) -> int:
        """Upload an already-open file. The broker opens it with ``O_NOFOLLOW``."""
        return self._put_stream(source, remote)

    def _put_stream(self, source: BinaryIO, remote: str) -> int:
        partial = remote + ".partial"
        remote_file: paramiko.SFTPFile | None = None
        try:
            if self._is_dir(remote):
                raise SftpError("not a directory")
            written = 0
            opened = self._call(lambda: self._sftp.file(partial, "wb"))
            remote_file = opened
            while True:
                chunk = source.read(_CHUNK)
                if not chunk:
                    break
                self._call(lambda data=chunk: opened.write(data))
                written += len(chunk)
            self._quiet(None if remote_file is None else remote_file.close)
            remote_file = None
            self._commit_rename(partial, remote)
            return written
        except Exception:
            self._allow_cleanup()
            self._quiet(None if remote_file is None else remote_file.close)
            self._quiet_remove(partial)
            raise

    def get(self, remote: str, local: Path) -> int:
        writer = atomic_write(local.parent, local)
        try:
            size = self.get_fo(remote, writer.file)
            writer.commit()
            return size
        except BaseException:
            writer.abort()
            raise

    def get_fo(self, remote: str, sink: BinaryIO) -> int:
        """Download into an already-open safe file. No local path is opened."""
        remote_file: paramiko.SFTPFile | None = None
        written = 0
        try:
            opened = self._call(lambda: self._sftp.file(remote, "rb"))
            remote_file = opened
            while True:
                chunk = self._call(lambda: opened.read(_CHUNK))
                if not chunk:
                    break
                sink.write(chunk)
                written += len(chunk)
            return written
        except Exception:
            self._allow_cleanup()
            raise
        finally:
            self._quiet(None if remote_file is None else remote_file.close)

    def list_dir(self, remote_dir: str) -> tuple[RemoteEntry, ...]:
        attr = self._call(lambda: self._sftp.stat(remote_dir))
        if not stat.S_ISDIR(int(attr.st_mode or 0)):
            raise SftpError("not a directory")
        rows = self._call(lambda: self._sftp.listdir_attr(remote_dir))
        entries = [
            RemoteEntry(row.filename, int(row.st_size or 0))
            for row in rows
            if row.filename not in {".", ".."}
        ]
        return tuple(entries)

    def stat(self, remote: str) -> RemoteEntry | None:
        """One remote entry, or ``None`` when the path does not exist."""
        try:
            attr = self._call(lambda: self._sftp.stat(remote))
        except SftpError as exc:
            if exc.reason == "no such file":
                return None
            raise
        name = remote.rstrip("/").rsplit("/", 1)[-1] or "/"
        return RemoteEntry(name, int(attr.st_size or 0))

    def exists(self, remote: str) -> bool:
        return self.stat(remote) is not None

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._quiet(self._sftp.close)
        self._quiet(self._client.close)
        cleanup = self._cleanup
        if cleanup is not None:
            self._quiet(cleanup)

    def _is_dir(self, remote: str) -> bool:
        try:
            attr = self._call(lambda: self._sftp.stat(remote))
        except SftpError as exc:
            if exc.reason == "no such file":
                return False
            raise
        return stat.S_ISDIR(int(attr.st_mode or 0))

    def _commit_rename(self, partial: str, remote: str) -> None:
        try:
            self._call(lambda: self._sftp.rename(partial, remote))
        except SftpError as exc:
            if exc.reason != "sftp request failed":
                raise
        else:
            return
        # Version 3 rename does not replace a name that is already there.
        try:
            self._call(lambda: self._sftp.remove(remote))
        except SftpError as exc:
            if exc.reason in {"cancelled", "timeout", "sftp connection closed"}:
                raise
            raise SftpError("rename failed") from None
        try:
            self._call(lambda: self._sftp.rename(partial, remote))
        except SftpError as exc:
            if exc.reason in {"cancelled", "timeout"}:
                raise
            raise SftpError("rename failed") from None

    def _call(self, fn: Callable[[], _T]) -> _T:
        self._guard()
        channel = self._sftp.get_channel()
        if channel is not None:
            if self._deadline is None:
                channel.settimeout(None)
            else:
                channel.settimeout(max(0.01, self._deadline - time.monotonic()))
        try:
            return fn()
        except socket.timeout:
            raise SftpError("timeout") from None
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                raise SftpError("no such file") from None
            if exc.errno is None:
                raise SftpError("sftp request failed") from None
            raise SftpError("sftp connection closed") from None
        except (paramiko.SSHException, paramiko.SFTPError, EOFError):
            raise SftpError("sftp connection closed") from None

    def _guard(self) -> None:
        cancel = self._cancel
        if cancel is not None and bool(getattr(cancel, "cancelled", False)):
            raise SftpError("cancelled")
        if self._deadline is not None and time.monotonic() >= self._deadline:
            raise SftpError("timeout")

    def _allow_cleanup(self) -> None:
        self._cancel = None
        self._deadline = time.monotonic() + 0.5

    def _quiet_remove(self, path: str) -> None:
        try:
            self._call(lambda: self._sftp.remove(path))
        except Exception:
            return

    def _quiet(self, fn: Callable[[], object] | None) -> None:
        if fn is None:
            return
        try:
            fn()
        except Exception:
            return


def open_host_sftp(
    *,
    host_name: str,
    hostname: str,
    port: int,
    username: str | None,
    private_key: str | None,
    password: str | None,
    options: SshOptions,
    cancel: object | None,
    timeout_seconds: float | None,
) -> HostSftp:
    if cancel is not None and bool(getattr(cancel, "cancelled", False)):
        raise SftpError("cancelled")
    deadline = None if not timeout_seconds else time.monotonic() + timeout_seconds
    connect_cap: float | None = timeout_seconds if timeout_seconds else None
    if options.connect_timeout is not None:
        limit = float(options.connect_timeout)
        connect_cap = limit if connect_cap is None else min(connect_cap, limit)
    pkey = _load_key(private_key)
    jump: _Jump | None = None
    cleanup: Callable[[], None] | None = None
    client = paramiko.SSHClient()
    if options.verify_host_key:
        client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    else:
        client.set_missing_host_key_policy(_Accept())
    try:
        if options.proxy_jump is not None:
            jump, cleanup = _open_jump(
                hostname=hostname,
                port=port,
                private_key=private_key,
                password=password,
                options=options,
                connect_cap=connect_cap,
            )
        client.connect(
            hostname,
            port=port,
            username=username or None,
            password=None if pkey is not None else password,
            pkey=pkey,
            timeout=connect_cap,
            banner_timeout=connect_cap,
            auth_timeout=connect_cap,
            allow_agent=False,
            look_for_keys=False,
            sock=jump,
        )
        sftp = client.open_sftp()
        channel = sftp.get_channel()
        if channel is not None:
            channel.settimeout(0.2)
    except SftpError:
        _abort(client, cleanup)
        raise
    except (paramiko.SSHException, paramiko.SFTPError, OSError, EOFError):
        _abort(client, cleanup)
        raise OSError("failed to start") from None
    return HostSftp(
        host_name=host_name,
        client=client,
        sftp=sftp,
        jump=jump,
        cleanup=cleanup,
        cancel=cancel,
        deadline=deadline,
    )


def _load_key(private_key: str | None) -> paramiko.PKey | None:
    if private_key is None:
        return None
    # Paramiko 5 removed the base-class ``PKey.from_private_key`` dispatch: the
    # base constructor does not accept ``file_obj``. Try the concrete key types
    # in the same order the old dispatcher did.
    loaders = [
        getattr(paramiko, name)
        for name in ("Ed25519Key", "RSAKey", "ECDSAKey", "DSSKey")
        if hasattr(paramiko, name)
    ]
    for loader in loaders:
        try:
            return loader.from_private_key(io.StringIO(private_key))
        except (paramiko.SSHException, OSError, TypeError, ValueError):
            continue
    raise OSError("failed to start") from None


def _open_jump(
    *,
    hostname: str,
    port: int,
    private_key: str | None,
    password: str | None,
    options: SshOptions,
    connect_cap: float | None,
) -> tuple[_Jump, Callable[[], None]]:
    assert options.proxy_jump is not None
    directory = Path(tempfile.mkdtemp(prefix="to-sftp-"))
    os.chmod(directory, 0o700)
    try:
        key_path, askpass = _jump_secrets(directory, private_key, password)
        env = kept_env()
        if askpass is not None:
            env["SSH_ASKPASS"] = str(askpass)
            env["SSH_ASKPASS_REQUIRE"] = "force"
            env["DISPLAY"] = "none"
        jump = _Jump(
            _jump_argv(
                hostname=hostname,
                port=port,
                proxy_jump=options.proxy_jump,
                verify_host_key=options.verify_host_key,
                known_hosts=directory / "known_hosts",
                key_path=key_path,
                connect_cap=connect_cap,
            ),
            env,
        )
    except Exception:
        shutil.rmtree(directory, ignore_errors=True)
        raise

    def cleanup() -> None:
        try:
            jump.close()
        except Exception:
            pass
        try:
            jump.process.wait(timeout=2)
        except Exception:
            pass
        shutil.rmtree(directory, ignore_errors=True)

    return jump, cleanup


def _jump_secrets(
    directory: Path,
    private_key: str | None,
    password: str | None,
) -> tuple[Path | None, Path | None]:
    if private_key is not None:
        key_path = directory / "id_key"
        text = private_key if private_key.endswith("\n") else private_key + "\n"
        key_path.write_text(text, encoding="utf-8")
        os.chmod(key_path, 0o600)
        return key_path, None
    if password is None:
        raise OSError("failed to start")
    secret = directory / "secret"
    secret.write_text(password, encoding="utf-8")
    os.chmod(secret, 0o600)
    askpass = directory / "askpass"
    askpass.write_text("#!/bin/sh\ncat " + _shell_quote(secret) + "\n", encoding="utf-8")
    os.chmod(askpass, 0o700)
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
