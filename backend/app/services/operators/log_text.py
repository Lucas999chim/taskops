"""Message text for operator attempt logs.

``append_log`` adds the timestamp and level. These helpers only shape the
message, following ``docs/attempt-log-standard.md``.
"""

from __future__ import annotations

from pathlib import Path

from app.services.logs import append_log, redact
from app.services.operators.types import OperatorOutcome

_LIMIT = 120


def truncate_log_text(text: str) -> str:
    collapsed = " ".join(redact(text).split())
    if len(collapsed) <= _LIMIT:
        return collapsed
    return collapsed[: _LIMIT - 3] + "..."


def statement_verb(statement: str) -> str:
    """Leading SQL keyword, uppercased. ``SQL`` when the text has no letters."""
    parts = statement.split(None, 1)
    if not parts:
        return "SQL"
    letters: list[str] = []
    for char in parts[0]:
        if char.isalpha():
            letters.append(char)
        elif letters:
            break
    if not letters:
        return "SQL"
    return "".join(letters).upper()


def started_message(operator: str) -> str:
    return f"started {operator}"


def running_message(operator: str, detail: str) -> str:
    return f"running {operator}: {truncate_log_text(detail)}"


def failed_message(operator: str, reason: str) -> str:
    detail = " ".join(reason.split())
    return f"{operator} failed: {detail}"


def refused(log_path: Path, operator: object, reason: str) -> OperatorOutcome:
    name = operator if isinstance(operator, str) and operator.strip() else "operator"
    append_log(log_path, started_message(name), level="INFO")
    append_log(log_path, failed_message(name, reason), level="ERROR")
    return OperatorOutcome("failed", reason, retryable=False)


def cancelled_message(operator: str) -> str:
    return f"cancelled {operator}"


def skipped_message(reason: str) -> str:
    detail = " ".join(reason.split()) or "skipped by operator"
    return f"skipped: {truncate_log_text(detail)}"


def connection_wait_message(name: str, in_use: int, limit: int) -> str:
    return f'Connection "{name}" is busy ({in_use}/{limit}), waiting for a free slot…'


def connection_waiting_line(name: str, in_use: int, limit: int) -> str:
    return f"waiting for connection slot: {connection_wait_message(name, in_use, limit)}"


def connection_seat_line(name: str, in_use: int, limit: int) -> str:
    return f"acquired connection slot: {name} ({in_use}/{limit})"


def exited_message(operator: str, code: int, detail: str) -> str:
    return f"{operator} exited with code {code}: {truncate_log_text(detail)}"
