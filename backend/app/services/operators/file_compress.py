"""Compress and extract ZIP and GZIP archives inside the run file folder.

Every source and output path is resolved strictly inside ``run_dir`` (no
absolute paths, no ``..``, no backslashes, no drive prefixes, and no symlinks
at any component). ZIP extraction validates every archive member before any
bytes are written: absolute or traversal names, symlink entries, duplicate or
conflicting members, encrypted entries, oversized archives, and archives with
too many entries are refused. Declared sizes are checked up front and the
actual decompressed stream is bounded while copying, so a lying header cannot
exhaust the disk. Extraction stages files in a hidden directory inside
``run_dir`` and moves them into place only after the whole archive succeeds.

Only the Python standard library (``zipfile`` and ``gzip``) is used; password
encrypted ZIP, RAR, and 7z archives are out of scope.
"""

from __future__ import annotations

import copy
import glob
import gzip
import json
import os
import re
import shutil
import stat
import tempfile
import uuid
import zipfile
import zlib
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from app.database import get_session_factory
from app.models.run import Run
from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    refused,
    running_message,
    started_message,
)
from app.services.operators.types import OperatorOutcome
from app.services.run_files import (
    RunFileError,
    existing_run_directory,
    publish_file,
    record_run_artifact_producer,
    record_run_artifact_producers,
    run_directory,
    set_run_artifact_downloadable,
    set_run_artifacts_downloadable,
)
from app.services.xcom import XcomError, xcom_line

_OPERATOR = "file_compress"
_ACTIONS = ("compress", "extract")
_FORMATS = ("zip", "gzip")
_DRIVE = re.compile(r"^[A-Za-z]:")
_GLOB_CHARS = frozenset("*?[")

DEFAULT_MAX_ARCHIVE_BYTES = 500 * 1024 * 1024
DEFAULT_MAX_ARCHIVE_FILES = 1000
MAX_PATH_CHARS = 1024
_MAX_PART_BYTES = 255
_COPY_CHUNK = 1024 * 1024
_MAX_XCOM_FILES = 50
_MAX_XCOM_FILES_CHARS = 3800
_PARTIAL_SUFFIX = ".partial"


class FileCompressRejected(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


class _Cancelled(Exception):
    pass


@dataclass(frozen=True)
class FileCompressRequest:
    action: Literal["compress", "extract"]
    format: Literal["zip", "gzip"]
    source_paths: tuple[str, ...]
    output_path: str
    output_is_dir_hint: bool
    overwrite: bool
    allow_download: bool = True


@dataclass(frozen=True)
class CompressResult:
    output_path: str
    files: tuple[str, ...]
    size_bytes: int
    file_count: int


@dataclass(frozen=True)
class _ZipMember:
    info: zipfile.ZipInfo
    parts: tuple[str, ...]


# ---------------------------------------------------------------------------
# Public entry points
# ---------------------------------------------------------------------------


def parse_request(config: Mapping[str, object]) -> FileCompressRequest:
    action = _choice(config.get("action"), _ACTIONS, "compress", "action")
    archive_format = _choice(config.get("format"), _FORMATS, "zip", "format")
    sources = _source_paths(config.get("source_paths"))
    if action == "extract":
        if len(sources) != 1:
            raise FileCompressRejected("extract requires exactly one archive in source_paths")
        if any(char in sources[0] for char in _GLOB_CHARS):
            raise FileCompressRejected(
                "extract source_paths must name one archive without glob patterns"
            )
    output_path, output_is_dir_hint = _output_path(config.get("output_path"), action)
    overwrite = _overwrite(config.get("overwrite"))
    allow_download = _allow_download(config.get("allow_download"))
    return FileCompressRequest(
        action=action,  # type: ignore[arg-type]
        format=archive_format,  # type: ignore[arg-type]
        source_paths=sources,
        output_path=output_path,
        output_is_dir_hint=output_is_dir_hint,
        overwrite=overwrite,
        allow_download=allow_download,
    )


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        request = parse_request(ctx.config)
    except FileCompressRejected as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    try:
        root = run_directory(ctx.dag_id, ctx.run_id)
    except RunFileError as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    try:
        _preflight_xcom(request)
    except FileCompressRejected as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)

    append_log(ctx.log_path, started_message(_OPERATOR), level="INFO")
    action_label = "extract" if request.action == "extract" else "compress"
    shown_sources = _shown_sources(ctx.visible, request.source_paths)
    shown_output = _shown_output(ctx.visible, request.output_path)
    append_log(
        ctx.log_path,
        running_message(
            _OPERATOR,
            f"{action_label} {request.format}: {shown_sources} -> {shown_output}",
        ),
        level="INFO",
    )
    try:
        if request.action == "compress":
            result = _compress(root, request, ctx)
        else:
            result = _extract(root, request, ctx)
    except _Cancelled:
        append_log(ctx.log_path, cancelled_message(_OPERATOR), level="WARN")
        return OperatorOutcome("cancelled", "cancelled")
    except FileCompressRejected as exc:
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=False)
    except Exception as exc:  # noqa: BLE001 - never crash the worker on unexpected I/O errors
        if ctx.cancel.cancelled:
            append_log(ctx.log_path, cancelled_message(_OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")
        reason = _failure_reason(exc)
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, reason), level="ERROR")
        return OperatorOutcome("failed", reason, retryable=False)

    payload = {
        "output_path": result.output_path,
        "file_count": result.file_count,
        "size_bytes": result.size_bytes,
        "files": _bounded_files_json(result.files),
    }
    try:
        line = xcom_line(payload)
    except XcomError as exc:
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=False)
    append_log(ctx.log_path, line, level="INFO")
    if request.action == "compress":
        if request.format == "gzip":
            summary = f"{shown_sources} -> {shown_output} ({result.size_bytes} bytes)"
        else:
            summary = f"{result.file_count} files -> {shown_output} ({result.size_bytes} bytes)"
    elif request.format == "gzip":
        summary = f"{shown_sources} -> {shown_output} (1 file, {result.size_bytes} bytes)"
    else:
        summary = (
            f"{shown_sources} -> {shown_output} "
            f"({result.file_count} files, {result.size_bytes} bytes)"
        )
    append_log(ctx.log_path, exited_message(_OPERATOR, 0, summary), level="INFO")
    return OperatorOutcome("success", "completed")


