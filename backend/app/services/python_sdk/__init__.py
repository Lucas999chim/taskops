"""Private parent/child plumbing for the task-node Python SDK."""

from __future__ import annotations

import sys
from pathlib import Path

_SDK_ROOT = Path(__file__).resolve().parents[3] / "python_sdk"


def _task_skip_exception() -> type[Exception]:
    """Return the SDK's public ``TaskSkipException`` class.

    The child-facing ``taskops`` package lives outside ``backend/app`` so it
    can be mounted into an isolated interpreter without exposing backend code.
    Import it lazily here for parent-side callers and tests, adding that root
    only for the duration of the import when it is not already on ``sys.path``.
    """
    try:
        from taskops import TaskSkipException
    except ImportError:
        root = str(_SDK_ROOT)
        inserted = root not in sys.path
        if inserted:
            sys.path.insert(0, root)
        try:
            from taskops import TaskSkipException
        finally:
            if inserted:
                try:
                    sys.path.remove(root)
                except ValueError:
                    pass
    return TaskSkipException


def __getattr__(name: str) -> object:
    if name == "TaskSkipException":
        return _task_skip_exception()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = ["TaskSkipException"]
