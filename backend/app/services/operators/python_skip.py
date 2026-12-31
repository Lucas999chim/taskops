"""Private skip reporting shared by the Python operators.

A Python node child raises ``taskops.TaskSkipException`` to skip its node
without failing the run. The child bootstrap catches that exception, writes a
small skip signal to the private pipe opened by the parent, and exits 0. The
parent reads the pipe, records a readable ``skipped: <reason>`` log line, and
returns a non-retryable ``OperatorOutcome(status="skipped")``.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from app.services.logs import append_log
from app.services.operators.types import OperatorOutcome

DEFAULT_SKIP_MESSAGE = "skipped by operator"
MAX_SKIP_MESSAGE_CHARS = 240
MAX_SIGNAL_BYTES = 4096


@dataclass(frozen=True)
class ChildSignal:
    kind: Literal["none", "limit", "skipped"]
    message: str = ""


def normalize_skip_message(value: object) -> str:
    text = "" if value is None else str(value).strip()
    if text:
        text = text.splitlines()[0].strip()
    if not text:
        text = DEFAULT_SKIP_MESSAGE
    if len(text) > MAX_SKIP_MESSAGE_CHARS:
        text = text[: MAX_SKIP_MESSAGE_CHARS - 3] + "..."
    return text


def skip_outcome(log_path: Path, message: object) -> OperatorOutcome:
    reason = normalize_skip_message(message)
    append_log(log_path, f"skipped: {reason}", level="INFO")
    return OperatorOutcome("skipped", reason, retryable=False)


def read_child_signal(fd: int) -> ChildSignal:
    """Read the non-blocking private pipe after the child has exited."""
    os.set_blocking(fd, False)
    chunks: list[bytes] = []
    total = 0
    while total < MAX_SIGNAL_BYTES:
        try:
            chunk = os.read(fd, MAX_SIGNAL_BYTES - total)
        except BlockingIOError:
            break
        except OSError:
            break
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
    raw = b"".join(chunks)
    if raw.startswith(b"S"):
        return ChildSignal("skipped", raw[1:].decode("utf-8", errors="replace"))
    if raw:
        return ChildSignal("limit")
    return ChildSignal("none")


__all__ = [
    "ChildSignal",
    "DEFAULT_SKIP_MESSAGE",
    "MAX_SKIP_MESSAGE_CHARS",
    "MAX_SIGNAL_BYTES",
    "normalize_skip_message",
    "read_child_signal",
    "skip_outcome",
]