def check(config: dict, env: CheckEnv) -> str | None:
    try:
        request = parse_request(config)
    except FileCompressRejected as exc:
        return f"{_OPERATOR}: {exc.reason}"
    if env.run_id is None or _is_dynamic(request):
        return None
    with get_session_factory()() as session:
        run = session.get(Run, env.run_id)
        dag_id = run.dag_id if run is not None else None
    if dag_id is None:
        return None
    try:
        root = existing_run_directory(dag_id, env.run_id)
        if root is None:
            first = request.source_paths[0]
            if request.action == "compress" and any(char in first for char in _GLOB_CHARS):
                raise FileCompressRejected(f"source_paths matched no files: {first}")
            raise FileCompressRejected(f"source file is missing: {first}")
        _check_static_request(root, request)
    except RunFileError as exc:
        return f"{_OPERATOR}: {exc.reason}"
    except FileCompressRejected as exc:
        return f"{_OPERATOR}: {exc.reason}"
    return None


def _check_static_request(root: Path, request: FileCompressRequest) -> None:
    if request.action == "compress":
        sources = _expand_sources(root, request)
        if request.format == "gzip" and len(sources) != 1:
            raise FileCompressRejected(
                f"gzip compression requires exactly one source file (matched {len(sources)})"
            )
        _preflight_output_file(root, request, sources, create_parent=False)
        return
    source = _resolve_existing_file(root, request.source_paths[0], "source_paths")
    _preflight_extract_paths(root, request, source)


# ---------------------------------------------------------------------------
# Config parsing and relative path validation
# ---------------------------------------------------------------------------


def _choice(value: object, allowed: tuple[str, ...], default: str, name: str) -> str:
    if value is None:
        return default
    if not isinstance(value, str) or value not in allowed:
        raise FileCompressRejected(f"{name} must be " + _option_list(allowed))
    return value


def _option_list(values: tuple[str, ...]) -> str:
    if len(values) == 1:
        return values[0]
    if len(values) == 2:
        return f"{values[0]} or {values[1]}"
    return ", ".join(values[:-1]) + f", or {values[-1]}"


def _overwrite(value: object) -> bool:
    if value is None:
        return True
    if not isinstance(value, bool):
        raise FileCompressRejected("overwrite must be true or false")
    return value


def _allow_download(value: object) -> bool:
    if value is None:
        return True
    if not isinstance(value, bool):
        raise FileCompressRejected("allow_download must be true or false")
    return value


def _source_paths(value: object) -> tuple[str, ...]:
    if value is None:
        raise FileCompressRejected("source_paths is required")
    raw_items: list[object]
    if isinstance(value, str):
        raw_items = [value]
    elif isinstance(value, (list, tuple)):
        raw_items = list(value)
    else:
        raise FileCompressRejected("source_paths must be a list of relative paths")
    items: list[str] = []
    for raw in raw_items:
        if not isinstance(raw, str):
            raise FileCompressRejected("source_paths must be a list of relative paths")
        if "\x00" in raw:
            raise FileCompressRejected("source_paths escapes the run directory")
        for piece in re.split(r"[\n,]", raw):
            candidate = piece.strip()
            if candidate == "":
                continue
            _validate_relative(candidate, "source_paths")
            items.append(candidate)
    if not items:
        raise FileCompressRejected("source_paths is required")
    return tuple(items)


