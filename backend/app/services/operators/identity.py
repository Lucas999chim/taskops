"""Resolve the unprivileged account that runs task-node subprocesses.

A Docker deployment sets ``OPERATOR_RUN_AS_USER=taskrunner`` for the api and
worker containers. Operators then start with that uid, that account's primary
gid, and an empty supplementary group list, so a task node cannot read the
worker's ``/proc/<pid>/environ`` or the root-owned ``credential.key``.

Local development and pytest leave the variable unset: every helper below is a
no-op then, and operators keep the historical behaviour.
"""

from __future__ import annotations

import os
import pwd
from dataclasses import dataclass
from pathlib import Path

from app.config import get_settings


class OperatorIdentityError(Exception):
    """The configured operator account cannot be used. The message is safe."""


@dataclass(frozen=True)
class OperatorIdentity:
    uid: int
    gid: int
    name: str
    home: str


def operator_identity() -> OperatorIdentity | None:
    """Return the configured operator account, or ``None`` when unset.

    The account may be named (``taskrunner``) or given as a numeric uid. A
    missing account, or root itself, is a configuration error rather than a
    silent fallback to running as root.
    """
    raw = get_settings().operator_run_as_user.strip()
    if not raw:
        return None
    try:
        entry = pwd.getpwuid(int(raw)) if raw.isdigit() else pwd.getpwnam(raw)
    except (KeyError, ValueError):
        raise OperatorIdentityError(
            f"OPERATOR_RUN_AS_USER={raw!r} is not a local account"
        ) from None
    if entry.pw_uid == 0:
        raise OperatorIdentityError("OPERATOR_RUN_AS_USER must not resolve to root")
    return OperatorIdentity(
        uid=entry.pw_uid,
        gid=entry.pw_gid,
        name=entry.pw_name,
        home=entry.pw_dir,
    )


def operator_popen_kwargs() -> dict[str, object]:
    """Popen arguments that drop an operator child to the configured account.

    Empty when no account is configured. When the process is already
    unprivileged, switching to that same account is unnecessary and would make
    ``setgroups`` fail, so only the root worker actually passes the arguments
    to ``subprocess.Popen``.
    """
    identity = operator_identity()
    if identity is None:
        return {}
    if os.geteuid() != 0:
        if identity.uid == os.geteuid():
            return {}
        raise OperatorIdentityError(
            f"cannot run operators as {identity.name}: the worker is not root"
        )
    return {"user": identity.uid, "group": identity.gid, "extra_groups": []}


def operator_env_overrides() -> dict[str, str]:
    """Environment values a dropped child needs instead of root's home."""
    identity = operator_identity()
    if identity is None:
        return {}
    return {
        "HOME": identity.home,
        "USER": identity.name,
        "LOGNAME": identity.name,
    }


def hand_to_operator(path: Path) -> None:
    """Give a runtime directory or file to the operator account.

    Attempt work directories and SSH scratch files are created by the root
    worker, so they are chowned before the dropped child starts. The change is
    made on an ``O_NOFOLLOW`` file descriptor: a symlink planted in the path is
    refused and its target is never followed or chowned.
    """
    identity = operator_identity()
    if identity is None or os.geteuid() != 0:
        return
    try:
        fd = os.open(
            path,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK,
        )
    except OSError as exc:
        raise OperatorIdentityError(
            f"cannot hand {path.name} to {identity.name}: {exc.strerror}"
        ) from None
    try:
        os.fchown(fd, identity.uid, identity.gid)
    except OSError as exc:
        raise OperatorIdentityError(
            f"cannot hand {path.name} to {identity.name}: {exc.strerror}"
        ) from None
    finally:
        os.close(fd)
