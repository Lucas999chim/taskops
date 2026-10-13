"""Attempt log files.

The stored path stays ``logs/{dag_id}/{run_id}/{attempt_id}.log``. The file
itself is created under ``Settings.log_dir`` when an attempt executes.
"""

from __future__ import annotations

from pathlib import Path

from app.config import BACKEND_ROOT, get_settings

# Full offset paging is out of scope. Readers get a capped prefix.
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


def read_log_text(dag_id: int, run_id: int, attempt_id: int) -> tuple[str, bool]:
    """Return ``(text, truncated)``. ``offset`` is not applied."""
    path = attempt_log_file(dag_id, run_id, attempt_id)
    if not path.is_file():
        return "", False
    data = path.read_bytes()
    text = data.decode("utf-8", errors="replace")
    if len(text) > LOG_READ_LIMIT:
        return text[:LOG_READ_LIMIT], True
    return text, False