def _output_path(value: object, action: str) -> tuple[str, bool]:
    if not isinstance(value, str) or value.strip() == "" or "\x00" in value:
        raise FileCompressRejected("output_path is required")
    candidate = value.strip()
    is_dir_hint = candidate.endswith("/")
    if action == "compress" and is_dir_hint:
        raise FileCompressRejected("output_path must name a file")
    parts = _validate_relative(
        candidate.rstrip("/") if is_dir_hint else candidate, "output_path"
    )
    return "/".join(parts), is_dir_hint


def _validate_relative(value: str, what: str) -> tuple[str, ...]:
    if (
        value == ""
        or "\x00" in value
        or "\\" in value
        or value.startswith("/")
        or _DRIVE.match(value)
    ):
        raise FileCompressRejected(f"{what} escapes the run directory")
    parts = tuple(value.split("/"))
    if any(part in {"", ".", ".."} for part in parts):
        raise FileCompressRejected(f"{what} escapes the run directory")
    if len(value) > MAX_PATH_CHARS or any(
        len(part.encode("utf-8", errors="surrogatepass")) > _MAX_PART_BYTES for part in parts
    ):
        raise FileCompressRejected(f"{what} is too long")
    return parts


def _is_dynamic(request: FileCompressRequest) -> bool:
    values = (request.output_path, *request.source_paths)
    return any("{{" in value or "}}" in value for value in values)


# ---------------------------------------------------------------------------
# Safe filesystem helpers inside the run directory
# ---------------------------------------------------------------------------


def _lstat_walk(
    root: Path,
    parts: tuple[str, ...],
    *,
    escape_reason: str,
    blocked_parent_reason: str,
) -> tuple[Path, os.stat_result | None]:
    """Walk ``parts`` below ``root`` without following symlinks.

    Returns the candidate path and its lstat result, or ``None`` when the path
    or one of its parents does not exist. A symlink at any component raises
    ``escape_reason``. A non-directory parent raises ``blocked_parent_reason``.
    """
    current = root
    info: os.stat_result | None = None
    for index, part in enumerate(parts):
        candidate = current / part
        try:
            info = os.lstat(candidate)
        except FileNotFoundError:
            return candidate, None
        except OSError:
            return candidate, None
        if stat.S_ISLNK(info.st_mode):
            raise FileCompressRejected(escape_reason)
        if index < len(parts) - 1 and not stat.S_ISDIR(info.st_mode):
            raise FileCompressRejected(blocked_parent_reason)
        current = candidate
    return current, info


def _resolve_existing_file(root: Path, relative: str, what: str) -> Path:
    parts = _validate_relative(relative, what)
    path, info = _lstat_walk(
        root,
        parts,
        escape_reason=f"{what} escapes the run directory",
        blocked_parent_reason=f"source path is not a file: {relative}",
    )
    if info is None:
        raise FileCompressRejected(f"source file is missing: {relative}")
    if not stat.S_ISREG(info.st_mode):
        raise FileCompressRejected(f"source path is not a file: {relative}")
    _assert_inside(root, path, f"{what} escapes the run directory")
    return path


def _assert_inside(root: Path, path: Path, reason: str) -> None:
    real_root = Path(os.path.realpath(root))
    try:
        real = Path(os.path.realpath(path))
    except OSError:
        raise FileCompressRejected(reason) from None
    if real == real_root or not real.is_relative_to(real_root):
        raise FileCompressRejected(reason)


def _partial_path(final: Path) -> Path:
    stem = final.name[:80]
    return final.parent / f".{stem}.{uuid.uuid4().hex[:10]}{_PARTIAL_SUFFIX}"


def _discard(path: Path | None) -> None:
    if path is None:
        return
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _ensure_dir_chain(
    root: Path,
    parts: tuple[str, ...],
    *,
    created: list[Path] | None = None,
) -> Path:
    current = root
    for part in parts:
        candidate = current / part
        try:
            info = os.lstat(candidate)
        except FileNotFoundError:
            try:
                candidate.mkdir()
            except FileExistsError:
                info = os.lstat(candidate)
                if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
                    raise FileCompressRejected("output_path escapes the run directory") from None
            except OSError:
                raise FileCompressRejected("output_path could not be created") from None
            else:
                if created is not None:
                    created.append(candidate)
            current = candidate
            continue
        if stat.S_ISLNK(info.st_mode):
            raise FileCompressRejected("output_path escapes the run directory")
        if not stat.S_ISDIR(info.st_mode):
            raise FileCompressRejected("output_path parent is not a directory")
        current = candidate
    return current


def _remove_created_dirs(created: list[Path]) -> None:
    for path in reversed(created):
        try:
            path.rmdir()
        except OSError:
            pass


def _prepare_file_target(
    root: Path,
    parts: tuple[str, ...],
    *,
    create: bool,
    created: list[Path] | None = None,
) -> Path:
    """Validate every parent directory of ``parts`` and optionally create it."""
    if create:
        parent = _ensure_dir_chain(root, parts[:-1], created=created)
        return parent / parts[-1]
    current = root
    for part in parts[:-1]:
        candidate = current / part
        try:
            info = os.lstat(candidate)
        except FileNotFoundError:
            return root.joinpath(*parts)
        except OSError:
            raise FileCompressRejected("output_path could not be read") from None
        if stat.S_ISLNK(info.st_mode):
            raise FileCompressRejected("output_path escapes the run directory")
        if not stat.S_ISDIR(info.st_mode):
            raise FileCompressRejected("output_path parent is not a directory")
        current = candidate
    return current / parts[-1]


