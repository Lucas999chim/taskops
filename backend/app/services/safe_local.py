"""Open local files beneath a trusted root without following symlinks.

The connection broker runs as the worker account (often root), while the task
script runs as the unprivileged operator account and can create, delete, and
relink files inside its work directory. A path that was checked and then opened
by name is therefore a TOCTOU hole: the script can swap a regular file for a
symlink between the check and the open.

Every helper here walks from an already-open root directory with
``O_NOFOLLOW | O_DIRECTORY`` and opens the final component with ``O_NOFOLLOW``.
Writes use a random ``O_CREAT | O_EXCL | O_NOFOLLOW`` file in the destination
directory and rename it with dir file descriptors, so neither a planted
``name.partial`` symlink nor a swapped file is ever followed.
"""

from __future__ import annotations

import os
import secrets
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_READ_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
_CREATE_FLAGS = (
    os.O_WRONLY
    | os.O_CREAT
    | os.O_EXCL
    | os.O_NOFOLLOW
    | os.O_CLOEXEC
)


class UnsafeLocalPath(Exception):
    """A local path escapes its root, is missing, or is a symlink."""

    def __init__(self, reason: str = "local path is not safe") -> None:
        self.reason = reason
        super().__init__(reason)


def relative_parts(root: Path, target: Path) -> tuple[str, ...]:
    """Return ``target`` relative to ``root`` without resolving symlinks.

    Both paths are compared lexically. ``..`` is rejected rather than
    collapsed, because the caller has already chosen a root.
    """
    try:
        relative = target.relative_to(root)
    except ValueError:
        raise UnsafeLocalPath("local path is outside the attempt work directory") from None
    parts = relative.parts
    if not parts:
        raise UnsafeLocalPath("local path is required")
    if any(part in {"", ".", ".."} for part in parts):
        raise UnsafeLocalPath("local path is outside the attempt work directory")
    return parts


def _open_root(root: Path) -> int:
    try:
        return os.open(root, _DIR_FLAGS)
    except OSError:
        raise UnsafeLocalPath("local path is outside the attempt work directory") from None


def _walk(root_fd: int, parts: tuple[str, ...], *, create: bool) -> int:
    """Open ``parts`` below ``root_fd``, creating directories when asked."""
    fd = os.dup(root_fd)
    try:
        for part in parts:
            if create:
                try:
                    os.mkdir(part, 0o755, dir_fd=fd)
                except FileExistsError:
                    pass
            try:
                next_fd = os.open(part, _DIR_FLAGS, dir_fd=fd)
            except OSError:
                raise UnsafeLocalPath("local directory is not safe") from None
            os.close(fd)
            fd = next_fd
        return fd
    except BaseException:
        os.close(fd)
        raise


def open_read(root: Path, target: Path) -> BinaryIO:
    """Open an existing regular file below ``root`` for reading.

    The final component is opened with ``O_NOFOLLOW``, and the descriptor is
    handed to the caller. No later path-based open happens.
    """
    parts = relative_parts(root, target)
    root_fd = _open_root(root)
    try:
        directory = _walk(root_fd, parts[:-1], create=False)
    finally:
        os.close(root_fd)
    try:
        try:
            fd = os.open(parts[-1], _READ_FLAGS, dir_fd=directory)
        except FileNotFoundError:
            raise UnsafeLocalPath("local file is missing") from None
        except OSError:
            raise UnsafeLocalPath("local file is not safe") from None
        try:
            mode = os.fstat(fd).st_mode
            if not stat.S_ISREG(mode):
                raise UnsafeLocalPath("local file is not a regular file")
            return os.fdopen(fd, "rb")
        except BaseException:
            os.close(fd)
            raise
    finally:
        os.close(directory)


@dataclass
class AtomicWrite:
    """A random temporary file in the destination directory.

    ``commit`` fsyncs, closes, and renames the temporary file over the target
    using the same directory descriptor. ``abort`` removes it.
    """

    file: BinaryIO
    _directory: int
    _temporary: str
    _target: str
    _done: bool = False

    def commit(self) -> None:
        if self._done:
            return
        try:
            self.file.flush()
            os.fsync(self.file.fileno())
            self.file.close()
            os.replace(
                self._temporary,
                self._target,
                src_dir_fd=self._directory,
                dst_dir_fd=self._directory,
            )
            self._done = True
        except BaseException:
            try:
                self.file.close()
            except OSError:
                pass
            try:
                os.unlink(self._temporary, dir_fd=self._directory)
            except OSError:
                pass
            self._done = True
            raise
        finally:
            os.close(self._directory)

    def abort(self) -> None:
        if self._done:
            return
        self._done = True
        try:
            self.file.close()
        except OSError:
            pass
        try:
            os.unlink(self._temporary, dir_fd=self._directory)
        except OSError:
            pass
        finally:
            os.close(self._directory)


def atomic_write(root: Path, target: Path) -> AtomicWrite:
    """Create a safe temporary file next to ``target`` and return a writer."""
    parts = relative_parts(root, target)
    root_fd = _open_root(root)
    try:
        directory = _walk(root_fd, parts[:-1], create=True)
    finally:
        os.close(root_fd)
    temporary = f"taskops-{secrets.token_hex(16)}.partial"
    try:
        fd = os.open(temporary, _CREATE_FLAGS, 0o644, dir_fd=directory)
    except OSError:
        os.close(directory)
        raise UnsafeLocalPath("local file is not safe") from None
    try:
        os.fchmod(fd, 0o644)
        return AtomicWrite(
            file=os.fdopen(fd, "wb"),
            _directory=directory,
            _temporary=temporary,
            _target=parts[-1],
        )
    except BaseException:
        os.close(fd)
        os.close(directory)
        raise
