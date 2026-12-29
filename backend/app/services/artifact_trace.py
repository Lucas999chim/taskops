"""Trace which node wrote each run artifact.

Parallel nodes share one run directory. A directory diff taken before and
after a node cannot tell who created a file when two nodes overlap: the node
that finishes first observes every file created by the other node as well.
Instead, an active trace is inherited by the operator subprocess (through
``LD_PRELOAD`` and a trace file path in the environment). The small native
interposer in ``native/taskops_runattr.c`` records write-intent opens, renames,
links, and truncates, so each node only claims the paths its own process tree
actually wrote.

When the native tracer is unavailable (for example a source checkout without
a C compiler), callers fall back to the historical before/after snapshot diff.
"""

from __future__ import annotations

import os
import uuid
from contextvars import ContextVar
from pathlib import Path

from app.services.run_files import RESERVED_METADATA_PREFIX, RunFileError, resolve_run_file


LIBRARY_ENV = "TASKOPS_RUNATTR_LIB"
TRACE_ENV = "TASKOPS_RUNATTR_TRACE"
_DEFAULT_LIBRARY = Path(__file__).resolve().parents[1] / "native" / "libtaskops_runattr.so"
_ACTIVE: ContextVar["ArtifactTrace | None"] = ContextVar(
    "taskops_artifact_trace", default=None
)


def library_path() -> Path | None:
    """Return the configured native tracer library, or ``None`` when absent."""
    configured = os.environ.get(LIBRARY_ENV, "").strip()
    candidate = Path(configured) if configured else _DEFAULT_LIBRARY
    try:
        if candidate.is_file() and os.access(candidate, os.R_OK):
            return candidate
    except OSError:
        return None
    return None


class ArtifactTrace:
    """One node execution's write trace inside its shared run directory."""

    def __init__(self, run_dir: Path, trace_path: Path, library: Path) -> None:
        self.run_dir = Path(os.path.realpath(run_dir))
        self.trace_path = trace_path
        self.library = library
        self._token = None

    @property
    def active(self) -> bool:
        return self._token is not None

    def __enter__(self) -> "ArtifactTrace":
        self._token = _ACTIVE.set(self)
        return self

    def __exit__(self, *_exc: object) -> None:
        if self._token is not None:
            _ACTIVE.reset(self._token)
            self._token = None

    def finish(self) -> list[str]:
        """Stop tracing, remove the trace file, and return written file paths."""
        try:
            raw = self.trace_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            raw = ""
        finally:
            try:
                self.trace_path.unlink(missing_ok=True)
            except OSError:
                pass
        found: set[str] = set()
        for line in raw.splitlines():
            normalized = self._normalize(line)
            if normalized is not None:
                found.add(normalized)
        return sorted(found)

    def _normalize(self, raw: str) -> str | None:
        if not raw:
            return None
        candidate = Path(raw)
        if not candidate.is_absolute():
            candidate = self.run_dir / candidate
        try:
            resolved = Path(os.path.realpath(candidate))
        except OSError:
            return None
        if not resolved.is_relative_to(self.run_dir) or resolved == self.run_dir:
            return None
        relative = resolved.relative_to(self.run_dir).as_posix()
        parts = relative.split("/")
        if any(
            not part
            or part.startswith(".")
            or part == "__pycache__"
            for part in parts
        ):
            return None
        if parts[-1].endswith(".partial"):
            return None
        try:
            resolve_run_file(self.run_dir, relative, must_exist=True)
        except (RunFileError, OSError):
            return None
        return relative


def begin(run_dir: Path) -> ArtifactTrace | None:
    """Start a trace for the current node, or return ``None`` if unavailable."""
    library = library_path()
    if library is None:
        return None
    root = Path(os.path.realpath(run_dir))
    if not root.is_dir():
        return None
    trace_path = root / f"{RESERVED_METADATA_PREFIX}artifact-trace-{uuid.uuid4().hex}.tmp"
    try:
        fd = os.open(
            trace_path,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o666,
        )
    except OSError:
        return None
    try:
        os.fchmod(fd, 0o666)
    except OSError:
        os.close(fd)
        try:
            trace_path.unlink(missing_ok=True)
        except OSError:
            pass
        return None
    os.close(fd)
    return ArtifactTrace(root, trace_path, library)


def inject_env(env: dict[str, str]) -> None:
    """Add trace settings for any operator subprocess launched right now."""
    trace = _ACTIVE.get()
    if trace is None:
        return
    existing = env.get("LD_PRELOAD", "").strip()
    library = str(trace.library)
    entries = existing.split()
    if library not in entries:
        env["LD_PRELOAD"] = f"{library} {existing}".strip()
    env[TRACE_ENV] = str(trace.trace_path)