# ---------------------------------------------------------------------------
# Limits
# ---------------------------------------------------------------------------


def _env_positive_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = int(raw.strip())
    except ValueError:
        return default
    if value <= 0:
        return default
    return value


def _max_archive_bytes() -> int:
    return _env_positive_int("OPERATOR_MAX_ARCHIVE_BYTES", DEFAULT_MAX_ARCHIVE_BYTES)


def _max_archive_files() -> int:
    return _env_positive_int("OPERATOR_MAX_ARCHIVE_FILES", DEFAULT_MAX_ARCHIVE_FILES)


def _size_limit_reason(limit: int) -> str:
    return f"archive exceeds maximum uncompressed size of {limit} bytes"


# ---------------------------------------------------------------------------
# Compress
# ---------------------------------------------------------------------------


def _compress(root: Path, request: FileCompressRequest, ctx: AttemptCtx) -> CompressResult:
    sources = _expand_sources(root, request)
    if request.format == "gzip" and len(sources) != 1:
        raise FileCompressRejected(
            f"gzip compression requires exactly one source file (matched {len(sources)})"
        )
    final = _preflight_output_file(root, request, sources, create_parent=True)
    output_rel = request.output_path
    partial: Path | None = None
    try:
        if request.format == "gzip":
            partial = _write_gzip(sources[0][1], final, ctx)
        else:
            partial = _write_zip(sources, final, ctx)
        if not request.allow_download:
            set_run_artifact_downloadable(root, output_rel, False)
        size_bytes = publish_file(partial, final)
        if request.allow_download:
            set_run_artifact_downloadable(root, output_rel, True)
        record_run_artifact_producer(
            root,
            final.relative_to(root).as_posix(),
            node_id=ctx.node_id,
            node_name=ctx.node_name or ctx.node_id,
        )
        partial = None
    except FileCompressRejected:
        _discard(partial)
        raise
    except Exception:
        _discard(partial)
        raise
    files = tuple(relative for relative, _path in sources)
    return CompressResult(
        output_path=output_rel,
        files=files,
        size_bytes=size_bytes,
        file_count=len(files),
    )


def _expand_sources(root: Path, request: FileCompressRequest) -> list[tuple[str, Path]]:
    output_rel = request.output_path
    found: list[tuple[str, Path]] = []
    seen: set[str] = set()
    for pattern in request.source_paths:
        if not any(char in pattern for char in _GLOB_CHARS):
            relative = "/".join(_validate_relative(pattern, "source_paths"))
            path = _resolve_existing_file(root, relative, "source_paths")
            if relative == output_rel:
                raise FileCompressRejected("output_path cannot overwrite a source file")
            if relative not in seen:
                seen.add(relative)
                found.append((relative, path))
            continue
        matches: list[tuple[str, Path]] = []
        for match in sorted(glob.iglob(pattern, root_dir=str(root), recursive=True)):
            candidate = match.replace(os.sep, "/")
            if candidate == output_rel:
                continue
            if candidate.endswith(_PARTIAL_SUFFIX):
                continue
            parts = _validate_relative(candidate, "source_paths")
            if any(part.startswith(".") for part in parts):
                continue
            path, info = _lstat_walk(
                root,
                parts,
                escape_reason="source_paths escapes the run directory",
                blocked_parent_reason=f"source path is not a file: {candidate}",
            )
            if info is None or stat.S_ISDIR(info.st_mode):
                continue
            if not stat.S_ISREG(info.st_mode):
                raise FileCompressRejected(f"source path is not a file: {candidate}")
            _assert_inside(root, path, "source_paths escapes the run directory")
            matches.append((candidate, path))
        if not matches:
            raise FileCompressRejected(f"source_paths matched no files: {pattern}")
        for relative, path in matches:
            if relative in seen:
                continue
            seen.add(relative)
            found.append((relative, path))
    if not found:
        raise FileCompressRejected("source_paths matched no files")
    return found


def _preflight_output_file(
    root: Path,
    request: FileCompressRequest,
    sources: list[tuple[str, Path]],
    *,
    create_parent: bool,
) -> Path:
    parts = _validate_relative(request.output_path, "output_path")
    final = _prepare_file_target(root, parts, create=create_parent)
    try:
        info = os.lstat(final)
    except FileNotFoundError:
        info = None
    if info is not None:
        if stat.S_ISLNK(info.st_mode):
            raise FileCompressRejected("output_path escapes the run directory")
        if not stat.S_ISREG(info.st_mode):
            raise FileCompressRejected("output_path is not a file")
        if not request.overwrite:
            raise FileCompressRejected(f"output already exists: {request.output_path}")
    real_final = Path(os.path.realpath(final))
    for _relative, source in sources:
        if Path(os.path.realpath(source)) == real_final:
            raise FileCompressRejected("output_path cannot overwrite a source file")
    if create_parent and final.parent != root:
        _assert_inside(root, final.parent, "output_path escapes the run directory")
    return final


