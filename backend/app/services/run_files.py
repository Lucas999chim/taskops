from __future__ import annotations

import errno
import fcntl
import json
import logging
import mimetypes
import os
import shutil
import stat
import tempfile
import time
import uuid
from collections.abc import Callable, Iterable, Mapping
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

from sqlalchemy import select

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.run import Run, RunStatus

logger = logging.getLogger("task_orchestrator.worker")

# A run page lists at most this many files; the response reports truncation.
MAX_RUN_ARTIFACTS = 200
RESERVED_METADATA_PREFIX = ".taskops-"
ARTIFACT_POLICY_FILENAME = ".taskops-artifact-policy.json"
_ARTIFACT_POLICY_LOCK_FILENAME = ".taskops-artifact-policy.lock"
STAGE_OWNER_FILENAME = ".taskops-stage-owner.json"
ORPHAN_STAGING_GRACE_SECONDS = 300.0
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
    files, reserved ``.taskops-*`` metadata files, and paths marked hidden in
    the artifact visibility manifest raise ``file is missing`` so callers
    return HTTP 404. Every component is checked with lstat before use and the
    resolved target must stay below the run directory.
    """
    parts = _artifact_segments(relative)
    base = existing_run_directory(dag_id, run_id)
    if base is None:
        raise RunFileError("file is missing")
    normalized = "/".join(parts)
    if normalized in hidden_run_artifacts(base):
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
    dag_id: int,
    run_id: int,
    *,
    limit: int = MAX_RUN_ARTIFACTS,
    node_id: str | None = None,
) -> dict:
    """List regular files under a run directory, capped and sorted by path.

    Each row reports the latest node that wrote the file. Runs recorded before
    producer attribution existed report ``None`` for both producer fields.
    ``node_id`` narrows the list to files last written by that node.
    """
    payload: dict = {"run_id": run_id, "artifacts": [], "truncated": False}
    if limit <= 0:
        return payload
    try:
        base = existing_run_directory(dag_id, run_id)
    except RunFileError:
        return payload
    if base is None:
        return payload
    hidden, producers = _read_policy_manifest(base)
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
            relative = "/".join((*prefix, name))
            if relative in hidden:
                continue
            producer = producers.get(relative)
            producer_node_id = producer["node_id"] if producer is not None else None
            if node_id is not None and producer_node_id != node_id:
                continue
            if len(artifacts) >= limit:
                state["truncated"] = True
                return
            artifacts.append(
                {
                    "path": relative,
                    "name": name,
                    "size_bytes": int(info.st_size),
                    "content_type": artifact_content_type(name),
                    "modified_at": datetime.fromtimestamp(
                        info.st_mtime, tz=timezone.utc
                    ).isoformat(),
                    "producer_node_id": producer_node_id,
                    "producer_node_name": (
                        producer["node_name"] if producer is not None else None
                    ),
                }
            )

    walk(base, ())
    payload["artifacts"] = artifacts
    payload["truncated"] = bool(state["truncated"])
    return payload


def hidden_run_artifacts(run_dir: Path) -> set[str]:
    """Read normalized relative paths hidden from Run Artifacts downloads."""
    hidden, _producers = _read_policy_manifest(run_dir)
    return hidden


def run_artifact_producers(run_dir: Path) -> dict[str, dict[str, str]]:
    """Map normalized artifact paths to their recorded producer node."""
    _hidden, producers = _read_policy_manifest(run_dir)
    return {
        path: {"node_id": entry["node_id"], "node_name": entry["node_name"]}
        for path, entry in producers.items()
    }


def snapshot_run_artifacts(run_dir: Path) -> dict[str, str]:
    """Fingerprint every regular artifact below ``run_dir`` by relative path."""
    root = Path(os.path.realpath(run_dir))
    if not root.is_dir():
        return {}
    snapshot: dict[str, str] = {}

    def walk(directory: Path, prefix: tuple[str, ...]) -> None:
        real_dir = Path(os.path.realpath(directory))
        if real_dir != root and not real_dir.is_relative_to(root):
            return
        try:
            with os.scandir(real_dir) as iterator:
                entries = sorted(iterator, key=lambda item: item.name)
        except OSError:
            return
        for entry in entries:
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
            snapshot["/".join((*prefix, name))] = _artifact_fingerprint(info)

    walk(root, ())
    return snapshot


class StagedRunDirectory:
    """A per-attempt copy-on-write view of a run directory.

    The operator sees a private directory under the operator workdir (outside
    the shared run folder) as ``TASKOPS_RUN_DIR``. Seeded files are copied so
    an in-place rewrite never mutates a shared inode; on exit only new or
    changed regular files are atomically promoted back into the flat shared
    ``run_dir/<rel>`` layout and recorded for this node.
    """

    def __init__(
        self,
        run_dir: Path,
        *,
        node_id: str = "",
        node_name: str | None = None,
        attempt_id: int | None = None,
        run_id: int | None = None,
    ) -> None:
        self.run_dir = Path(os.path.realpath(run_dir))
        self.node_id = node_id
        self.node_name = node_name
        self.attempt_id = attempt_id
        self.run_id = run_id
        self.path: Path | None = None
        self._initial_files: dict[str, str] = {}
        self._initial_symlinks: dict[str, str] = {}
        self._initial_dirs: set[str] = set()

    def __enter__(self) -> Path:
        if not self.run_dir.is_dir():
            raise RunFileError("file is missing")
        staging = _create_staging_directory()
        try:
            _write_stage_owner_marker(
                staging,
                attempt_id=self.attempt_id,
                run_id=self.run_id,
                node_id=self.node_id,
            )
            _seed_staging_directory(self.run_dir, staging)
            _hand_staging_to_operator(staging)
            (
                self._initial_files,
                self._initial_symlinks,
                self._initial_dirs,
            ) = _staging_tree(staging)
        except BaseException:
            shutil.rmtree(staging, ignore_errors=True)
            raise
        self.path = staging
        return staging

    def __exit__(self, exc_type: object, exc: object, traceback: object) -> bool:
        staging = self.path
        if staging is None:
            return False
        self.path = None
        try:
            try:
                _promote_staged_directory(
                    self.run_dir,
                    staging,
                    initial_files=self._initial_files,
                    initial_symlinks=self._initial_symlinks,
                    initial_dirs=self._initial_dirs,
                    node_id=self.node_id,
                    node_name=self.node_name,
                )
            finally:
                shutil.rmtree(staging, ignore_errors=True)
        finally:
            self._initial_files = {}
            self._initial_symlinks = {}
            self._initial_dirs = set()
        return False


_STAGING_PREFIX = "to-run-stage-"


def _staging_root() -> Path:
    root = Path(get_settings().operator_workdir_path())
    root.mkdir(parents=True, exist_ok=True)
    return Path(os.path.realpath(root))


def _write_stage_owner_marker(
    staging: Path,
    *,
    attempt_id: int | None,
    run_id: int | None,
    node_id: str,
) -> None:
    marker = {
        "attempt_id": attempt_id,
        "run_id": run_id,
        "node_id": node_id,
        "pid": os.getpid(),
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    try:
        (staging / STAGE_OWNER_FILENAME).write_text(
            json.dumps(marker), encoding="utf-8"
        )
    except OSError as exc:
        raise RunFileError("could not create the run staging directory") from exc


def _create_staging_directory() -> Path:
    try:
        return Path(tempfile.mkdtemp(prefix=_STAGING_PREFIX, dir=_staging_root()))
    except OSError as exc:
        raise RunFileError("could not create the run staging directory") from exc


def _seed_staging_directory(source_root: Path, staging: Path) -> None:
    def walk(source_dir: Path, target_dir: Path) -> None:
        try:
            with os.scandir(source_dir) as iterator:
                entries = sorted(iterator, key=lambda item: item.name)
        except OSError as exc:
            raise RunFileError("could not read the run directory") from exc
        for entry in entries:
            name = entry.name
            if name.startswith(RESERVED_METADATA_PREFIX) or name in _INTERNAL_DIR_NAMES:
                continue
            path = Path(entry.path)
            try:
                if entry.is_symlink():
                    nested = target_dir / name
                    try:
                        os.symlink(os.readlink(path), nested)
                    except OSError:
                        pass
                    continue
                info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISDIR(info.st_mode):
                nested = target_dir / name
                try:
                    nested.mkdir(mode=0o755, exist_ok=True)
                except OSError as exc:
                    raise RunFileError("could not stage the run directory") from exc
                walk(path, nested)
            elif stat.S_ISREG(info.st_mode):
                _copy_staged_file(path, target_dir / name)

    walk(source_root, staging)


def _copy_staged_file(source: Path, target: Path) -> None:
    try:
        source_fd = os.open(
            source,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC,
        )
    except OSError as exc:
        if exc.errno in {errno.ENOENT, errno.ELOOP}:
            return
        raise RunFileError("could not stage the run directory") from exc
    try:
        try:
            info = os.fstat(source_fd)
        except OSError as exc:
            raise RunFileError("could not stage the run directory") from exc
        if not stat.S_ISREG(info.st_mode):
            return
        # Preserve safe permission bits (including executable scripts) while
        # forcing owner read/write and stripping setuid/setgid/sticky bits.
        mode = (stat.S_IMODE(info.st_mode) & 0o777) | 0o600
        try:
            target_fd = os.open(
                target,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                mode,
            )
        except OSError as exc:
            raise RunFileError("could not stage the run directory") from exc
        try:
            try:
                os.fchmod(target_fd, mode)
            except OSError as exc:
                raise RunFileError("could not stage the run directory") from exc
            while True:
                chunk = os.read(source_fd, 1024 * 1024)
                if not chunk:
                    break
                view = memoryview(chunk)
                while view:
                    written = os.write(target_fd, view)
                    view = view[written:]
        except OSError as exc:
            raise RunFileError("could not stage the run directory") from exc
        finally:
            os.close(target_fd)
    finally:
        os.close(source_fd)


def _hand_staging_to_operator(staging: Path) -> None:
    from app.services.operators.identity import OperatorIdentityError, operator_identity

    try:
        identity = operator_identity()
    except OperatorIdentityError:
        raise
    if identity is None or os.geteuid() != 0:
        return
    try:
        for current, dirs, files in os.walk(staging, topdown=True, followlinks=False):
            os.lchown(current, identity.uid, identity.gid)
            for name in (*dirs, *files):
                candidate = Path(current) / name
                if candidate.is_symlink():
                    continue
                os.lchown(candidate, identity.uid, identity.gid)
    except OSError as exc:
        raise RunFileError("could not stage the run directory") from exc


def _staging_tree(
    root: Path,
) -> tuple[dict[str, str], dict[str, str], set[str]]:
    files: dict[str, str] = {}
    symlinks: dict[str, str] = {}
    dirs: set[str] = set()

    def walk(directory: Path, prefix: tuple[str, ...]) -> None:
        try:
            with os.scandir(directory) as iterator:
                entries = sorted(iterator, key=lambda item: item.name)
        except OSError:
            return
        for entry in entries:
            name = entry.name
            if name.startswith(RESERVED_METADATA_PREFIX) or name in _INTERNAL_DIR_NAMES:
                continue
            relative = "/".join((*prefix, name))
            try:
                if entry.is_symlink():
                    try:
                        symlinks[relative] = os.readlink(entry.path)
                    except OSError:
                        continue
                    continue
                info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISDIR(info.st_mode):
                dirs.add(relative)
                walk(Path(entry.path), (*prefix, name))
            elif stat.S_ISREG(info.st_mode):
                files[relative] = _artifact_fingerprint(info)

    walk(root, ())
    return files, symlinks, dirs


def _is_attributable_artifact(relative: str) -> bool:
    parts = relative.split("/")
    if any(part.startswith(".") or part in _INTERNAL_DIR_NAMES for part in parts):
        return False
    return not parts[-1].endswith(".partial")


def _ensure_promote_directory(
    root: Path, staging_root: Path, parts: list[str]
) -> Path | None:
    current = root
    staged = staging_root
    for part in parts:
        if part in {"", ".", ".."} or part.startswith(RESERVED_METADATA_PREFIX):
            return None
        staged = staged / part
        candidate = current / part
        try:
            info = os.lstat(candidate)
        except FileNotFoundError:
            try:
                candidate.mkdir(mode=0o755)
            except OSError:
                return None
            try:
                source_info = os.lstat(staged)
                if stat.S_ISDIR(source_info.st_mode) and not stat.S_ISLNK(
                    source_info.st_mode
                ):
                    os.chmod(candidate, stat.S_IMODE(source_info.st_mode) & 0o777)
                    if os.geteuid() == 0:
                        os.chown(candidate, source_info.st_uid, source_info.st_gid)
            except OSError:
                pass
        except OSError:
            return None
        else:
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
                return None
        real = Path(os.path.realpath(candidate))
        if real != root and not real.is_relative_to(root):
            return None
        current = real
    return current


def _existing_promote_directory(root: Path, parts: list[str]) -> Path | None:
    current = root
    for part in parts:
        if part in {"", ".", ".."} or part.startswith(RESERVED_METADATA_PREFIX):
            return None
        candidate = current / part
        try:
            info = os.lstat(candidate)
        except OSError:
            return None
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
            return None
        real = Path(os.path.realpath(candidate))
        if real != root and not real.is_relative_to(root):
            return None
        current = real
    return current


def _move_staged_file(source: Path, target: Path) -> None:
    try:
        os.replace(source, target)
        return
    except OSError as exc:
        if exc.errno != errno.EXDEV:
            raise
    temp = target.parent / f"{RESERVED_METADATA_PREFIX}promote-{uuid.uuid4().hex}.tmp"
    try:
        source_fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as exc:
        raise OSError(exc.errno, exc.strerror) from exc
    try:
        source_info = os.fstat(source_fd)
        try:
            target_fd = os.open(
                temp,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                0o644,
            )
        except OSError:
            raise
        try:
            while True:
                chunk = os.read(source_fd, 1024 * 1024)
                if not chunk:
                    break
                view = memoryview(chunk)
                while view:
                    written = os.write(target_fd, view)
                    view = view[written:]
            os.fsync(target_fd)
            try:
                os.fchmod(target_fd, stat.S_IMODE(source_info.st_mode) & 0o777)
            except OSError:
                pass
            if os.geteuid() == 0:
                try:
                    os.fchown(target_fd, source_info.st_uid, source_info.st_gid)
                except OSError:
                    pass
        finally:
            os.close(target_fd)
        os.replace(temp, target)
    except BaseException:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    finally:
        os.close(source_fd)


def _replace_with_symlink(source: Path, target: Path) -> bool:
    try:
        link_target = os.readlink(source)
    except OSError:
        return False
    temp = target.parent / f"{RESERVED_METADATA_PREFIX}promote-{uuid.uuid4().hex}.tmp"
    try:
        os.symlink(link_target, temp)
        os.replace(temp, target)
        return True
    except OSError:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
        return False


def _promote_staged_directory(
    root: Path,
    staging: Path,
    *,
    initial_files: Mapping[str, str],
    initial_symlinks: Mapping[str, str],
    initial_dirs: set[str],
    node_id: str,
    node_name: str | None,
) -> None:
    current_files, current_symlinks, current_dirs = _staging_tree(staging)
    changed_files = {
        relative: fingerprint
        for relative, fingerprint in current_files.items()
        if initial_files.get(relative) != fingerprint
    }
    changed_symlinks = {
        relative: link_target
        for relative, link_target in current_symlinks.items()
        if initial_symlinks.get(relative) != link_target
    }
    removed_entries = (set(initial_files) | set(initial_symlinks)) - (
        set(current_files) | set(current_symlinks)
    )
    removed_producers = set(initial_files) - set(current_files)
    new_dirs = sorted(
        current_dirs - initial_dirs,
        key=lambda item: (item.count("/"), item),
    )
    removed_dirs = sorted(
        initial_dirs - current_dirs,
        key=lambda item: (-item.count("/"), item),
    )
    if (
        not changed_files
        and not changed_symlinks
        and not removed_entries
        and not new_dirs
        and not removed_dirs
    ):
        return
    lock_path = root / _ARTIFACT_POLICY_LOCK_FILENAME
    lock_fd = _acquire_policy_lock(lock_path)
    try:
        promoted: dict[str, str] = {}
        deleted: set[str] = set()
        for relative in new_dirs:
            _ensure_promote_directory(root, staging, relative.split("/"))
        for relative in sorted(changed_files):
            parts = relative.split("/")
            parent = _ensure_promote_directory(root, staging, parts[:-1])
            if parent is None:
                continue
            target = parent / parts[-1]
            try:
                info = os.lstat(target)
            except FileNotFoundError:
                pass
            except OSError:
                continue
            else:
                if not (
                    stat.S_ISLNK(info.st_mode) or stat.S_ISREG(info.st_mode)
                ):
                    continue
            try:
                _move_staged_file(staging / Path(relative), target)
            except OSError:
                continue
            fingerprint = artifact_fingerprint(target)
            if fingerprint is not None:
                promoted[relative] = fingerprint
        for relative in sorted(changed_symlinks):
            parts = relative.split("/")
            parent = _ensure_promote_directory(root, staging, parts[:-1])
            if parent is None:
                continue
            target = parent / parts[-1]
            try:
                info = os.lstat(target)
            except FileNotFoundError:
                pass
            except OSError:
                continue
            else:
                if stat.S_ISDIR(info.st_mode):
                    continue
            if _replace_with_symlink(staging / Path(relative), target):
                deleted.add(relative)
        for relative in sorted(removed_entries):
            parts = relative.split("/")
            parent = _existing_promote_directory(root, parts[:-1])
            if parent is None:
                continue
            target = parent / parts[-1]
            try:
                info = os.lstat(target)
            except OSError:
                continue
            if not (stat.S_ISLNK(info.st_mode) or stat.S_ISREG(info.st_mode)):
                continue
            try:
                target.unlink()
            except OSError:
                continue
            deleted.add(relative)
        for relative in sorted(removed_producers - deleted):
            parts = relative.split("/")
            parent = _existing_promote_directory(root, parts[:-1])
            if parent is None:
                continue
            if not os.path.lexists(parent / parts[-1]):
                deleted.add(relative)
        for relative in removed_dirs:
            directory = _existing_promote_directory(root, relative.split("/"))
            if directory is None:
                continue
            try:
                info = os.lstat(directory)
                if stat.S_ISDIR(info.st_mode):
                    os.rmdir(directory)
            except OSError:
                pass
        attributable = {
            relative: fingerprint
            for relative, fingerprint in promoted.items()
            if _is_attributable_artifact(relative)
        }
        producer = _producer_entry(node_id, node_name) if node_id else None

        def mutate(
            hidden: set[str], producers: dict[str, dict[str, str]]
        ) -> tuple[set[str], dict[str, dict[str, str]], bool]:
            updated = {
                path: dict(entry)
                for path, entry in producers.items()
                if path not in deleted
            }
            modified = len(updated) != len(producers)
            if producer is not None:
                for path, fingerprint in attributable.items():
                    entry = {**producer, "fingerprint": fingerprint}
                    if updated.get(path) != entry:
                        updated[path] = entry
                        modified = True
            return hidden, updated, modified

        _commit_policy_manifest_locked(root, lock_path, lock_fd, mutate)
    finally:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        finally:
            os.close(lock_fd)


def record_run_artifact_producer(
    run_dir: Path, relative: str, *, node_id: str, node_name: str | None = None
) -> None:
    """Mark one relative run path as written by ``node_id``."""
    record_run_artifact_producers(
        run_dir, (relative,), node_id=node_id, node_name=node_name
    )


def record_run_artifact_producers(
    run_dir: Path,
    relatives: Iterable[str],
    *,
    node_id: str,
    node_name: str | None = None,
) -> None:
    """Record explicit producer writes; the latest writer always wins."""
    producer = _producer_entry(node_id, node_name)
    if producer is None:
        return
    root = Path(os.path.realpath(run_dir))
    if not root.is_dir():
        return
    entries: dict[str, str] = {}
    for relative in relatives:
        try:
            normalized = "/".join(_segments(relative))
            target = resolve_run_file(root, normalized, must_exist=True)
        except RunFileError:
            continue
        fingerprint = artifact_fingerprint(target)
        if fingerprint is not None:
            entries[normalized] = fingerprint
    if not entries:
        return
    _write_producer_entries(root, entries, producer, skip_recorded_fingerprint=False)


def record_changed_run_artifacts(
    run_dir: Path,
    before: Mapping[str, str],
    *,
    node_id: str,
    node_name: str | None = None,
    after: Mapping[str, str] | None = None,
) -> None:
    """Attribute files that appeared or changed since ``before``.

    Files whose recorded fingerprint already equals the observed fingerprint
    are left untouched, so an overlapping node's scan never steals a file
    another node already recorded (for example an explicit export operator).
    """
    producer = _producer_entry(node_id, node_name)
    if producer is None:
        return
    root = Path(os.path.realpath(run_dir))
    if not root.is_dir():
        return
    current = snapshot_run_artifacts(root) if after is None else after
    changed = {
        path: fingerprint
        for path, fingerprint in current.items()
        if before.get(path) != fingerprint
    }
    removed = {path for path in before if path not in current}
    if not changed and not removed:
        return

    def mutate(
        hidden: set[str], producers: dict[str, dict[str, str]]
    ) -> tuple[set[str], dict[str, dict[str, str]], bool]:
        updated = {
            path: dict(entry)
            for path, entry in producers.items()
            if path not in removed
        }
        modified = len(updated) != len(producers)
        for path, fingerprint in changed.items():
            existing = updated.get(path)
            if existing is not None and existing.get("fingerprint") == fingerprint:
                continue
            entry = {**producer, "fingerprint": fingerprint}
            if existing != entry:
                updated[path] = entry
                modified = True
        return hidden, updated, modified

    _update_policy_manifest(root, mutate)


def artifact_fingerprint(path: Path) -> str | None:
    try:
        info = os.lstat(path)
    except OSError:
        return None
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        return None
    return _artifact_fingerprint(info)


def _artifact_fingerprint(info: os.stat_result) -> str:
    return f"{info.st_size}:{info.st_mtime_ns}:{info.st_ino}"


def _producer_entry(node_id: str, node_name: str | None) -> dict[str, str] | None:
    if not isinstance(node_id, str) or not node_id:
        return None
    name = node_name if isinstance(node_name, str) and node_name else node_id
    return {"node_id": node_id, "node_name": name}


def _write_producer_entries(
    root: Path,
    entries: Mapping[str, str],
    producer: Mapping[str, str],
    *,
    skip_recorded_fingerprint: bool,
) -> None:
    def mutate(
        hidden: set[str], producers: dict[str, dict[str, str]]
    ) -> tuple[set[str], dict[str, dict[str, str]], bool]:
        updated = {path: dict(entry) for path, entry in producers.items()}
        modified = False
        for path, fingerprint in entries.items():
            existing = updated.get(path)
            if (
                skip_recorded_fingerprint
                and existing is not None
                and existing.get("fingerprint") == fingerprint
            ):
                continue
            entry = {
                "node_id": producer["node_id"],
                "node_name": producer["node_name"],
                "fingerprint": fingerprint,
            }
            if existing != entry:
                updated[path] = entry
                modified = True
        return hidden, updated, modified

    _update_policy_manifest(root, mutate)


def _read_policy_manifest(run_dir: Path) -> tuple[set[str], dict[str, dict[str, str]]]:
    manifest = run_dir / ARTIFACT_POLICY_FILENAME
    try:
        info = os.lstat(manifest)
    except OSError:
        return set(), {}
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        return set(), {}
    root = Path(os.path.realpath(run_dir))
    resolved = Path(os.path.realpath(manifest))
    if not _inside(root, resolved):
        return set(), {}
    try:
        raw = json.loads(resolved.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return set(), {}
    if not isinstance(raw, dict):
        return set(), {}
    hidden: set[str] = set()
    entries = raw.get("hidden")
    if isinstance(entries, list):
        for item in entries:
            if not isinstance(item, str):
                continue
            try:
                hidden.add("/".join(_segments(item)))
            except RunFileError:
                continue
    producers: dict[str, dict[str, str]] = {}
    raw_producers = raw.get("producers")
    if isinstance(raw_producers, dict):
        for key, value in raw_producers.items():
            if not isinstance(key, str) or not isinstance(value, dict):
                continue
            try:
                path = "/".join(_segments(key))
            except RunFileError:
                continue
            node_id = value.get("node_id")
            if not isinstance(node_id, str) or not node_id:
                continue
            node_name = value.get("node_name")
            entry = {
                "node_id": node_id,
                "node_name": (
                    node_name
                    if isinstance(node_name, str) and node_name
                    else node_id
                ),
            }
            fingerprint = value.get("fingerprint")
            if isinstance(fingerprint, str) and fingerprint:
                entry["fingerprint"] = fingerprint
            producers[path] = entry
    return hidden, producers


def _update_policy_manifest(
    run_dir: Path,
    mutate: Callable[
        [set[str], dict[str, dict[str, str]]],
        tuple[set[str], dict[str, dict[str, str]], bool],
    ],
) -> None:
    root = Path(os.path.realpath(run_dir))
    lock_path = root / _ARTIFACT_POLICY_LOCK_FILENAME
    lock_fd = _acquire_policy_lock(lock_path)
    try:
        _commit_policy_manifest_locked(root, lock_path, lock_fd, mutate)
    finally:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        finally:
            os.close(lock_fd)


def _commit_policy_manifest_locked(
    root: Path,
    lock_path: Path,
    lock_fd: int,
    mutate: Callable[
        [set[str], dict[str, dict[str, str]]],
        tuple[set[str], dict[str, dict[str, str]], bool],
    ],
) -> None:
    manifest_path = root / ARTIFACT_POLICY_FILENAME
    manifest_exists = False
    try:
        info = os.lstat(manifest_path)
        if stat.S_ISLNK(info.st_mode):
            raise RunFileError("path escapes the run directory")
        manifest_exists = stat.S_ISREG(info.st_mode)
    except FileNotFoundError:
        manifest_exists = False
    hidden, producers = _read_policy_manifest(root)
    new_hidden, new_producers, changed = mutate(hidden, dict(producers))
    if not changed:
        if not manifest_exists:
            _unlink_policy_lock_if_empty(lock_fd, lock_path)
        return
    if not new_hidden and not new_producers:
        try:
            manifest_path.unlink(missing_ok=True)
        except OSError:
            pass
        _unlink_policy_lock_if_empty(lock_fd, lock_path)
        return
    payload: dict[str, object] = {}
    if new_hidden:
        payload["hidden"] = sorted(new_hidden)
    if new_producers:
        payload["producers"] = {
            key: new_producers[key] for key in sorted(new_producers)
        }
    temp_path = root / f"{RESERVED_METADATA_PREFIX}artifact-policy.{uuid.uuid4().hex}.tmp"
    try:
        with temp_path.open("w", encoding="utf-8") as handle:
            handle.write(json.dumps(payload, separators=(",", ":")))
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp_path, 0o644)
        os.replace(temp_path, manifest_path)
    except OSError:
        try:
            temp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def set_run_artifact_downloadable(
    run_dir: Path, relative: str, allow_download: bool
) -> None:
    """Update the artifact visibility manifest for one relative run path."""
    set_run_artifacts_downloadable(run_dir, (relative,), allow_download)


def set_run_artifacts_downloadable(
    run_dir: Path, relatives: Iterable[str], allow_download: bool
) -> None:
    """Atomically hide or unhide relative paths in the run artifact manifest.

    Uses an advisory file lock and temp-file ``os.replace`` so concurrent
    nodes in the same run cannot clobber each other's policy entries. Producer
    attribution stored in the same manifest is preserved.
    """
    normalized: list[str] = []
    for relative in relatives:
        normalized.append("/".join(_segments(relative)))
    if not normalized:
        return
    root = Path(os.path.realpath(run_dir))
    lock_path = root / _ARTIFACT_POLICY_LOCK_FILENAME
    manifest_path = root / ARTIFACT_POLICY_FILENAME
    if (
        allow_download
        and not os.path.lexists(manifest_path)
        and not os.path.lexists(lock_path)
    ):
        return
    wanted = set(normalized)

    def mutate(
        hidden: set[str], producers: dict[str, dict[str, str]]
    ) -> tuple[set[str], dict[str, dict[str, str]], bool]:
        updated = set(hidden)
        if allow_download:
            updated.difference_update(wanted)
        else:
            updated.update(wanted)
        return updated, producers, updated != hidden

    _update_policy_manifest(root, mutate)


def _acquire_policy_lock(lock_path: Path) -> int:
    """Open and exclusively lock ``lock_path``, retrying if unlinked mid-wait."""
    while True:
        lock_fd = os.open(
            lock_path,
            os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o644,
        )
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX)
            held = os.fstat(lock_fd)
            try:
                current = os.lstat(lock_path)
            except FileNotFoundError:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
                os.close(lock_fd)
                continue
            if (held.st_dev, held.st_ino) != (current.st_dev, current.st_ino):
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
                os.close(lock_fd)
                continue
            return lock_fd
        except BaseException:
            os.close(lock_fd)
            raise


def _unlink_policy_lock_if_empty(lock_fd: int, lock_path: Path) -> None:
    """Best-effort unlink of an empty lockfile while holding its exclusive flock."""
    try:
        held = os.fstat(lock_fd)
        if held.st_size != 0:
            return
        current = os.lstat(lock_path)
        if (held.st_dev, held.st_ino) != (current.st_dev, current.st_ino):
            return
        lock_path.unlink(missing_ok=True)
    except OSError:
        return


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
    sweep_orphan_staging_directories()


def _read_stage_owner_marker(directory: Path) -> dict | None:
    marker_path = directory / STAGE_OWNER_FILENAME
    if marker_path.is_symlink() or not marker_path.is_file():
        return None
    try:
        raw = json.loads(marker_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return raw if isinstance(raw, dict) else None


def _stage_attempt_state(
    marker: dict | None, *, now: datetime
) -> tuple[bool, bool]:
    """Return ``(active, identified)`` for a staging owner marker.

    ``identified`` is True when the marker names an attempt row that the
    sweep can evaluate. A stale, terminal, or missing attempt is lost and can
    be removed immediately; unmarked directories only age out after the grace
    window.
    """
    if marker is None:
        return False, False
    attempt_id = marker.get("attempt_id")
    run_id = marker.get("run_id")
    if not isinstance(attempt_id, int) or isinstance(attempt_id, bool):
        return False, False
    try:
        with get_session_factory()() as session:
            query = (
                select(Attempt.status, Attempt.lease_expires_at, Run.status)
                .join(Run, Run.id == Attempt.run_id)
                .where(Attempt.id == attempt_id)
            )
            if isinstance(run_id, int) and not isinstance(run_id, bool):
                query = query.where(Attempt.run_id == run_id)
            row = session.execute(query).first()
    except Exception:
        logger.exception("could not inspect stage owner attempt %s", attempt_id)
        return True, True
    if row is None:
        return False, True
    attempt_status, lease_expires_at, run_status = row
    attempt_value = getattr(attempt_status, "value", str(attempt_status))
    run_value = getattr(run_status, "value", str(run_status))
    if attempt_value != RunStatus.RUNNING.value or run_value != RunStatus.RUNNING.value:
        return False, True
    if lease_expires_at is not None:
        expiry = lease_expires_at
        if expiry.tzinfo is None:
            expiry = expiry.replace(tzinfo=timezone.utc)
        if expiry <= now:
            return False, True
    return True, True


def sweep_orphan_staging_directories(
    *,
    now: float | None = None,
    grace_seconds: float | None = None,
) -> int:
    """Remove orphaned ``to-run-stage-*`` directories under the workdir.

    A directory owned by a running attempt with a live lease is always kept.
    Directories whose owning attempt ended, vanished, or lost its lease are
    removed immediately; unidentified directories are kept until they are
    older than the safety grace window. Symlinks are never followed and the
    managed ``files/<dag>/<run>`` run directories are never touched.
    """
    root = _staging_root()
    if not root.is_dir():
        return 0
    moment = time.time() if now is None else now
    now_utc = datetime.fromtimestamp(moment, tz=timezone.utc)
    grace = (
        ORPHAN_STAGING_GRACE_SECONDS
        if grace_seconds is None
        else max(0.0, float(grace_seconds))
    )
    removed = 0
    try:
        candidates = list(root.glob(f"{_STAGING_PREFIX}*"))
    except OSError:
        return 0
    for candidate in candidates:
        if not candidate.name.startswith(_STAGING_PREFIX):
            continue
        try:
            info = os.lstat(candidate)
        except OSError:
            continue
        if stat.S_ISLNK(info.st_mode):
            try:
                candidate.unlink()
                removed += 1
            except OSError:
                pass
            continue
        if not stat.S_ISDIR(info.st_mode):
            continue
        real = Path(os.path.realpath(candidate))
        if real.parent != root or real == root:
            continue
        marker = _read_stage_owner_marker(real)
        active, identified = _stage_attempt_state(marker, now=now_utc)
        if active:
            continue
        if not identified and moment - info.st_mtime < grace:
            continue
        try:
            shutil.rmtree(real)
            removed += 1
        except OSError:
            logger.exception("could not remove orphan staging directory %s", real)
    return removed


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
    if any(part.startswith(RESERVED_METADATA_PREFIX) for part in parts):
        raise RunFileError("file is missing")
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
