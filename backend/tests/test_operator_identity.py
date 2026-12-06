"""Isolation of operator children from worker secrets.

The drop itself only runs as root, so those assertions skip on an ordinary
developer checkout. The Docker probe in the pull request runs the same commands
inside the real worker container.
"""

from __future__ import annotations

import os
import pwd
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

from app.config import Settings, get_settings
from app.services.operators.identity import (
    OperatorIdentityError,
    hand_to_operator,
    operator_env_overrides,
    operator_identity,
    operator_popen_kwargs,
)
from app.services.operators.process_group import kept_env
from app.services.operators.python_script import _operator_script
from app.services.secrets import load_or_create_credential_key
from app.services.workdirs import attempt_dir

DOCKER_RUNNER = "taskrunner"


def _set_runner(monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    monkeypatch.setenv("OPERATOR_RUN_AS_USER", name)
    get_settings.cache_clear()


def _unprivileged_account() -> pwd.struct_passwd | None:
    for name in (DOCKER_RUNNER, "nobody"):
        try:
            account = pwd.getpwnam(name)
        except KeyError:
            continue
        if account.pw_uid != 0:
            return account
    return None


def test_identity_is_absent_when_the_variable_is_unset(monkeypatch):
    monkeypatch.delenv("OPERATOR_RUN_AS_USER", raising=False)
    get_settings.cache_clear()
    assert operator_identity() is None
    assert operator_popen_kwargs() == {}
    assert operator_env_overrides() == {}


def test_unknown_account_is_refused(monkeypatch):
    _set_runner(monkeypatch, "definitely-not-a-local-account")
    with pytest.raises(OperatorIdentityError):
        operator_identity()


def test_root_account_is_refused(monkeypatch):
    _set_runner(monkeypatch, "0")
    with pytest.raises(OperatorIdentityError):
        operator_identity()


def test_identity_resolves_and_rewrites_the_child_home(monkeypatch):
    account = _unprivileged_account()
    if account is None:
        pytest.skip("no unprivileged local account")
    _set_runner(monkeypatch, account.pw_name)
    identity = operator_identity()
    assert identity is not None
    assert identity.uid == account.pw_uid
    env = kept_env()
    assert env["HOME"] == account.pw_dir
    assert env["USER"] == account.pw_name


def test_credential_key_is_created_atomically_with_mode_0600(tmp_path):
    path = tmp_path / "data" / "credential.key"
    first = load_or_create_credential_key(path)
    assert first
    assert path.stat().st_mode & 0o777 == 0o600

    # A second process sees the same key instead of generating another one.
    assert load_or_create_credential_key(path) == first

    # An older install may have written the key with a wider mode.
    path.chmod(0o644)
    assert load_or_create_credential_key(path) == first
    assert path.stat().st_mode & 0o777 == 0o600
    leftovers = [item.name for item in path.parent.iterdir() if item.name != "credential.key"]
    assert leftovers == []

    # A crashed first boot can leave an empty placeholder; it is replaced.
    path.write_text("", encoding="ascii")
    second = load_or_create_credential_key(path)
    assert second
    assert path.stat().st_size > 0
    assert path.stat().st_mode & 0o777 == 0o600


def test_missing_admin_warning_explains_the_two_supported_fixes():
    from app.services.auth import missing_admin_warning

    settings = Settings(local_admin_password="", ldap_url="")
    message = missing_admin_warning(settings, 0)
    assert message is not None
    assert "LOCAL_ADMIN_PASSWORD" in message
    assert "LDAP_URL" in message
    assert "change-me" not in message

    assert missing_admin_warning(Settings(local_admin_password="secret"), 0) is None
    assert (
        missing_admin_warning(
            Settings(local_admin_password="", ldap_url="ldaps://directory"), 0
        )
        is None
    )
    assert (
        missing_admin_warning(Settings(local_admin_password="", ldap_url=""), 1) is None
    )


@pytest.mark.skipif(os.geteuid() != 0, reason="dropping privileges needs a root test process")
def test_operator_child_runs_as_the_configured_account(tmp_path, monkeypatch):
    account = _unprivileged_account()
    if account is None:
        pytest.skip("no unprivileged local account")
    _set_runner(monkeypatch, account.pw_name)
    kwargs = operator_popen_kwargs()
    assert kwargs == {
        "user": account.pw_uid,
        "group": account.pw_gid,
        "extra_groups": [],
    }

    secrets_env = {"DATABASE_URL": "postgresql://root-only", "CREDENTIAL_KEY": "root-only"}
    result = subprocess.run(
        [
            "bash",
            "-c",
            "id -u; id -G; cat /proc/$PPID/environ >/dev/null 2>&1 && echo leaked || echo denied",
        ],
        env={**kept_env(), **secrets_env},
        capture_output=True,
        text=True,
        check=False,
        **kwargs,
    )
    lines = result.stdout.split()
    assert lines[0] == str(account.pw_uid)
    assert lines[1] == str(account.pw_gid)
    assert lines[-1] == "denied"


@pytest.mark.skipif(os.geteuid() != 0, reason="chown needs a root test process")
def test_attempt_workdir_is_handed_to_the_operator_account(tmp_path, monkeypatch):
    account = _unprivileged_account()
    if account is None:
        pytest.skip("no unprivileged local account")
    _set_runner(monkeypatch, account.pw_name)
    with attempt_dir(1, 2, "node-a", keep=False) as directory:
        info = os.stat(directory)
        assert info.st_uid == account.pw_uid
        assert info.st_gid == account.pw_gid
        written = subprocess.run(
            ["bash", "-lc", "pwd; echo taskrunner-write > probe.txt; cat probe.txt"],
            cwd=directory,
            env=kept_env(),
            capture_output=True,
            text=True,
            check=False,
            **operator_popen_kwargs(),
        )
        assert written.returncode == 0, written.stdout + written.stderr
        assert "taskrunner-write" in written.stdout
        assert (Path(directory) / "probe.txt").read_text().strip() == "taskrunner-write"


@pytest.mark.skipif(os.geteuid() != 0, reason="chown needs a root test process")
def test_hand_to_operator_chowns_an_ssh_scratch_directory(tmp_path, monkeypatch):
    account = _unprivileged_account()
    if account is None:
        pytest.skip("no unprivileged local account")
    _set_runner(monkeypatch, account.pw_name)
    directory = tmp_path / "scratch"
    directory.mkdir(mode=0o700)
    hand_to_operator(directory)
    assert directory.stat().st_uid == account.pw_uid


@pytest.mark.skipif(os.geteuid() != 0, reason="root overwrite regression needs a root process")
def test_private_script_copy_ignores_a_planted_symlink(tmp_path, monkeypatch):
    account = _unprivileged_account()
    if account is None:
        pytest.skip("no unprivileged local account")
    _set_runner(monkeypatch, account.pw_name)

    source = tmp_path / "file_mode.py"
    source.write_text("print('safe-run')\n", encoding="utf-8")
    source.chmod(0o600)
    canary = tmp_path / "credential-canary"
    canary.write_text("ROOT-CANARY\n", encoding="utf-8")
    canary.chmod(0o600)
    before = canary.stat()

    # pytest's tmp_path tree is 0700 for root. Give the operator account a
    # traversable work root, as /app/data/work is in the container.
    work_root = Path(tempfile.mkdtemp(prefix="op-identity-"))
    work_root.chmod(0o755)
    monkeypatch.setenv("OPERATOR_WORKDIR_ROOT", str(work_root))
    get_settings.cache_clear()
    try:
        with attempt_dir(7, 7, "kept-node", keep=True) as cwd:
            # An earlier attempt owned by the operator plants the attack.
            planted = Path(cwd) / "taskops-file_mode.py"
            planted.symlink_to(canary)

            # hand_to_operator must not follow it either.
            with pytest.raises(OperatorIdentityError):
                hand_to_operator(planted)

            # The second attempt must use a fresh random name, not the symlink.
            staged = _operator_script(source, cwd)
            assert staged != planted
            assert not staged.is_symlink()
            assert planted.is_symlink()

            after = canary.stat()
            assert (after.st_uid, after.st_gid) == (before.st_uid, before.st_gid) == (0, 0)
            assert stat.S_IMODE(after.st_mode) == 0o600
            assert canary.read_text(encoding="utf-8") == "ROOT-CANARY\n"

            staged_info = staged.stat()
            assert staged_info.st_uid == account.pw_uid
            assert staged_info.st_gid == account.pw_gid
            assert stat.S_IMODE(staged_info.st_mode) == 0o640

            ran = subprocess.run(
                [sys.executable, str(staged)],
                cwd=cwd,
                env=kept_env(),
                capture_output=True,
                text=True,
                check=False,
                **operator_popen_kwargs(),
            )
            assert ran.returncode == 0, ran.stdout + ran.stderr
            assert "safe-run" in ran.stdout
    finally:
        shutil.rmtree(work_root, ignore_errors=True)