def _write_zip(
    sources: list[tuple[str, Path]],
    final: Path,
    ctx: AttemptCtx,
) -> Path:
    partial = _partial_path(final)
    try:
        with zipfile.ZipFile(
            partial, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True
        ) as archive:
            for relative, source in sources:
                _check_cancel(ctx)
                try:
                    info = zipfile.ZipInfo.from_file(
                        source, arcname=relative, strict_timestamps=False
                    )
                    info.compress_type = zipfile.ZIP_DEFLATED
                    with source.open("rb") as reader, archive.open(info, "w") as writer:
                        while True:
                            _check_cancel(ctx)
                            chunk = reader.read(_COPY_CHUNK)
                            if not chunk:
                                break
                            writer.write(chunk)
                except OSError:
                    raise FileCompressRejected("source file could not be read") from None
    except FileCompressRejected:
        _discard(partial)
        raise
    except _Cancelled:
        _discard(partial)
        raise
    return partial


def _write_gzip(source: Path, final: Path, ctx: AttemptCtx) -> Path:
    partial = _partial_path(final)
    try:
        try:
            reader = source.open("rb")
        except OSError:
            raise FileCompressRejected("source file could not be read") from None
        with (
            reader,
            partial.open("wb") as raw,
            gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as writer,
        ):
            while True:
                _check_cancel(ctx)
                chunk = reader.read(_COPY_CHUNK)
                if not chunk:
                    break
                writer.write(chunk)
    except FileCompressRejected:
        _discard(partial)
        raise
    except _Cancelled:
        _discard(partial)
        raise
    except OSError:
        _discard(partial)
        raise FileCompressRejected("output_path could not be written") from None
    return partial


# ---------------------------------------------------------------------------
# Extract
# ---------------------------------------------------------------------------


def _extract(root: Path, request: FileCompressRequest, ctx: AttemptCtx) -> CompressResult:
    source_rel = request.source_paths[0]
    source = _resolve_existing_file(root, source_rel, "source_paths")
    if request.format == "gzip":
        return _extract_gzip(root, request, source, ctx)
    return _extract_zip(root, request, source, ctx)


def _preflight_extract_paths(
    root: Path, request: FileCompressRequest, source: Path
) -> None:
    """Validate extraction destinations without creating any directory."""
    del source
    output_parts = _validate_relative(request.output_path, "output_path")
    path, info = _lstat_walk(
        root,
        output_parts,
        escape_reason="output_path escapes the run directory",
        blocked_parent_reason="output_path parent is not a directory",
    )
    if request.format == "zip":
        if info is not None and not stat.S_ISDIR(info.st_mode):
            raise FileCompressRejected("extract destination is not a directory")
        return
    is_dir = request.output_is_dir_hint or (info is not None and stat.S_ISDIR(info.st_mode))
    final_parts = (
        output_parts + (_gzip_member_name(request.source_paths[0].rsplit("/", 1)[-1]),)
        if is_dir
        else output_parts
    )
    final_rel = "/".join(final_parts)
    if final_rel == request.source_paths[0]:
        raise FileCompressRejected("output_path cannot overwrite the source archive")
    _target, target_info = _lstat_walk(
        root,
        final_parts,
        escape_reason="output_path escapes the run directory",
        blocked_parent_reason="output_path parent is not a directory",
    )
    if target_info is not None:
        if not stat.S_ISREG(target_info.st_mode):
            raise FileCompressRejected("output_path is not a file")
        if not request.overwrite:
            raise FileCompressRejected(f"output already exists: {final_rel}")
    del path


