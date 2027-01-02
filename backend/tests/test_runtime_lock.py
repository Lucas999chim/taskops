"""Verification tests for the pinned runtime dependency lockfile and Dockerfiles."""

from __future__ import annotations

import re
from pathlib import Path

from packaging.requirements import Requirement

REPO_ROOT = Path(__file__).resolve().parents[2]
BACKEND_DIR = REPO_ROOT / "backend"
RUNTIME_TXT = BACKEND_DIR / "requirements-runtime.txt"
RUNTIME_LOCK = BACKEND_DIR / "requirements-runtime.lock"
BACKEND_DOCKERFILE = BACKEND_DIR / "Dockerfile"
FRONTEND_DOCKERFILE = REPO_ROOT / "frontend" / "Dockerfile"
LOCK_LINE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*==[A-Za-z0-9][A-Za-z0-9._+!-]*$")
BUILD_TOOL_NAMES = {"pip", "setuptools", "wheel"}


def _normalize_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def _iter_requirement_lines(path: Path) -> list[str]:
    lines: list[str] = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        lines.append(stripped)
    return lines


def _parse_lockfile() -> dict[str, str]:
    locked: dict[str, str] = {}
    for line in _iter_requirement_lines(RUNTIME_LOCK):
        assert LOCK_LINE_RE.fullmatch(line), f"Invalid lock line: {line!r}"
        name, version = line.split("==", 1)
        norm = _normalize_name(name)
        assert norm not in BUILD_TOOL_NAMES, f"Build tool must not be locked: {line!r}"
        assert norm not in locked, f"Duplicate lock entry for {name!r}"
        locked[norm] = version
    assert locked, "requirements-runtime.lock must not be empty"
    return locked


def test_runtime_lock_uses_exact_pins_only() -> None:
    locked = _parse_lockfile()
    assert len(locked) >= len(_iter_requirement_lines(RUNTIME_TXT))


def test_runtime_lock_satisfies_requirements_runtime_txt() -> None:
    locked = _parse_lockfile()
    for line in _iter_requirement_lines(RUNTIME_TXT):
        req = Requirement(line)
        norm = _normalize_name(req.name)
        assert norm in locked, f"Missing locked package for {req.name!r} ({line})"
        version = locked[norm]
        assert req.specifier.contains(version, prereleases=True), (
            f"Locked {req.name}=={version} does not satisfy {line!r}"
        )


def test_dockerfiles_pin_base_images_and_stay_offline_safe() -> None:
    backend_df = BACKEND_DOCKERFILE.read_text(encoding="utf-8")
    frontend_df = FRONTEND_DOCKERFILE.read_text(encoding="utf-8")

    assert "# syntax=" not in backend_df.lower()
    assert "# syntax=" not in frontend_df.lower()

    assert re.search(r"^FROM python:3\.13\.\d+-slim-bookworm AS builder$", backend_df, re.MULTILINE)
    assert re.search(r"^FROM python:3\.13\.\d+-slim-bookworm AS runtime$", backend_df, re.MULTILINE)
    assert "COPY requirements-runtime.lock ." in backend_df
    assert "pip install --no-deps -r requirements-runtime.lock" in backend_df
    assert "--no-cache-dir" not in backend_df
    assert "--mount=type=cache,target=/root/.cache/pip" in backend_df

    assert re.search(r"^FROM node:22\.\d+\.\d+-alpine AS deps$", frontend_df, re.MULTILINE)
    assert re.search(r"^FROM node:22\.\d+\.\d+-alpine AS builder$", frontend_df, re.MULTILINE)
    assert re.search(r"^FROM node:22\.\d+\.\d+-alpine AS runner$", frontend_df, re.MULTILINE)
    assert "--mount=type=cache,target=/root/.npm" in frontend_df
    assert "HEALTHCHECK" in frontend_df
    assert "127.0.0.1:43123/login" in frontend_df
