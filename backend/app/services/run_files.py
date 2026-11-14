"""Files shared by one run.

The directory is ``{operator_workdir_root}/files/{dag_id}/{run_id}``.
It outlives the attempt that wrote it and is removed when the claim ends.
bash and python keep ``workdirs.attempt_dir``.
"""

from __future__ import annotations

import logging
import os
import shutil
from pathlib import Path

from sqlalchemy import select

from app.config import get_settings
from app.database import get_session_factory
from app.models.run import Run, RunStatus

logger = logging.getLogger("task_orchestrator.worker")


class RunFileError(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def run_dir_path(dag_id: int, run_id: int) -> Path:
    return _files_root() / str(dag_id) / str(run_id)


def run_directory(dag_id: int, run_id: int) -> Path:
    """Create the run directory and return its real path."""
    root = Path(os.path.realpath(_files_root()))
    root.mkdir(parents=True, exist_ok=True)
    dag_dir = root / str(dag_id)
    if dag_dir.is_symlink():
        raise RunFileError("path escapes the run directory")
    dag_dir.mkdir(exist_ok=True)
    path = dag_dir / str(run_id)
    if path.is_symlink():
        raise RunFileError("path escapes the run directory")
    path.mkdir(exist_ok=True)
    real = Path(os.path.realpath(path))
    if not _inside(root, real):
        raise RunFileError("path escapes the run directory")
    return real


def resolve_run_file(run_dir: Path, relative: str, *, must_exist: bool) -> Path:
    """Resolve one relative name inside ``run_dir``.

    This is the confinement check for a run file. The path is not created.
    """
    root = Path(os.path.realpath(run_dir))
    if not root.is_dir():
        raise RunFileError("path escapes the run directory")
    parts = _segments(relative)
    parent = root
    for part in parts[:-1]:
        nxt = parent / part
        if _links_outside(root, nxt):
            raise RunFileError("path escapes the run directory")
        if not nxt.exists():
            if must_exist:
                raise RunFileError("file is missing")
            return root.joinpath(*parts)
        real = Path(os.path.realpath(nxt))
        if not real.is_dir() or not _inside(root, real):
            raise RunFileError("path escapes the run directory")
        parent = real
    candidate = parent / parts[-1]
    if _links_outside(root, candidate):
        raise RunFileError("path escapes the run directory")
    if not must_exist:
        return candidate
    if not candidate.exists():
        raise RunFileError("file is missing")
    real = Path(os.path.realpath(candidate))
    if not _inside(root, real):
        raise RunFileError("path escapes the run directory")
    if not real.is_file():
        raise RunFileError("path is not a file")
    return real


def publish_file(partial: Path, final: Path) -> int:
    """fsync ``partial``, rename it onto ``final``, and return the byte size.

    The rename is the success point. A crash before it leaves ``partial``.
    """
    size = partial.stat().st_size
    with partial.open("rb") as handle:
        os.fsync(handle.fileno())
    os.replace(partial, final)
    return size


def remove_run_directory(dag_id: int, run_id: int) -> None:
    """Delete the run directory. A symlink is unlinked and its target is kept."""
    path = run_dir_path(dag_id, run_id)
    try:
        if path.is_symlink():
            path.unlink(missing_ok=True)
            return
        if not path.is_dir():
            return
        root = Path(os.path.realpath(_files_root()))
        real = Path(os.path.realpath(path))
        if not _inside(root, real):
            return
        shutil.rmtree(real)
    except OSError:
        logger.exception("could not remove run directory %s/%s", dag_id, run_id)


def sweep_idle_run_directories() -> None:
    """Delete run directories whose run is not ``running``.

    A worker calls this after stale recovery, so a crashed claim does not
    keep its files once the run has left ``running``.
    """
    root = _files_root()
    if not root.is_dir():
        return
    running = _running_run_ids()
    for dag_dir in list(root.iterdir()):
        if dag_dir.is_symlink() or not dag_dir.is_dir():
            continue
        try:
            dag_id = int(dag_dir.name)
        except ValueError:
            continue
        for entry in list(dag_dir.iterdir()):
            try:
                run_id = int(entry.name)
            except ValueError:
                continue
            if run_id in running:
                continue
            if entry.is_symlink() or entry.is_dir():
                remove_run_directory(dag_id, run_id)


def _files_root() -> Path:
    return get_settings().operator_workdir_path() / "files"


def _segments(relative: str) -> tuple[str, ...]:
    if (
        relative == ""
        or "\x00" in relative
        or "\\" in relative
        or relative.startswith("/")
        or _drive_prefix(relative)
    ):
        raise RunFileError("path escapes the run directory")
    parts = tuple(relative.split("/"))
    if any(part in {"", ".", ".."} for part in parts):
        raise RunFileError("path escapes the run directory")
    return parts


def _drive_prefix(relative: str) -> bool:
    return len(relative) >= 2 and relative[0].isalpha() and relative[1] == ":"


def _inside(root: Path, path: Path) -> bool:
    return path != root and path.is_relative_to(root)


def _links_outside(root: Path, path: Path) -> bool:
    if not path.is_symlink():
        return False
    target = Path(os.path.realpath(path))
    return target != root and not target.is_relative_to(root)


def _running_run_ids() -> set[int]:
    with get_session_factory()() as session:
        rows = session.scalars(select(Run.id).where(Run.status == RunStatus.RUNNING))
        return set(rows.all())
