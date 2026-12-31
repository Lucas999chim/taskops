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
LogChannel = Literal["user", "technical"]
_LEVELS: tuple[LogLevel, ...] = ("DEBUG", "INFO", "WARN", "ERROR")
_CHANNELS: tuple[LogChannel, ...] = ("user", "technical")
_PROTOCOL_LINE_PREFIXES: tuple[str, ...] = ("XCOM ", "BRANCH ")
_WRITE_LOCK = threading.Lock()
# Redaction is scoped to the thread that opened ``redacting``. Parallel node
# runners are separate processes, but a worker may still evaluate control
# nodes and spawn children from more than one slot thread; a thread-local
# scope means one node's secret can never redact another node's log.
_REDACT_LOCAL = threading.local()
_REDACT_MIN = 4
# Flush a child line that never sees a newline so one huge write cannot grow
# without bound. The cut is on a UTF-8 boundary.
_MAX_PENDING = 1_048_576

_LOG_TRUNCATED = "Log truncated; further output dropped."

# Keep this in sync with frontend/lib/logLines.ts.
LOG_PREFIX = re.compile(
    r"^\[(?P<timestamp>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\] "
    r"(?P<level>DEBUG|INFO|WARN|ERROR)(?: \[(?P<channel>USER|TECH)\])? - (?P<message>.*)\Z"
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


def _head_and_tail(path: Path) -> tuple[bytes, bytes, bool] | None:
    """Read the head and the tail of a log in one open, or ``None``.

    The list endpoints need the first and last timestamps together with the
    last error message for every row. Reading both regions once keeps that at
    one stat and one open per row instead of three.
    """
    try:
        size = path.stat().st_size
    except OSError:
        return None
    if size <= 0:
        return None
    with path.open("rb") as handle:
        head = handle.read(4096)
        if size > 8192:
            handle.seek(size - 8192)
            return head, handle.read(), True
        if size <= 4096:
            return head, head, False
        return head, head + handle.read(), False


def log_time_bounds(path: Path) -> tuple[str | None, str | None]:
    """First and last prefixed timestamps in an attempt log.

    A missing or empty file has neither. Only the head and tail are read.
    """
    parts = _head_and_tail(path)
    if parts is None:
        return None, None
    head, tail, drop_partial = parts
    first = _stamps(head, drop_partial_first=False)
    last = _stamps(tail, drop_partial_first=drop_partial)
    started = first[0] if first else None
    finished = last[-1] if last else started
    return started, finished


def log_error_summary(path: Path, *, max_chars: int = 240) -> str | None:
    """One-line failure summary from the tail of an attempt log.

    The last ``ERROR`` line wins. When the log has no prefixed error, the last
    non-empty line is used as-is, so plain output from an older file still
    explains the failure. Returns ``None`` for a missing or empty file.
    """
    parts = _head_and_tail(path)
    if parts is None:
        return None
    _head, tail, drop_partial = parts
    return _error_summary(tail, drop_partial=drop_partial, max_chars=max_chars)


def log_row_details(
    path: Path, *, max_chars: int = 240
) -> tuple[str | None, str | None, str | None]:
    """Timestamps and failure summary of one attempt log in one file open."""
    parts = _head_and_tail(path)
    if parts is None:
        return None, None, None
    head, tail, drop_partial = parts
    first = _stamps(head, drop_partial_first=False)
    last = _stamps(tail, drop_partial_first=drop_partial)
    started = first[0] if first else None
    finished = last[-1] if last else started
    return started, finished, _error_summary(tail, drop_partial=drop_partial, max_chars=max_chars)


def bounded_error_summary(
    summary: str | None, fallback: str | None = None, *, max_chars: int = 240
) -> str | None:
    """Normalize one failure summary and bound it to ``attempts.error_summary``.

    The log tail wins; ``fallback`` is an engine cause used when the file has
    no text. Whitespace is collapsed so the column always holds one line, and
    a value longer than ``max_chars`` ends with an ellipsis.
    """
    chosen = summary or fallback
    if not chosen:
        return None
    single = " ".join(chosen.split())
    if not single:
        return None
    if len(single) <= max_chars:
        return single
    return single[: max_chars - 1].rstrip() + "…"


def attempt_error_summary(
    dag_id: int,
    run_id: int,
    attempt_id: int,
    *,
    fallback: str | None = None,
    max_chars: int = 240,
) -> str | None:
    """Failure summary to store on the attempt row.

    The tail of the attempt log carries the operator's own message, so it wins.
    A missing or empty file falls back to the engine cause (for example
    ``timeout``). The result always fits the bounded column.
    """
    return bounded_error_summary(
        log_error_summary(
            attempt_log_file(dag_id, run_id, attempt_id), max_chars=max_chars
        ),
        fallback,
        max_chars=max_chars,
    )


def _error_summary(raw: bytes, *, drop_partial: bool, max_chars: int) -> str | None:
    lines = raw.decode("utf-8", errors="replace").splitlines()
    if drop_partial and lines:
        lines = lines[1:]
    errors: list[str] = []
    messages: list[str] = []
    for line in lines:
        match = LOG_PREFIX.fullmatch(line)
        if match is not None:
            message = match.group("message").strip()
            if match.group("level") == "ERROR" and message:
                errors.append(message)
            if message:
                messages.append(message)
        else:
            plain = line.strip()
            if plain:
                messages.append(plain)
    chosen = errors[-1] if errors else (messages[-1] if messages else None)
    if not chosen:
        return None
    single = " ".join(chosen.split())
    if len(single) <= max_chars:
        return single
    return single[: max_chars - 1].rstrip() + "…"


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


def log_channel(line: str) -> LogChannel:
    """Return the channel for one physical log line.

    Fail-closed default: only lines carrying the explicit ``[USER]`` tag are
    classified as ``"user"``. Any ``[TECH]``, untagged, or legacy plain-text
    line is classified as ``"technical"`` so legacy logs never leak to Runners.
    """
    match = LOG_PREFIX.fullmatch(line)
    if match is not None and match.group("channel") == "USER":
        return "user"
    return "technical"


def filter_user_log_lines(text: str) -> str:
    """Keep only lines explicitly tagged as ``[USER]``. Fail-closed."""
    if not text:
        return ""
    kept = [
        line
        for line in text.splitlines()
        if log_channel(line) == "user"
    ]
    if not kept:
        return ""
    return "\n".join(kept) + "\n"


_TECH_LIFECYCLE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"^operator\s+\S+\s+node(?:\s|$)", re.I),
    re.compile(r"^running\s", re.I),
    re.compile(r"^started\s", re.I),
    re.compile(r"^(?:cancelled|skipped)(?:\s|:|$)", re.I),
    re.compile(r"^[\w.-]+\s+failed\s*:", re.I),
    re.compile(r"^[\w.-]+\s+exited with code\b", re.I),
    re.compile(r"^connecting\s+\S+\s*:", re.I),
    re.compile(r"^control node reached the node runner\b", re.I),
    re.compile(r"^node runner internal error\b", re.I),
    # Absolute filesystem paths inside technical tracebacks/errors.
    re.compile(r"(?:^|[\s\"'(=])(?:/[\w.@+-]+){2,}", re.I),
    re.compile(r"[A-Za-z]:\\\\(?:[\w. -]+\\\\)+[\w. -]+"),
)


