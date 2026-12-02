"""Attempt log files.

The stored path stays ``logs/{dag_id}/{run_id}/{attempt_id}.log``. The file
itself is created under ``Settings.log_dir`` when an attempt executes.

Each line written here has an Airflow-style prefix::

    [2026-10-16T05:55:01.123Z] INFO - message

The level is ``DEBUG``, ``INFO``, ``WARN``, or ``ERROR``. ``append_log``
puts that prefix on every physical line. Command output captured for an
attempt is written the same way. ``download=true`` returns this file
unchanged. A file from before prefixes existed is still plain text: a line
that does not match is the message itself.

Reads use a byte offset. ``next_offset`` is the next byte index, and ``eof``
is true when that index is at the current end of the file. A slice that is
not at eof stops on a UTF-8 character boundary.
"""

from __future__ import annotations

import os
import re
import threading
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import BinaryIO, Literal

from app.config import BACKEND_ROOT, get_settings

# One continue-read returns at most this many bytes.
LOG_READ_LIMIT = 65536

LogLevel = Literal["DEBUG", "INFO", "WARN", "ERROR"]
_LEVELS: tuple[LogLevel, ...] = ("DEBUG", "INFO", "WARN", "ERROR")
_WRITE_LOCK = threading.Lock()
_REDACT_LOCK = threading.Lock()
_REDACT: dict[int, frozenset[str]] = {}
_REDACT_MIN = 4
# Flush a child line that never sees a newline so one huge write cannot grow
# without bound. The cut is on a UTF-8 boundary.
_MAX_PENDING = 1_048_576

_LOG_TRUNCATED = "Log truncated; further output dropped."

# Keep this in sync with frontend/lib/logLines.ts.
LOG_PREFIX = re.compile(
    r"^\[(?P<timestamp>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\] "
    r"(?P<level>DEBUG|INFO|WARN|ERROR) - (?P<message>.*)\Z"
)


def log_root() -> Path:
    """Directory that holds every attempt log tree ``{dag}/{run}/{attempt}.log``."""
    root = Path(get_settings().log_dir)
    if not root.is_absolute():
        root = BACKEND_ROOT / root
    return root


def attempt_log_file(dag_id: int, run_id: int, attempt_id: int) -> Path:
    return log_root() / str(dag_id) / str(run_id) / f"{attempt_id}.log"


