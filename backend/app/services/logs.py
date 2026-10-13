"""Attempt log files.

The stored path stays ``logs/{dag_id}/{run_id}/{attempt_id}.log``. The file
itself is created under ``Settings.log_dir`` when an attempt executes.

Reads use a byte offset. ``next_offset`` is the next byte index, and ``eof``
is true when that index is at the current end of the file. A slice that is
not at eof stops on a UTF-8 character boundary.
"""

from __future__ import annotations

from pathlib import Path

from app.config import BACKEND_ROOT, get_settings

# One continue-read returns at most this many bytes.
LOG_READ_LIMIT = 65536


def attempt_log_file(dag_id: int, run_id: int, attempt_id: int) -> Path:
    root = Path(get_settings().log_dir)
    if not root.is_absolute():
        root = BACKEND_ROOT / root
    return root / str(dag_id) / str(run_id) / f"{attempt_id}.log"


def append_log(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        handle.write(text)
        if text and not text.endswith("\n"):
            handle.write("\n")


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