def sanitize_log_text_no_dag(
    text: str,
    *,
    node_ids: Iterable[str] = (),
    operators: Iterable[str] = (),
    labels: Iterable[str] = (),
) -> str:
    """Strip node topology, operator names, commands, and paths from technical log lines.

    ``[USER]`` lines are always kept verbatim: they are the run output the
    caller is allowed to read. Technical lines are dropped when their message
    matches an engine lifecycle header or when the line mentions a known node
    id, node label, or operator name. This removes lines such as
    ``operator bash node secret_step`` and ``running bash: echo ...`` without
    hiding unrelated technical output.
    """
    if not text:
        return text
    tokens = sorted(
        {
            value.strip()
            for value in (*node_ids, *operators, *labels)
            if isinstance(value, str) and value.strip()
        },
        key=len,
        reverse=True,
    )
    token_re = None
    if tokens:
        token_re = re.compile(
            r"(?<![A-Za-z0-9_])(?:"
            + "|".join(re.escape(token) for token in tokens)
            + r")(?![A-Za-z0-9_])"
        )
    kept: list[str] = []
    for line in text.splitlines():
        if log_channel(line) == "user":
            kept.append(line)
            continue
        message = log_message(line)
        if any(pattern.search(message) for pattern in _TECH_LIFECYCLE_PATTERNS):
            continue
        if token_re is not None and token_re.search(line):
            continue
        kept.append(line)
    if not kept:
        return ""
    return "\n".join(kept) + "\n"