def log_timestamp(now: datetime | None = None) -> str:
    """UTC timestamp used in the log prefix, with millisecond precision."""
    moment = datetime.now(timezone.utc) if now is None else now
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    else:
        moment = moment.astimezone(timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def log_time_bounds(path: Path) -> tuple[str | None, str | None]:
    """First and last prefixed timestamps in an attempt log.

    A missing or empty file has neither. Only the head and tail are read.
    """
    try:
        size = path.stat().st_size
    except OSError:
        return None, None
    if size <= 0:
        return None, None
    with path.open("rb") as handle:
        head = handle.read(4096)
        if size > 8192:
            handle.seek(size - 8192)
            tail = handle.read()
            drop_partial = True
        else:
            tail = head if size <= 4096 else head + handle.read()
            drop_partial = False
    first = _stamps(head, drop_partial_first=False)
    last = _stamps(tail, drop_partial_first=drop_partial)
    started = first[0] if first else None
    finished = last[-1] if last else started
    return started, finished


def _stamps(raw: bytes, *, drop_partial_first: bool) -> list[str]:
    lines = raw.decode("utf-8", errors="replace").splitlines()
    if drop_partial_first and lines:
        lines = lines[1:]
    found: list[str] = []
    for line in lines:
        match = LOG_PREFIX.fullmatch(line)
        if match is not None:
            found.append(match.group("timestamp"))
    return found


def log_message(line: str) -> str:
    """Return the message from a prefixed line, or the line when it is plain."""
    match = LOG_PREFIX.fullmatch(line)
    if match is None:
        return line
    return match.group("message")


@contextmanager
def redacting(values: Iterable[str]) -> Iterator[None]:
    token = object()
    key = id(token)
    chosen = frozenset(value for value in values if value)
    with _REDACT_LOCK:
        _REDACT[key] = chosen
    try:
        yield
    finally:
        with _REDACT_LOCK:
            _REDACT.pop(key, None)


def redact(text: str) -> str:
    with _REDACT_LOCK:
        secrets = {value for values in _REDACT.values() for value in values}
    if not secrets or text == "":
        return text
    ordered = sorted((value for value in secrets if len(value) >= _REDACT_MIN), key=len, reverse=True)
    for secret in ordered:
        text = text.replace(secret, "***")
    short = {value for value in secrets if len(value) < _REDACT_MIN}
    if not short:
        return text
    lines: list[str] = []
    for line in text.splitlines(keepends=True):
        body = line
        ending = ""
        if body.endswith("\r\n"):
            ending = "\r\n"
            body = body[:-2]
        elif body.endswith("\n") or body.endswith("\r"):
            ending = body[-1]
            body = body[:-1]
        if body.strip() in short:
            lines.append("***" + ending)
        else:
            lines.append(line)
    return "".join(lines)


def append_log(path: Path, text: str, *, level: LogLevel = "INFO") -> None:
    """Append ``text`` as prefixed lines.

    An empty string still creates the file and writes nothing. Every other
    value becomes one prefixed line per physical line, including a blank
    line when ``text`` is a newline. The level defaults to ``INFO``.
    """
    if level not in _LEVELS:
        raise ValueError(f"log level must be one of {', '.join(_LEVELS)}")
    if text == "":
        path.parent.mkdir(parents=True, exist_ok=True)
        with _WRITE_LOCK:
            path.open("a", encoding="utf-8").close()
        return
    _write_payload(path, _prefixed(text, level))


def _prefixed(text: str, level: LogLevel) -> str:
    stamp = log_timestamp()
    return "".join(f"[{stamp}] {level} - {line}\n" for line in redact(text).splitlines())


def _write_payload(path: Path, payload: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with _WRITE_LOCK:
        with path.open("a", encoding="utf-8") as handle:
            handle.write(payload)


@dataclass
class _Quota:
    left: int
    truncated: bool = False

    def write(self, path: Path, payload: str) -> None:
        if self.truncated:
            return
        size = len(payload.encode("utf-8"))
        if size > self.left:
            self.truncated = True
            append_log(path, _LOG_TRUNCATED, level="WARN")
            return
        self.left -= size
        _write_payload(path, payload)


@contextmanager
def logged_stdout(path: Path, *, level: LogLevel = "INFO") -> Iterator[BinaryIO]:
    """Yield a binary pipe for a child process.

    Each line the child writes is appended to ``path`` with ``level``. The caller
    must let this context exit after the child has exited so the pipe closes and
    the remaining bytes are written.
    """
    if level not in _LEVELS:
        raise ValueError(f"log level must be one of {', '.join(_LEVELS)}")
    read_fd, write_fd = os.pipe()
    os.set_inheritable(read_fd, False)
    writer = os.fdopen(write_fd, "wb", buffering=0)
    errors: list[BaseException] = []
    written = path.stat().st_size if path.is_file() else 0
    quota = _Quota(left=get_settings().operator_log_max_bytes - written)

    def drain() -> None:
        try:
            with os.fdopen(read_fd, "rb", buffering=0) as reader:
                pending = bytearray()
                while True:
                    chunk = reader.read(8192)
                    if not chunk:
                        break
                    pending.extend(chunk)
                    pending = _emit_pending(path, pending, level, quota, flush=False)
                if pending:
                    _emit_pending(path, pending, level, quota, flush=True)
        except BaseException as exc:
            errors.append(exc)

    thread = threading.Thread(target=drain, name="attempt-log", daemon=True)
    thread.start()
    try:
        yield writer
    finally:
        try:
            writer.close()
        finally:
            thread.join()
            if errors:
                raise errors[0]


def _emit_pending(
    path: Path,
    pending: bytearray,
    level: LogLevel,
    quota: _Quota,
    *,
    flush: bool,
) -> bytearray:
    while True:
        newline = pending.find(b"\n")
        if newline < 0:
            break
        raw = bytes(pending[:newline])
        del pending[: newline + 1]
        _write_raw_line(path, raw, level, quota)
    if flush:
        if pending:
            _write_raw_line(path, bytes(pending), level, quota)
        return bytearray()
    if len(pending) < _MAX_PENDING:
        return pending
    chunk = _utf8_boundary(bytes(pending))
    if not chunk:
        chunk = bytes(pending)
    del pending[: len(chunk)]
    _write_raw_line(path, chunk, level, quota)
    return pending


def _write_raw_line(path: Path, raw: bytes, level: LogLevel, quota: _Quota) -> None:
    text = raw.decode("utf-8", errors="replace").rstrip("\r")
    quota.write(path, _prefixed(text if text else "\n", level))


def read_log_slice(
    dag_id: int,
    run_id: int,
    attempt_id: int,
    offset: int,
    limit: int | None = None,
) -> tuple[str, int, bool]:
    """Return ``(content, next_offset, eof)`` from a byte ``offset``.

    ``offset`` is a byte index, not a line index. ``next_offset`` is the byte
    index to pass on the next read. ``eof`` reflects the file size at read
    time; a later append makes the following read return the new bytes.
    """
    if offset < 0:
        raise ValueError("offset must be a byte offset >= 0")
    if limit is None:
        limit = LOG_READ_LIMIT
    path = attempt_log_file(dag_id, run_id, attempt_id)
    if not path.is_file():
        return "", 0, True
    size = path.stat().st_size
    if offset >= size:
        return "", size, True
    with path.open("rb") as handle:
        handle.seek(offset)
        data = handle.read(limit)
    end = offset + len(data)
    eof = end >= path.stat().st_size
    if not eof:
        trimmed = _utf8_boundary(data)
        if trimmed:
            data = trimmed
            end = offset + len(data)
    return data.decode("utf-8", errors="replace"), end, eof


def _utf8_boundary(data: bytes) -> bytes:
    """Drop a trailing incomplete UTF-8 sequence.

    Returns ``b""`` when ``data`` contains no complete character. Callers
    keep the original bytes in that case so the offset still advances.
    """
    if not data:
        return data
    index = len(data) - 1
    while index >= 0 and (data[index] & 0xC0) == 0x80:
        index -= 1
    if index < 0:
        return b""
    lead = data[index]
    if lead < 0x80:
        return data
    if (lead & 0xE0) == 0xC0:
        need = 2
    elif (lead & 0xF0) == 0xE0:
        need = 3
    elif (lead & 0xF8) == 0xF0:
        need = 4
    else:
        return data
    if len(data) - index < need:
        return data[:index]
    return data
