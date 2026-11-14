"""SFTP version 3 on an ssh subsystem process.

put and get replace the destination only after the bytes are complete.
The session holds no secret.
"""

from __future__ import annotations

import os
import select
import struct
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO, Protocol


class SftpError(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class RemoteEntry:
    name: str
    size: int


class _Child(Protocol):
    def kill(self) -> None:
        """Stop the ssh process."""

    def wait(self, timeout: float | None = None) -> int:
        """Reap the ssh process."""


_CHUNK = 32 * 1024
_MAX_PACKET = 1024 * 1024
_INIT = 1
_VERSION = 2
_OPEN = 3
_CLOSE = 4
_READ = 5
_WRITE = 6
_OPENDIR = 11
_READDIR = 12
_REMOVE = 13
_RENAME = 18
_STATUS = 101
_HANDLE = 102
_DATA = 103
_NAME = 104
_OK = 0
_EOF = 1
_FX_READ = 0x1
_FX_WRITE = 0x2
_FX_CREAT = 0x8
_FX_TRUNC = 0x10
_ATTR_SIZE = 0x1


class SftpSession:
    """One version-3 session. ``host_name`` is the Host row's name."""

    __slots__ = (
        "host_name",
        "_stdin",
        "_stdout",
        "_process",
        "_cleanup",
        "_cancel",
        "_deadline",
        "_next",
        "_ready",
        "_closed",
    )

    def __init__(
        self,
        stdin: BinaryIO,
        stdout: BinaryIO,
        *,
        host_name: str,
        process: _Child | None = None,
        cleanup: Callable[[], None] | None = None,
        cancel: object | None = None,
        timeout_seconds: float | None = None,
    ) -> None:
        self.host_name = host_name
        self._stdin = stdin
        self._stdout = stdout
        self._process = process
        self._cleanup = cleanup
        self._cancel = cancel
        self._deadline = None if timeout_seconds is None else time.monotonic() + timeout_seconds
        self._next = 0
        self._ready = False
        self._closed = False

    def put(self, local: Path, remote: str) -> int:
        """Write ``local`` to ``remote + '.partial'``, then rename onto ``remote``."""
        partial = remote + ".partial"
        handle: bytes | None = None
        try:
            self._reject_directory(remote)
            handle = self._open(partial, _FX_WRITE | _FX_CREAT | _FX_TRUNC)
            offset = 0
            with local.open("rb") as source:
                while True:
                    chunk = source.read(_CHUNK)
                    if not chunk:
                        break
                    self._write(handle, offset, chunk)
                    offset += len(chunk)
            self._close_handle(handle)
            handle = None
            self._commit_rename(partial, remote)
            return offset
        except Exception:
            self._allow_cleanup()
            if handle is not None:
                self._quiet_close(handle)
            self._quiet_remove(partial)
            raise

    def get(self, remote: str, local: Path) -> int:
        """Stream ``remote`` into a sibling partial and replace ``local`` after EOF."""
        partial = local.with_name(local.name + ".partial")
        handle: bytes | None = None
        try:
            handle = self._open(remote, _FX_READ)
            offset = 0
            with partial.open("wb") as sink:
                while True:
                    chunk = self._read_chunk(handle, offset)
                    # An empty DATA frame is not progress. Stop rather than spin.
                    if chunk is None or chunk == b"":
                        break
                    sink.write(chunk)
                    offset += len(chunk)
                sink.flush()
                os.fsync(sink.fileno())
            size = partial.stat().st_size
            self._close_handle(handle)
            handle = None
            os.replace(partial, local)
            return size
        except Exception:
            self._allow_cleanup()
            if handle is not None:
                self._quiet_close(handle)
            _discard(partial)
            raise

    def list_dir(self, remote_dir: str) -> tuple[RemoteEntry, ...]:
        """Names and sizes. ``.`` and ``..`` are omitted. ``remote_dir`` must be a directory."""
        handle = self._opendir(remote_dir)
        found: list[RemoteEntry] = []
        try:
            for _ in range(4096):
                batch = self._readdir(handle)
                if batch is None:
                    break
                found.extend(batch)
            else:
                raise SftpError("sftp response is invalid")
        finally:
            self._quiet_close(handle)
        return tuple(entry for entry in found if entry.name not in {".", ".."})

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        for stream in (self._stdin, self._stdout):
            try:
                stream.close()
            except OSError:
                pass
        process = self._process
        if process is not None:
            try:
                process.kill()
            except OSError:
                pass
            try:
                process.wait(timeout=2)
            except Exception:
                pass
        cleanup = self._cleanup
        if cleanup is not None:
            try:
                cleanup()
            except Exception:
                pass

    def _reject_directory(self, remote: str) -> None:
        try:
            handle = self._opendir(remote)
        except SftpError as exc:
            if exc.reason in {"cancelled", "timeout", "sftp connection closed"}:
                raise
            return
        self._quiet_close(handle)
        raise SftpError("not a directory")

    def _commit_rename(self, partial: str, remote: str) -> None:
        code, message = self._rename(partial, remote)
        if code == _OK:
            return
        # Version 3 rename does not replace a name that is already there.
        removed, _remove_message = self._remove(remote)
        if removed != _OK:
            raise SftpError(message or "rename failed")
        code, message = self._rename(partial, remote)
        if code != _OK:
            raise SftpError(message or "rename failed")

    def _open(self, path: str, flags: int) -> bytes:
        body = bytes([_OPEN]) + _pack_str(path) + struct.pack(">II", flags, 0)
        return self._take_handle(self._request(body))

    def _opendir(self, path: str) -> bytes:
        return self._take_handle(self._request(bytes([_OPENDIR]) + _pack_str(path)))

    def _write(self, handle: bytes, offset: int, data: bytes) -> None:
        body = bytes([_WRITE]) + _pack_bytes(handle) + struct.pack(">Q", offset) + _pack_bytes(data)
        self._expect_ok(self._request(body))

    def _read_chunk(self, handle: bytes, offset: int) -> bytes | None:
        body = bytes([_READ]) + _pack_bytes(handle) + struct.pack(">QI", offset, _CHUNK)
        reply = self._request(body)
        if reply[0] == _STATUS:
            code, message = self._status(reply)
            if code == _EOF:
                return None
            raise SftpError(message or "sftp request failed")
        if reply[0] != _DATA:
            raise SftpError("sftp response is invalid")
        data, _pos = _unpack_bytes(reply, 5)
        return data

    def _readdir(self, handle: bytes) -> tuple[RemoteEntry, ...] | None:
        reply = self._request(bytes([_READDIR]) + _pack_bytes(handle))
        if reply[0] == _STATUS:
            code, message = self._status(reply)
            if code == _EOF:
                return None
            raise SftpError(message or "sftp request failed")
        if reply[0] != _NAME or len(reply) < 9:
            raise SftpError("sftp response is invalid")
        count = struct.unpack(">I", reply[5:9])[0]
        pos = 9
        entries: list[RemoteEntry] = []
        for _ in range(count):
            name, pos = _unpack_str(reply, pos)
            _longname, pos = _unpack_str(reply, pos)
            size, pos = _unpack_attrs(reply, pos)
            entries.append(RemoteEntry(name, size))
        return tuple(entries)

    def _close_handle(self, handle: bytes) -> None:
        self._expect_ok(self._request(bytes([_CLOSE]) + _pack_bytes(handle)))

    def _remove(self, path: str) -> tuple[int, str]:
        return self._status(self._request(bytes([_REMOVE]) + _pack_str(path)))

    def _rename(self, old: str, new: str) -> tuple[int, str]:
        return self._status(self._request(bytes([_RENAME]) + _pack_str(old) + _pack_str(new)))

    def _take_handle(self, reply: bytes) -> bytes:
        if reply[0] == _STATUS:
            _code, message = self._status(reply)
            raise SftpError(message or "sftp request failed")
        if reply[0] != _HANDLE:
            raise SftpError("sftp response is invalid")
        handle, _pos = _unpack_bytes(reply, 5)
        if handle == b"":
            raise SftpError("sftp response is invalid")
        return handle

    def _expect_ok(self, reply: bytes) -> None:
        code, message = self._status(reply)
        if code != _OK:
            raise SftpError(message or "sftp request failed")

    def _status(self, reply: bytes) -> tuple[int, str]:
        if not reply or reply[0] != _STATUS or len(reply) < 9:
            raise SftpError("sftp response is invalid")
        code = struct.unpack(">I", reply[5:9])[0]
        message = ""
        if len(reply) > 9:
            message, _pos = _unpack_str(reply, 9)
        return code, message

    def _request(self, body: bytes) -> bytes:
        self._ensure()
        self._next += 1
        request_id = self._next
        self._send(body[:1] + struct.pack(">I", request_id) + body[1:])
        reply = self._recv()
        if len(reply) < 5 or struct.unpack(">I", reply[1:5])[0] != request_id:
            raise SftpError("sftp response is invalid")
        return reply

    def _ensure(self) -> None:
        if self._ready:
            return
        self._send(bytes([_INIT]) + struct.pack(">I", 3))
        packet = self._recv()
        if len(packet) < 5 or packet[0] != _VERSION:
            raise SftpError("sftp handshake failed")
        version = struct.unpack(">I", packet[1:5])[0]
        if version < 3:
            raise SftpError("sftp version is unsupported")
        self._ready = True

    def _send(self, payload: bytes) -> None:
        if len(payload) > _MAX_PACKET:
            raise SftpError("sftp packet is too large")
        self._write_all(struct.pack(">I", len(payload)) + payload)

    def _recv(self) -> bytes:
        raw = self._read_exact(4)
        length = struct.unpack(">I", raw)[0]
        if length < 1 or length > _MAX_PACKET:
            raise SftpError("sftp packet is too large")
        return self._read_exact(length)

    def _write_all(self, data: bytes) -> None:
        view = memoryview(data)
        while view:
            self._guard()
            try:
                writable = select.select([], [self._stdin], [], min(0.2, self._remaining()))[1]
            except (OSError, ValueError):
                raise SftpError("sftp connection closed") from None
            if not writable:
                continue
            try:
                written = self._stdin.write(view)
            except (OSError, ValueError):
                raise SftpError("sftp connection closed") from None
            if not written:
                raise SftpError("sftp connection closed")
            view = view[written:]
        try:
            self._stdin.flush()
        except OSError:
            raise SftpError("sftp connection closed") from None

    def _read_exact(self, count: int) -> bytes:
        chunks: list[bytes] = []
        left = count
        while left:
            self._guard()
            try:
                ready = select.select([self._stdout], [], [], min(0.2, self._remaining()))[0]
            except (OSError, ValueError):
                raise SftpError("sftp connection closed") from None
            if not ready:
                continue
            try:
                block = self._stdout.read(left)
            except (OSError, ValueError):
                raise SftpError("sftp connection closed") from None
            if not block:
                raise SftpError("sftp connection closed")
            chunks.append(block)
            left -= len(block)
        return b"".join(chunks)

    def _guard(self) -> None:
        cancel = self._cancel
        if cancel is not None and bool(getattr(cancel, "cancelled", False)):
            raise SftpError("cancelled")
        if self._remaining() <= 0:
            raise SftpError("timeout")

    def _remaining(self) -> float:
        if self._deadline is None:
            return 30
        return self._deadline - time.monotonic()

    def _allow_cleanup(self) -> None:
        # A timed-out call still gets a short window to remove the partial.
        self._cancel = None
        self._deadline = time.monotonic() + 0.5

    def _quiet_close(self, handle: bytes) -> None:
        if not self._ready:
            return
        try:
            self._close_handle(handle)
        except Exception:
            return

    def _quiet_remove(self, path: str) -> None:
        if not self._ready:
            return
        try:
            self._remove(path)
        except Exception:
            return


def _pack_str(text: str) -> bytes:
    return _pack_bytes(text.encode("utf-8"))


def _pack_bytes(raw: bytes) -> bytes:
    return struct.pack(">I", len(raw)) + raw


def _unpack_bytes(packet: bytes, pos: int) -> tuple[bytes, int]:
    if pos + 4 > len(packet):
        raise SftpError("sftp response is invalid")
    length = struct.unpack(">I", packet[pos : pos + 4])[0]
    pos += 4
    if length > _MAX_PACKET or pos + length > len(packet):
        raise SftpError("sftp response is invalid")
    return packet[pos : pos + length], pos + length


def _unpack_str(packet: bytes, pos: int) -> tuple[str, int]:
    raw, pos = _unpack_bytes(packet, pos)
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise SftpError("sftp name is invalid") from None
    return text, pos


def _unpack_attrs(packet: bytes, pos: int) -> tuple[int, int]:
    if pos + 4 > len(packet):
        raise SftpError("sftp response is invalid")
    flags = struct.unpack(">I", packet[pos : pos + 4])[0]
    pos += 4
    size = 0
    if flags & _ATTR_SIZE:
        if pos + 8 > len(packet):
            raise SftpError("sftp response is invalid")
        size = struct.unpack(">Q", packet[pos : pos + 8])[0]
        pos += 8
    if flags & 0x2:
        pos += 8
    if flags & 0x4:
        pos += 4
    if flags & 0x8:
        pos += 8
    if flags & 0x80000000:
        if pos + 4 > len(packet):
            raise SftpError("sftp response is invalid")
        count = struct.unpack(">I", packet[pos : pos + 4])[0]
        pos += 4
        for _ in range(count):
            _name, pos = _unpack_bytes(packet, pos)
            _value, pos = _unpack_bytes(packet, pos)
    if pos > len(packet):
        raise SftpError("sftp response is invalid")
    return size, pos


def _discard(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        return