class LogMasker:
    """Secrets registered while a process is already logging.

    A fixed ``redacting`` scope covers values known before the child starts.
    The connection broker learns a password only when a script asks for that
    connection, so it adds it to a masker the log drain thread already holds.
    Reads take a lock and a snapshot: the drain thread and the broker thread
    never see a half-updated set.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._values: frozenset[str] = frozenset()

    def add(self, values: Iterable[str | None]) -> None:
        fresh: set[str] = set()
        for value in values:
            if not value:
                continue
            fresh.add(value)
            # A private key is decrypted as one multi-line value, but child
            # stdout is masked line by line. Register non-empty body lines too,
            # skipping the PEM header/footer and trivially short fragments.
            if "\n" not in value:
                continue
            for line in value.splitlines():
                fragment = line.strip()
                if len(fragment) < 4:
                    continue
                if fragment.startswith("-----BEGIN ") or fragment.startswith("-----END "):
                    continue
                fresh.add(fragment)
        if not fresh:
            return
        with self._lock:
            self._values = self._values | frozenset(fresh)

    def snapshot(self) -> frozenset[str]:
        with self._lock:
            return self._values

    def __repr__(self) -> str:
        return "LogMasker()"


@contextmanager
def using_masker(masker: LogMasker | None) -> Iterator[None]:
    """Make ``masker`` visible to log lines written by this thread."""
    previous = getattr(_REDACT_LOCAL, "masker", None)
    _REDACT_LOCAL.masker = masker
    try:
        yield
    finally:
        _REDACT_LOCAL.masker = previous


def _thread_redactions() -> frozenset[str]:
    """Redaction values visible to the calling thread."""
    values: frozenset[str] = getattr(_REDACT_LOCAL, "values", frozenset())
    masker: LogMasker | None = getattr(_REDACT_LOCAL, "masker", None)
    if masker is not None:
        values = values | masker.snapshot()
    return values


@contextmanager
def redacting(values: Iterable[str]) -> Iterator[None]:
    """Redact ``values`` for log lines written by this thread.

    Nested scopes are additive and restored on exit. A thread that writes a
    node's log inherits the scope it was started in (see ``logged_stdout``),
    so concurrent slots never share or overwrite each other's secrets.
    """
    previous = _thread_redactions()
    _REDACT_LOCAL.values = previous | frozenset(value for value in values if value)
    try:
        yield
    finally:
        _REDACT_LOCAL.values = previous


def redact(text: str) -> str:
    secrets = _thread_redactions()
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


def append_log(
    path: Path,
    text: str,
    *,
    level: LogLevel = "INFO",
    channel: LogChannel = "technical",
) -> None:
    """Append ``text`` as prefixed lines.

    An empty string still creates the file and writes nothing. Every other
    value becomes one prefixed line per physical line, including a blank
    line when ``text`` is a newline. The level defaults to ``INFO`` and the
    channel defaults to ``technical`` (fail-closed).
    """
    if level not in _LEVELS:
        raise ValueError(f"log level must be one of {', '.join(_LEVELS)}")
    if channel not in _CHANNELS:
        raise ValueError(f"log channel must be one of {', '.join(_CHANNELS)}")
    if text == "":
        path.parent.mkdir(parents=True, exist_ok=True)
        with _WRITE_LOCK:
            path.open("a", encoding="utf-8").close()
        return
    _write_payload(path, _prefixed(text, level, channel=channel))


def _prefixed(
    text: str,
    level: LogLevel,
    *,
    channel: LogChannel = "technical",
    demote_protocol_lines: bool = False,
) -> str:
    stamp = log_timestamp()
    out: list[str] = []
    for line in redact(text).splitlines():
        effective = channel
        if (
            effective == "user"
            and demote_protocol_lines
            and line.startswith(_PROTOCOL_LINE_PREFIXES)
        ):
            effective = "technical"
        tag = " [USER]" if effective == "user" else ""
        out.append(f"[{stamp}] {level}{tag} - {line}\n")
    return "".join(out)


def _write_payload(path: Path, payload: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with _WRITE_LOCK:
        with path.open("a", encoding="utf-8") as handle:
            handle.write(payload)


class _Quota:
    def __init__(self, left: int) -> None:
        self._lock = threading.Lock()
        self.left = left
        self.truncated = False

    def write(self, path: Path, payload: str) -> None:
        with self._lock:
            if self.truncated:
                return
            size = len(payload.encode("utf-8"))
            if size > self.left:
                self.truncated = True
                append_log(path, _LOG_TRUNCATED, level="WARN", channel="technical")
                return
            self.left -= size
            _write_payload(path, payload)


def _start_drain(
    path: Path,
    *,
    level: LogLevel,
    channel: LogChannel,
    quota: _Quota,
    masker: LogMasker | None,
    demote_protocol_lines: bool,
) -> tuple[BinaryIO, threading.Thread, list[BaseException]]:
    read_fd, write_fd = os.pipe()
    os.set_inheritable(read_fd, False)
    writer = os.fdopen(write_fd, "wb", buffering=0)
    errors: list[BaseException] = []
    inherited = _thread_redactions()

    def drain() -> None:
        # A new thread starts with an empty thread-local scope. Re-enter the
        # scope captured when the pipe was opened so child output keeps the
        # same redaction as the operator thread that spawned it. The masker is
        # shared, so a broker thread can add a secret after the drain started.
        with using_masker(masker), redacting(inherited):
            try:
                with os.fdopen(read_fd, "rb", buffering=0) as reader:
                    pending = bytearray()
                    while True:
                        chunk = reader.read(8192)
                        if not chunk:
                            break
                        pending.extend(chunk)
                        pending = _emit_pending(
                            path,
                            pending,
                            level,
                            quota,
                            flush=False,
                            channel=channel,
                            demote_protocol_lines=demote_protocol_lines,
                        )
                    if pending:
                        _emit_pending(
                            path,
                            pending,
                            level,
                            quota,
                            flush=True,
                            channel=channel,
                            demote_protocol_lines=demote_protocol_lines,
                        )
            except BaseException as exc:
                errors.append(exc)

    thread = threading.Thread(target=drain, name="attempt-log", daemon=True)
    thread.start()
    return writer, thread, errors


@contextmanager
def logged_stdout(
    path: Path,
    *,
    level: LogLevel = "INFO",
    channel: LogChannel = "technical",
    masker: LogMasker | None = None,
    demote_protocol_lines: bool = False,
) -> Iterator[BinaryIO]:
    """Yield a binary pipe for a child process.

    Each line the child writes is appended to ``path`` with ``level`` and
    ``channel``. The caller must let this context exit after the child has
    exited so the pipe closes and the remaining bytes are written.
    """
    if level not in _LEVELS:
        raise ValueError(f"log level must be one of {', '.join(_LEVELS)}")
    if channel not in _CHANNELS:
        raise ValueError(f"log channel must be one of {', '.join(_CHANNELS)}")
    written = path.stat().st_size if path.is_file() else 0
    quota = _Quota(left=get_settings().operator_log_max_bytes - written)
    writer, thread, errors = _start_drain(
        path,
        level=level,
        channel=channel,
        quota=quota,
        masker=masker,
        demote_protocol_lines=demote_protocol_lines,
    )
    try:
        yield writer
    finally:
        try:
            writer.close()
        finally:
            thread.join()
            if errors:
                raise errors[0]


@contextmanager
def logged_streams(
    path: Path,
    *,
    stdout_level: LogLevel = "INFO",
    stderr_level: LogLevel = "INFO",
    masker: LogMasker | None = None,
    demote_protocol_lines: bool = True,
) -> Iterator[tuple[BinaryIO, BinaryIO]]:
    """Yield ``(stdout_pipe, stderr_pipe)`` sharing one byte quota.

    User script stdout is tagged ``channel="user"`` (with optional demotion of
    internal ``XCOM `` / ``BRANCH `` protocol lines back to ``technical``).
    Stderr is always tagged ``channel="technical"`` so tracebacks and shell
    internals never leak to Runners.
    """
    if stdout_level not in _LEVELS or stderr_level not in _LEVELS:
        raise ValueError(f"log level must be one of {', '.join(_LEVELS)}")
    written = path.stat().st_size if path.is_file() else 0
    quota = _Quota(left=get_settings().operator_log_max_bytes - written)
    stdout_writer, stdout_thread, stdout_errors = _start_drain(
        path,
        level=stdout_level,
        channel="user",
        quota=quota,
        masker=masker,
        demote_protocol_lines=demote_protocol_lines,
    )
    stderr_writer, stderr_thread, stderr_errors = _start_drain(
        path,
        level=stderr_level,
        channel="technical",
        quota=quota,
        masker=masker,
        demote_protocol_lines=False,
    )
    try:
        yield stdout_writer, stderr_writer
    finally:
        try:
            try:
                stdout_writer.close()
            finally:
                stderr_writer.close()
        finally:
            try:
                stdout_thread.join()
            finally:
                stderr_thread.join()
            if stdout_errors:
                raise stdout_errors[0]
            if stderr_errors:
                raise stderr_errors[0]


def _emit_pending(
    path: Path,
    pending: bytearray,
    level: LogLevel,
    quota: _Quota,
    *,
    flush: bool,
    channel: LogChannel = "technical",
    demote_protocol_lines: bool = False,
) -> bytearray:
    while True:
        newline = pending.find(b"\n")
        if newline < 0:
            break
        raw = bytes(pending[:newline])
        del pending[: newline + 1]
        _write_raw_line(
            path,
            raw,
            level,
            quota,
            channel=channel,
            demote_protocol_lines=demote_protocol_lines,
        )
    if flush:
        if pending:
            _write_raw_line(
                path,
                bytes(pending),
                level,
                quota,
                channel=channel,
                demote_protocol_lines=demote_protocol_lines,
            )
        return bytearray()
    if len(pending) < _MAX_PENDING:
        return pending
    chunk = _utf8_boundary(bytes(pending))
    if not chunk:
        chunk = bytes(pending)
    del pending[: len(chunk)]
    _write_raw_line(
        path,
        chunk,
        level,
        quota,
        channel=channel,
        demote_protocol_lines=demote_protocol_lines,
    )
    return pending


def _write_raw_line(
    path: Path,
    raw: bytes,
    level: LogLevel,
    quota: _Quota,
    *,
    channel: LogChannel = "technical",
    demote_protocol_lines: bool = False,
) -> None:
    text = raw.decode("utf-8", errors="replace").rstrip("\r")
    quota.write(
        path,
        _prefixed(
            text if text else "\n",
            level,
            channel=channel,
            demote_protocol_lines=demote_protocol_lines,
        ),
    )


def read_log_tail(
    dag_id: int,
    run_id: int,
    attempt_id: int,
    limit: int,
    *,
    user_only: bool = False,
) -> tuple[str, bool, int]:
    """Return ``(content, truncated, size_bytes)`` from the end of a log.

    Used by the aggregated run-log endpoint, where one request reads every
    node and a large attempt must not exhaust memory. ``truncated`` is true
    when older bytes were dropped; the content then starts at the next full
    line so the first visible line is never a fragment.

    When ``user_only`` is true, only lines carrying ``[USER]`` are returned
    (fail-closed). The entire file is scanned in streaming fashion keeping only
    the trailing ``limit`` bytes of user lines, so trailing technical lines
    cannot crowd out earlier user output.
    """
    if limit <= 0:
        raise ValueError("limit must be positive")
    path = attempt_log_file(dag_id, run_id, attempt_id)
    if not path.is_file():
        return "", False, 0
    size = path.stat().st_size
    if size == 0:
        return "", False, 0
    if user_only:
        return _read_user_log_tail(path, limit)
    start = max(0, size - limit)
    with path.open("rb") as handle:
        handle.seek(start)
        data = handle.read()
    truncated = start > 0
    if truncated:
        newline = data.find(b"\n")
        if newline >= 0:
            data = data[newline + 1 :]
    return data.decode("utf-8", errors="replace"), truncated, size


def _read_user_log_tail(path: Path, limit: int) -> tuple[str, bool, int]:
    """Stream ``path`` and keep the last ``limit`` bytes of ``[USER]`` lines."""
    from collections import deque

    window: deque[bytes] = deque()
    kept_bytes = 0
    total_user_bytes = 0
    truncated = False
    with path.open("rb") as handle:
        for raw in handle:
            line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
            if log_channel(line) != "user":
                continue
            encoded = (line + "\n").encode("utf-8")
            total_user_bytes += len(encoded)
            if len(encoded) > limit:
                window.clear()
                kept_bytes = 0
                truncated = True
                continue
            window.append(encoded)
            kept_bytes += len(encoded)
            while kept_bytes > limit and window:
                dropped = window.popleft()
                kept_bytes -= len(dropped)
                truncated = True
    content = b"".join(window).decode("utf-8", errors="replace")
    return content, truncated, total_user_bytes


def read_user_log_full(dag_id: int, run_id: int, attempt_id: int) -> bytes:
    """Return all ``[USER]`` lines of an attempt log as UTF-8 bytes."""
    path = attempt_log_file(dag_id, run_id, attempt_id)
    if not path.is_file():
        return b""
    out: list[bytes] = []
    with path.open("rb") as handle:
        for raw in handle:
            line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
            if log_channel(line) == "user":
                out.append((line + "\n").encode("utf-8"))
    return b"".join(out)


def read_log_slice(
    dag_id: int,
    run_id: int,
    attempt_id: int,
    offset: int,
    limit: int | None = None,
    *,
    user_only: bool = False,
) -> tuple[str, int, bool]:
    """Return ``(content, next_offset, eof)`` from a byte ``offset``.

    ``offset`` is a byte index, not a line index. ``next_offset`` is the byte
    index to pass on the next read. ``eof`` reflects the file size at read
    time; a later append makes the following read return the new bytes.

    When ``user_only`` is true, the returned content contains only complete
    ``[USER]`` lines (fail-closed) while ``next_offset`` still tracks the
    underlying file byte position so incremental polling stays consistent.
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
        total_size = path.stat().st_size
        eof = end >= total_size
        if not eof:
            trimmed = _utf8_boundary(data)
            if trimmed:
                data = trimmed
                end = offset + len(data)
            if user_only:
                last_nl = data.rfind(b"\n")
                if last_nl >= 0:
                    data = data[: last_nl + 1]
                    end = offset + len(data)
                else:
                    # Single line exceeds ``limit``; scan forward to its newline
                    # (bounded by ``_MAX_PENDING``) so a valid ``[USER]`` line is
                    # never split and discarded by the fail-closed parser.
                    buf = bytearray(data)
                    while len(buf) < _MAX_PENDING:
                        extra = handle.read(min(8192, _MAX_PENDING - len(buf)))
                        if not extra:
                            eof = True
                            break
                        nl = extra.find(b"\n")
                        if nl >= 0:
                            buf.extend(extra[: nl + 1])
                            break
                        buf.extend(extra)
                    data = bytes(buf)
                    end = offset + len(data)
                    eof = end >= total_size
    text = data.decode("utf-8", errors="replace")
    if user_only:
        text = filter_user_log_lines(text)
    return text, end, eof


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
