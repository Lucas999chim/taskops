"""Directories for bash and python.

``keep`` false removes a temporary directory when the attempt ends.
``keep`` true uses ``{root}/{dag_id}/{node_id}`` and leaves it.
"""

from __future__ import annotations

import os
import shutil
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from app.config import get_settings

OUTSIDE_WORKDIR = "Working directory is outside the allowed workdir tree."
_NOT_IN_NODE_ID = ("/", "\\", "\x00")


class OutsideWorkdir(Exception):
    pass


@contextmanager
def attempt_dir(dag_id: int, attempt_id: int, node_id: str, *, keep: bool) -> Iterator[str]:
    root = get_settings().operator_workdir_path()
    root.mkdir(parents=True, exist_ok=True)
    if keep:
        yield _kept_workdir(root, dag_id, node_id)
        return
    path = tempfile.mkdtemp(prefix=f"to-work-{attempt_id}-", dir=root)
    try:
        yield path
    finally:
        shutil.rmtree(path, ignore_errors=True)


def _kept_workdir(root: Path, dag_id: int, node_id: str) -> str:
    if node_id in {"", ".", ".."} or any(part in node_id for part in _NOT_IN_NODE_ID):
        raise OutsideWorkdir
    candidate = root / str(dag_id) / node_id
    if not _within(root, candidate):
        raise OutsideWorkdir
    candidate.mkdir(parents=True, exist_ok=True)
    if not _within(root, candidate):
        raise OutsideWorkdir
    return os.path.realpath(candidate)


def _within(root: Path, path: Path) -> bool:
    return Path(os.path.realpath(path)).is_relative_to(root)