def _extract_zip(
    root: Path, request: FileCompressRequest, source: Path, ctx: AttemptCtx
) -> CompressResult:
    dest_parts = _validate_relative(request.output_path, "output_path")
    _preflight_extract_paths(root, request, source)
    max_bytes = _max_archive_bytes()
    max_files = _max_archive_files()
    try:
        archive = zipfile.ZipFile(source, "r")
    except (zipfile.BadZipFile, zipfile.LargeZipFile, OSError):
        raise FileCompressRejected("file is not a valid ZIP archive") from None
    stage: Path | None = None
    try:
        with archive:
            files, dir_paths = _plan_zip(archive, max_bytes, max_files)
            _check_zip_destination(root, dest_parts, files, dir_paths, request.overwrite)
            stage = Path(
                tempfile.mkdtemp(prefix=".filecompress-", suffix=_PARTIAL_SUFFIX, dir=root)
            )
            total_written = _extract_zip_members(archive, files, stage, max_bytes, ctx)
        planned_extracted = sorted(
            f"{request.output_path}/{'/'.join(member.parts)}"
            for member in files
        )
        if not request.allow_download:
            set_run_artifacts_downloadable(root, planned_extracted, False)
        _commit_zip(root, dest_parts, files, dir_paths, stage, request.overwrite)
        if request.allow_download:
            set_run_artifacts_downloadable(root, planned_extracted, True)
        record_run_artifact_producers(
            root,
            planned_extracted,
            node_id=ctx.node_id,
            node_name=ctx.node_name or ctx.node_id,
        )
        shutil.rmtree(stage, ignore_errors=True)
        stage = None
    except (FileCompressRejected, _Cancelled):
        raise
    except (zipfile.BadZipFile, zipfile.LargeZipFile, zlib.error, EOFError):
        raise FileCompressRejected("file is not a valid ZIP archive") from None
    except NotImplementedError:
        raise FileCompressRejected(
            "archive member uses an unsupported compression method"
        ) from None
    except RuntimeError:
        raise FileCompressRejected(
            "archive member is encrypted and cannot be extracted"
        ) from None
    finally:
        if stage is not None:
            shutil.rmtree(stage, ignore_errors=True)

    extracted = sorted(
        f"{request.output_path}/{'/'.join(member.parts)}"
        for member in files
    )
    return CompressResult(
        output_path=request.output_path,
        files=tuple(extracted),
        size_bytes=total_written,
        file_count=len(files),
    )


def _plan_zip(
    archive: zipfile.ZipFile, max_bytes: int, max_files: int
) -> tuple[list[_ZipMember], set[tuple[str, ...]]]:
    infos = archive.infolist()
    if len(infos) > max_files:
        raise FileCompressRejected(f"archive exceeds maximum file count of {max_files}")
    files: list[_ZipMember] = []
    file_paths: set[tuple[str, ...]] = set()
    dir_paths: set[tuple[str, ...]] = set()
    total_declared = 0
    for info in infos:
        label = _safe_label(info.filename)
        if info.flag_bits & 0x1:
            raise FileCompressRejected(f"archive member is encrypted: {label}")
        name = info.filename
        if (
            not isinstance(name, str)
            or name == ""
            or "\x00" in name
            or "\\" in name
            or name.startswith("/")
            or _DRIVE.match(name)
        ):
            raise FileCompressRejected(f"archive member escapes output directory: {label}")
        stripped = name.rstrip("/")
        if stripped == "":
            raise FileCompressRejected(f"archive member escapes output directory: {label}")
        parts = tuple(stripped.split("/"))
        if any(part in {"", ".", ".."} for part in parts):
            raise FileCompressRejected(f"archive member escapes output directory: {label}")
        if len(stripped) > MAX_PATH_CHARS or any(
            len(part.encode("utf-8", errors="surrogatepass")) > _MAX_PART_BYTES
            for part in parts
        ):
            raise FileCompressRejected(f"archive member path is too long: {label}")
        mode = (info.external_attr >> 16) & 0xFFFF
        kind = stat.S_IFMT(mode) if mode else 0
        if stat.S_ISLNK(mode):
            raise FileCompressRejected(f"archive contains a symlink entry: {label}")
        is_dir = name.endswith("/") or kind == stat.S_IFDIR
        if is_dir:
            if kind not in (0, stat.S_IFDIR):
                raise FileCompressRejected(f"archive contains an unsupported entry: {label}")
            for depth in range(1, len(parts) + 1):
                dir_paths.add(parts[:depth])
            continue
        if kind not in (0, stat.S_IFREG):
            raise FileCompressRejected(f"archive contains an unsupported entry: {label}")
        if parts in file_paths:
            raise FileCompressRejected(f"archive contains a duplicate member: {label}")
        file_paths.add(parts)
        size = info.file_size
        if not isinstance(size, int) or isinstance(size, bool) or size < 0:
            raise FileCompressRejected(f"archive member has an invalid size: {label}")
        total_declared += size
        if total_declared > max_bytes:
            raise FileCompressRejected(_size_limit_reason(max_bytes))
        files.append(_ZipMember(info=info, parts=parts))
    for member in files:
        for depth in range(1, len(member.parts)):
            dir_paths.add(member.parts[:depth])
    for member in files:
        if member.parts in dir_paths:
            raise FileCompressRejected(
                "archive member conflicts with another entry: "
                f"{_safe_label(member.info.filename)}"
            )
    return files, dir_paths


