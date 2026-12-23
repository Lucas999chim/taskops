from __future__ import annotations

import logging
import mimetypes
import os
import shutil
import stat
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

from sqlalchemy import select

from app.config import get_settings
from app.database import get_session_factory
from app.models.run import Run

logger = logging.getLogger("task_orchestrator.worker")

# A run page lists at most this many files; the response reports truncation.
MAX_RUN_ARTIFACTS = 200
_INTERNAL_DIR_NAMES = frozenset({"__pycache__"})
_ARTIFACT_CONTENT_TYPES = {
    ".csv": "text/csv",
    ".json": "application/json",
    ".log": "text/plain",
    ".txt": "text/plain",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".zip": "application/zip",
    ".gz": "application/gzip",
}


class RunFileError(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def run_dir_path(dag_id: int, run_id: int) -> Path:
    return _files_root() / str(dag_id) / str(run_id)


def run_directory(dag_id: int, run_id: int) -> Path:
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


def existing_run_directory(dag_id: int, run_id: int) -> Path | None:
    """Return the run's existing artifact directory without creating it.

    A missing directory returns ``None``. A symlinked dag or run directory is
    rejected because it could point outside the managed run root.
    """
    root = Path(os.path.realpath(_files_root()))
    if not root.is_dir():
        return None
    dag_dir = root / str(dag_id)
    if dag_dir.is_symlink():
        raise RunFileError("path escapes the run directory")
    if not dag_dir.is_dir():
        return None
    path = dag_dir / str(run_id)
    if path.is_symlink():
        raise RunFileError("path escapes the run directory")
    if not path.is_dir():
        return None
    real = Path(os.path.realpath(path))
    if not _inside(root, real):
        raise RunFileError("path escapes the run directory")
    return real


def resolve_run_artifact(dag_id: int, run_id: int, relative: str) -> Path:
    """Resolve one downloadable artifact without following any symlink.

    Invalid relative paths raise ``path escapes the run directory``; missing
    files raise ``file is missing``. Every component is checked with lstat
    before use and the resolved target must stay below the run directory.
    """
    parts = _artifact_segments(relative)
    base = existing_run_directory(dag_id, run_id)
    if base is None:
        raise RunFileError("file is missing")
    current = base
    for index, part in enumerate(parts):
        candidate = current / part
        if candidate.is_symlink():
            raise RunFileError("path escapes the run directory")
        if not candidate.exists():
            raise RunFileError("file is missing")
        resolved = Path(os.path.realpath(candidate))
        if resolved == base or not resolved.is_relative_to(base):
            raise RunFileError("path escapes the run directory")
        if index == len(parts) - 1:
            if not resolved.is_file():
                raise RunFileError("file is missing")
            return resolved
        if not resolved.is_dir():
            raise RunFileError("file is missing")
        current = resolved
    raise RunFileError("file is missing")


def list_run_artifacts(
    dag_id: int, run_id: int, *, limit: int = MAX_RUN_ARTIFACTS
) -> dict:
    """List regular files under a run directory, capped and sorted by path."""
    payload: dict = {"run_id": run_id, "artifacts": [], "truncated": False}
    if limit <= 0:
        return payload
    try:
        base = existing_run_directory(dag_id, run_id)
    except RunFileError:
        return payload
    if base is None:
        return payload
    artifacts: list[dict] = []
    state = {"truncated": False}

    def walk(directory: Path, prefix: tuple[str, ...]) -> None:
        if state["truncated"]:
            return
        if directory.is_symlink():
            return
        real_dir = Path(os.path.realpath(directory))
        if real_dir != base and not real_dir.is_relative_to(base):
            return
        try:
            with os.scandir(real_dir) as iterator:
                entries = sorted(iterator, key=lambda item: item.name)
        except OSError:
            return
        for entry in entries:
            if state["truncated"]:
                return
            name = entry.name
            if name.startswith(".") or name in _INTERNAL_DIR_NAMES:
                continue
            try:
                if entry.is_symlink():
                    continue
                info = entry.stat(follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    walk(Path(entry.path), (*prefix, name))
                    continue
                if not stat.S_ISREG(info.st_mode):
                    continue
            except OSError:
                continue
            if name.endswith(".partial"):
                continue
            if len(artifacts) >= limit:
                state["truncated"] = True
                return
            relative = "/".join((*prefix, name))
            artifacts.append(
                {
                    "path": relative,
                    "name": name,
                    "size_bytes": int(info.st_size),
                    "content_type": artifact_content_type(name),
                    "modified_at": datetime.fromtimestamp(
                        info.st_mtime, tz=timezone.utc
                    ).isoformat(),
                }
            )

    walk(base, ())
    payload["artifacts"] = artifacts
    payload["truncated"] = bool(state["truncated"])
    return payload


def artifact_content_type(name: str) -> str:
    lowered = Path(name).suffix.lower()
    explicit = _ARTIFACT_CONTENT_TYPES.get(lowered)
    if explicit is not None:
        return explicit
    guessed, _encoding = mimetypes.guess_type(name)
    if guessed:
        return guessed
    return "application/octet-stream"


def artifact_content_disposition(name: str) -> str:
    """RFC-safe attachment header with an ASCII fallback and UTF-8 filename."""
    fallback = "".join(
        ch if 32 <= ord(ch) < 127 and ch not in {'"', "\\", ";"} else "_"
        for ch in name
    ).strip(" .") or "artifact"
    if fallback == name:
        return f'attachment; filename="{fallback}"'
    encoded = quote(name, safe="")
    return f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}"


def publish_file(partial: Path, final: Path) -> int:
    size = partial.stat().st_size
    with partial.open("rb") as handle:
        os.fsync(handle.fileno())
    os.replace(partial, final)
    return size


def remove_run_directory(dag_id: int, run_id: int) -> bool:
    path = run_dir_path(dag_id, run_id)
    try:
        if path.is_symlink():
            path.unlink(missing_ok=True)
            return True
        if not path.is_dir():
            return False
        root = Path(os.path.realpath(_files_root()))
        real = Path(os.path.realpath(path))
        if not _inside(root, real):
            return False
        shutil.rmtree(real)
        return True
    except OSError:
        logger.exception("could not remove run directory %s/%s", dag_id, run_id)
        return False


def sweep_idle_run_directories() -> None:
    """Remove orphaned run directories whose run row no longer exists.

    Directories for runs still present in the database are kept so finished
    runs keep their artifacts until retention purges the run. Invalid symlinks
    are always unlinked.
    """
    root = _files_root()
    if not root.is_dir():
        return
    for dag_dir in list(root.iterdir()):
        if dag_dir.is_symlink() or not dag_dir.is_dir():
            continue
        try:
            dag_id = int(dag_dir.name)
        except ValueError:
            continue
        entries: list[tuple[int, Path]] = []
        for entry in list(dag_dir.iterdir()):
            try:
                run_id = int(entry.name)
            except ValueError:
                continue
            if entry.is_symlink():
                remove_run_directory(dag_id, run_id)
                continue
            if entry.is_dir():
                entries.append((run_id, entry))
        if not entries:
            continue
        retained = _existing_run_ids(dag_id, [run_id for run_id, _entry in entries])
        for run_id, _entry in entries:
            if run_id not in retained:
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


def _artifact_segments(relative: str) -> tuple[str, ...]:
    parts = _segments(relative)
    if any(
        part.startswith(".") or part in _INTERNAL_DIR_NAMES or part.endswith(".partial")
        for part in parts
    ):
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


def _existing_run_ids(dag_id: int, run_ids: list[int]) -> set[int]:
    if not run_ids:
        return set()
    found: set[int] = set()
    with get_session_factory()() as session:
        for start in range(0, len(run_ids), 500):
            chunk = run_ids[start : start + 500]
            rows = session.scalars(
                select(Run.id).where(Run.id.in_(chunk), Run.dag_id == dag_id)
            )
            found.update(int(run_id) for run_id in rows.all())
    return found