def _check_zip_destination(
    root: Path,
    dest_parts: tuple[str, ...],
    files: list[_ZipMember],
    dir_paths: set[tuple[str, ...]],
    overwrite: bool,
) -> None:
    _dest, dest_info = _lstat_walk(
        root,
        dest_parts,
        escape_reason="output_path escapes the run directory",
        blocked_parent_reason="output_path parent is not a directory",
    )
    if dest_info is not None and not stat.S_ISDIR(dest_info.st_mode):
        raise FileCompressRejected("extract destination is not a directory")
    for member in files:
        target = dest_parts + member.parts
        relative = "/".join(target)
        _path, info = _lstat_walk(
            root,
            target,
            escape_reason="output_path escapes the run directory",
            blocked_parent_reason=f"extraction target conflicts with an existing file: {relative}",
        )
        if info is None:
            continue
        if stat.S_ISLNK(info.st_mode):
            raise FileCompressRejected("output_path escapes the run directory")
        if stat.S_ISDIR(info.st_mode):
            raise FileCompressRejected(f"extraction target conflicts with a directory: {relative}")
        if not overwrite:
            raise FileCompressRejected(f"output already exists: {relative}")
    for dir_parts in dir_paths:
        target = dest_parts + dir_parts
        relative = "/".join(target)
        _path, info = _lstat_walk(
            root,
            target,
            escape_reason="output_path escapes the run directory",
            blocked_parent_reason=f"extraction target conflicts with an existing file: {relative}",
        )
        if info is not None and not stat.S_ISDIR(info.st_mode):
            raise FileCompressRejected(
                f"extraction target conflicts with an existing file: {relative}"
            )


def _extract_zip_members(
    archive: zipfile.ZipFile,
    files: list[_ZipMember],
    stage: Path,
    max_bytes: int,
    ctx: AttemptCtx,
) -> int:
    total_written = 0
    for index, member in enumerate(files):
        _check_cancel(ctx)
        label = _safe_label(member.info.filename)
        declared_size = member.info.file_size
        # ZipExtFile truncates at the central-directory file_size. Probe with
        # an enlarged declared size so actual decompressed bytes beyond a lying
        # declaration are read and rejected instead of silently dropped.
        probe = copy.copy(member.info)
        probe.file_size = max_bytes + 1
        try:
            source = archive.open(probe, "r")
        except NotImplementedError:
            raise FileCompressRejected(
                f"archive member uses an unsupported compression method: {label}"
            ) from None
        except RuntimeError:
            raise FileCompressRejected(f"archive member is encrypted: {label}") from None
        member_written = 0
        with source, (stage / f"file-{index}").open("wb") as target:
            while True:
                _check_cancel(ctx)
                remaining = max_bytes - total_written
                if remaining < 0:
                    raise FileCompressRejected(_size_limit_reason(max_bytes))
                chunk = source.read(min(_COPY_CHUNK, remaining + 1))
                if not chunk:
                    break
                total_written += len(chunk)
                member_written += len(chunk)
                if total_written > max_bytes:
                    raise FileCompressRejected(_size_limit_reason(max_bytes))
                if member_written > declared_size:
                    raise FileCompressRejected(
                        f"archive member exceeds its declared size: {label}"
                    )
                target.write(chunk)
        if member_written != declared_size:
            raise FileCompressRejected(
                f"archive member size does not match its declared size: {label}"
            )
    return total_written


def _commit_zip(
    root: Path,
    dest_parts: tuple[str, ...],
    files: list[_ZipMember],
    dir_paths: set[tuple[str, ...]],
    stage: Path,
    overwrite: bool,
) -> None:
    dest = _ensure_dir_chain(root, dest_parts)
    _assert_inside(root, dest, "output_path escapes the run directory")
    for dir_parts in sorted(dir_paths, key=lambda item: (len(item), item)):
        created = _ensure_dir_chain(root, dest_parts + dir_parts)
        _assert_inside(root, created, "output_path escapes the run directory")
    ordered = sorted(enumerate(files), key=lambda item: item[1].parts)
    for index, member in ordered:
        target_parts = dest_parts + member.parts
        relative = "/".join(target_parts)
        parent = _ensure_dir_chain(root, target_parts[:-1])
        target = parent / target_parts[-1]
        try:
            info = os.lstat(target)
        except FileNotFoundError:
            info = None
        if info is not None:
            if stat.S_ISLNK(info.st_mode):
                raise FileCompressRejected("output_path escapes the run directory")
            if stat.S_ISDIR(info.st_mode):
                raise FileCompressRejected(
                    f"extraction target conflicts with a directory: {relative}"
                )
            if not overwrite:
                raise FileCompressRejected(f"output already exists: {relative}")
        os.replace(stage / f"file-{index}", target)


def _gzip_member_name(archive_name: str) -> str:
    lowered = archive_name.lower()
    if lowered.endswith(".tgz") and len(archive_name) > 4:
        stem = archive_name[:-4] + ".tar"
        if stem not in {"", ".", ".."}:
            return stem
    if lowered.endswith(".gz") and len(archive_name) > 3:
        stem = archive_name[:-3]
        if stem not in {"", ".", ".."}:
            return stem
    return f"{archive_name}.out" if archive_name not in {"", ".", ".."} else "extracted"


def _extract_gzip(
    root: Path, request: FileCompressRequest, source: Path, ctx: AttemptCtx
) -> CompressResult:
    output_parts = _validate_relative(request.output_path, "output_path")
    _path, info = _lstat_walk(
        root,
        output_parts,
        escape_reason="output_path escapes the run directory",
        blocked_parent_reason="output_path parent is not a directory",
    )
    use_directory = request.output_is_dir_hint or (
        info is not None and stat.S_ISDIR(info.st_mode)
    )
    if use_directory:
        member_name = _gzip_member_name(request.source_paths[0].rsplit("/", 1)[-1])
        final_parts = output_parts + (member_name,)
    else:
        final_parts = output_parts
    final_rel = "/".join(final_parts)
    if final_rel == request.source_paths[0]:
        raise FileCompressRejected("output_path cannot overwrite the source archive")
    created_dirs: list[Path] = []
    final = _prepare_file_target(
        root, final_parts, create=True, created=created_dirs
    )
    partial: Path | None = None
    try:
        try:
            target_info = os.lstat(final)
        except FileNotFoundError:
            target_info = None
        if target_info is not None:
            if stat.S_ISLNK(target_info.st_mode):
                raise FileCompressRejected("output_path escapes the run directory")
            if not stat.S_ISREG(target_info.st_mode):
                raise FileCompressRejected("output_path is not a file")
            if not request.overwrite:
                raise FileCompressRejected(f"output already exists: {final_rel}")
        if final.parent != root:
            _assert_inside(root, final.parent, "output_path escapes the run directory")
        max_bytes = _max_archive_bytes()
        partial = _partial_path(final)
        total_written = 0
        try:
            with partial.open("wb") as writer:
                try:
                    with gzip.open(source, "rb") as reader:
                        while True:
                            _check_cancel(ctx)
                            remaining = max_bytes - total_written
                            if remaining < 0:
                                raise FileCompressRejected(_size_limit_reason(max_bytes))
                            chunk = reader.read(min(_COPY_CHUNK, remaining + 1))
                            if not chunk:
                                break
                            total_written += len(chunk)
                            if total_written > max_bytes:
                                raise FileCompressRejected(_size_limit_reason(max_bytes))
                            writer.write(chunk)
                except (gzip.BadGzipFile, EOFError, zlib.error):
                    raise FileCompressRejected("file is not a valid GZIP archive") from None
            if not request.allow_download:
                set_run_artifact_downloadable(root, final_rel, False)
            size_bytes = publish_file(partial, final)
            if request.allow_download:
                set_run_artifact_downloadable(root, final_rel, True)
            record_run_artifact_producer(
                root,
                final_rel,
                node_id=ctx.node_id,
                node_name=ctx.node_name or ctx.node_id,
            )
            partial = None
        except FileCompressRejected:
            _discard(partial)
            raise
        except _Cancelled:
            _discard(partial)
            raise
        except OSError:
            _discard(partial)
            raise FileCompressRejected("output_path could not be written") from None
    except Exception:
        _discard(partial)
        _remove_created_dirs(created_dirs)
        raise
    return CompressResult(
        output_path=final_rel,
        files=(final_rel,),
        size_bytes=size_bytes,
        file_count=1,
    )


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def _shown_sources(visible: Mapping[str, object], fallback: tuple[str, ...]) -> str:
    raw = visible.get("source_paths")
    if isinstance(raw, str) and raw.strip():
        return " ".join(raw.split())
    if isinstance(raw, (list, tuple)) and raw and all(isinstance(item, str) for item in raw):
        return " ".join(", ".join(item.strip() for item in raw if item.strip()).split())
    return " ".join(", ".join(fallback).split())


def _shown_output(visible: Mapping[str, object], fallback: str) -> str:
    value = visible.get("output_path")
    if isinstance(value, str) and value.strip():
        return " ".join(value.split())
    return " ".join(fallback.split())


def _safe_label(value: object) -> str:
    text = " ".join(str(value).split())
    text = text.replace("\x00", "?")
    return text[:80] if len(text) > 80 else text


def _failure_reason(exc: Exception) -> str:
    text = str(exc).strip()
    if not text:
        return "file operation failed"
    line = text.splitlines()[0].strip()
    return line[:240] if line else "file operation failed"


def _check_cancel(ctx: AttemptCtx) -> None:
    if ctx.cancel.cancelled:
        raise _Cancelled()


def _bounded_files_json(files: tuple[str, ...] | list[str]) -> str:
    bounded = list(files)[:_MAX_XCOM_FILES]
    rendered = json.dumps(bounded, separators=(",", ":"), ensure_ascii=False)
    while len(rendered) > _MAX_XCOM_FILES_CHARS and bounded:
        bounded = bounded[: len(bounded) // 2] if len(bounded) > 1 else []
        rendered = json.dumps(bounded, separators=(",", ":"), ensure_ascii=False)
    return rendered


def _preflight_xcom(request: FileCompressRequest) -> None:
    payload = {
        "output_path": request.output_path,
        "file_count": 1,
        "size_bytes": 0,
        "files": _bounded_files_json([request.output_path]),
    }
    try:
        xcom_line(payload)
    except XcomError as exc:
        raise FileCompressRejected(exc.reason) from None
