"""Operator attempt logs follow docs/attempt-log-standard.md."""

from __future__ import annotations

import subprocess
from pathlib import Path

from app.services.logs import LOG_PREFIX, log_message
from app.services.operators.bash import run_bash
from app.services.operators.log_text import truncate_log_text
from app.services.operators.process_group import Budget, outcome_from_exit, wait_process_group
from app.services.operators.sql_execute import _log_result, run_sql_execute
from app.services.operators.ssh import run_ssh


class _Cancel:
    def __init__(self, cancelled: bool = False) -> None:
        self.cancelled = cancelled

    def bind_process_group(self, pid: int) -> None:
        return None

    def bind_sql(self, connection: object) -> None:
        return None


class _Launch:
    def __init__(self, *, extra_note: str | None = None) -> None:
        self.hostname = "db.example"
        self.port = 22
        self.username = "ops"
        self.extra_note = extra_note

    def start(
        self,
        command: str,
        stdout: object,
        budget: Budget,
        stderr: object | None = None,
    ) -> subprocess.Popen[bytes]:
        return subprocess.Popen(
            ["bash", "-lc", command],
            stdout=stdout,  # type: ignore[arg-type]
            stderr=subprocess.STDOUT if stderr is None else stderr,  # type: ignore[arg-type]
            start_new_session=True,
        )


def _rows(path: Path) -> list[tuple[str, str]]:
    rows: list[tuple[str, str]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        match = LOG_PREFIX.fullmatch(line)
        assert match is not None, line
        rows.append((match.group("level"), match.group("message")))
    return rows


def _messages(path: Path) -> list[str]:
    return [message for _level, message in _rows(path)]


def test_truncate_log_text_collapses_whitespace_and_caps_length():
    assert truncate_log_text("  echo \t hello\nworld  ") == "echo hello world"
    exact = "a" * 120
    assert truncate_log_text(exact) == exact
    longer = "b" * 121
    assert truncate_log_text(longer) == ("b" * 117) + "..."
    assert len(truncate_log_text(longer)) == 120


def test_sql_execute_select_and_dml_messages(tmp_path, pg_target):
    path = tmp_path / "sql.log"
    connection = pg_target.connect()
    statements = (
        "CREATE TABLE accounts(id integer, name text)",
        "INSERT INTO accounts(id, name) VALUES (1, 'ada')",
        "UPDATE accounts SET name = 'bea' WHERE id = 1",
        "SELECT id FROM accounts",
        "DELETE FROM accounts WHERE id = 1",
        "SELECT id FROM accounts",
    )
    for sql in statements:
        outcome = run_sql_execute(
            connection=connection,
            sql=sql,
            log_path=path,
            cancel=_Cancel(),  # type: ignore[arg-type]
            timeout_seconds=5,
        )
        assert outcome.status == "success", sql
    messages = _messages(path)
    assert messages[0] == "started sql_execute"
    assert "running sql_execute: CREATE TABLE accounts(id integer, name text)" in messages
    assert "CREATE completed" in messages
    assert "running sql_execute: INSERT INTO accounts(id, name) VALUES (1, 'ada')" in messages
    assert "INSERT affected 1 row" in messages
    assert "UPDATE affected 1 row" in messages
    assert "DELETE affected 1 row" in messages
    assert "SELECT returned 1 row" in messages
    assert "SELECT returned 0 rows" in messages
    results = [
        message
        for message in messages
        if message.endswith("row") or message.endswith("rows") or message.endswith("completed")
    ]
    assert "ada" not in " ".join(results)
    assert "bea" not in " ".join(results)
    assert "ok" not in messages
    assert "2 rows" not in messages
    assert all(level == "INFO" for level, _message in _rows(path))


def test_sql_execute_failure_is_one_error_sentence(tmp_path, pg_target):
    path = tmp_path / "sql-fail.log"
    connection = pg_target.connect()
    outcome = run_sql_execute(
        connection=connection,
        sql="SELECT * FROM missing_accounts",
        log_path=path,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=5,
    )
    assert outcome.status == "failed"
    rows = _rows(path)
    assert rows[0] == ("INFO", "started sql_execute")
    assert rows[1][0] == "INFO"
    assert rows[1][1].startswith("running sql_execute: SELECT * FROM missing_accounts")
    assert rows[2][0] == "ERROR"
    assert rows[2][1].startswith("sql_execute failed: ")
    assert "does not exist" in rows[2][1]
    assert all(log_message(line) != "ok" for line in path.read_text(encoding="utf-8").splitlines())


def test_sql_execute_missing_sql_never_invents_an_exit(tmp_path, pg_target):
    path = tmp_path / "sql-empty.log"
    connection = pg_target.connect()
    outcome = run_sql_execute(
        connection=connection,
        sql="   ",
        log_path=path,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=5,
    )
    assert outcome.status == "failed"
    assert _rows(path) == [
        ("INFO", "started sql_execute"),
        ("ERROR", "sql_execute failed: sql is required"),
    ]


def test_sql_result_uses_completed_when_the_driver_has_no_count(tmp_path):
    path = tmp_path / "no-count.log"

    class _Cursor:
        description = None
        rowcount = -1

    _log_result(path, _Cursor(), "UPDATE accounts SET active = 0")
    assert _messages(path) == ["UPDATE completed"]


def test_sql_result_singular_select(tmp_path):
    path = tmp_path / "one.log"

    class _Cursor:
        description = [("id",)]
        rowcount = -1

        def fetchmany(self, count: int) -> list[tuple[int]]:
            if getattr(self, "_done", False):
                return []
            self._done = True
            return [(1,)]

    _log_result(path, _Cursor(), "select id from accounts")
    assert _messages(path) == ["SELECT returned 1 row"]


def test_bash_success_and_nonzero_use_the_skeleton(tmp_path):
    success = tmp_path / "bash-ok.log"
    outcome = run_bash(
        cwd=str(tmp_path),
        command="echo hello",
        log_path=success,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=5,
    )
    assert outcome.status == "success"
    success_rows = _rows(success)
    assert success_rows[0] == ("INFO", "started bash")
    assert success_rows[1] == ("INFO", "running bash: echo hello")
    assert ("INFO", "hello") in success_rows
    assert success_rows[-1] == ("INFO", "bash exited with code 0: echo hello")

    failed = tmp_path / "bash-fail.log"
    outcome = run_bash(
        cwd=str(tmp_path),
        command="echo nope >&2; exit 3",
        log_path=failed,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=5,
    )
    assert outcome.status == "failed"
    failed_rows = _rows(failed)
    assert failed_rows[0] == ("INFO", "started bash")
    assert failed_rows[1] == ("INFO", "running bash: echo nope >&2; exit 3")
    assert ("INFO", "nope") in failed_rows
    assert failed_rows[-1] == ("ERROR", "bash exited with code 3: echo nope >&2; exit 3")


def test_bash_truncates_the_command_and_rejects_a_missing_command(tmp_path):
    long_command = "echo hi # " + ("z" * 200)
    shown = truncate_log_text(long_command)
    path = tmp_path / "bash-long.log"
    outcome = run_bash(
        cwd=str(tmp_path),
        command=long_command,
        log_path=path,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=5,
    )
    assert outcome.status == "success"
    messages = _messages(path)
    assert f"running bash: {shown}" in messages
    assert f"bash exited with code 0: {shown}" in messages
    assert "z" * 200 not in path.read_text(encoding="utf-8")

    spaced = tmp_path / "bash-space.log"
    outcome = run_bash(
        cwd=str(tmp_path),
        command="echo\thello\ntrue",
        log_path=spaced,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=5,
    )
    assert outcome.status == "success"
    assert "running bash: echo hello true" in _messages(spaced)
    assert "bash exited with code 0: echo hello true" in _messages(spaced)

    missing = tmp_path / "bash-missing.log"
    outcome = run_bash(
        cwd=str(tmp_path),
        command="   ",
        log_path=missing,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=5,
    )
    assert outcome.status == "failed"
    assert _rows(missing) == [
        ("INFO", "started bash"),
        ("ERROR", "bash failed: command is required"),
    ]


def test_ssh_success_and_nonzero_use_the_skeleton(tmp_path):
    success = tmp_path / "ssh-ok.log"
    outcome = run_ssh(
        launch=_Launch(extra_note="ssh extra: connect_timeout=9"),  # type: ignore[arg-type]
        command="echo ssh-ok",
        log_path=success,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=5,
    )
    assert outcome.status == "success"
    messages = _messages(success)
    assert messages[0] == "started ssh"
    assert "connecting ssh: ops@db.example:22" in messages
    assert "ssh extra: connect_timeout=9" in messages
    assert "running ssh: echo ssh-ok" in messages
    assert "ssh-ok" in messages
    assert messages[-1] == "ssh exited with code 0: echo ssh-ok"
    assert _rows(success)[-1][0] == "INFO"

    failed = tmp_path / "ssh-fail.log"
    outcome = run_ssh(
        launch=_Launch(),  # type: ignore[arg-type]
        command="exit 5",
        log_path=failed,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=5,
    )
    assert outcome.status == "failed"
    failed_rows = _rows(failed)
    assert failed_rows[0] == ("INFO", "started ssh")
    assert ("INFO", "running ssh: exit 5") in failed_rows
    assert failed_rows[-1] == ("ERROR", "ssh exited with code 5: exit 5")


def test_ssh_missing_command_names_the_reason(tmp_path):
    path = tmp_path / "ssh-missing.log"
    outcome = run_ssh(
        launch=_Launch(),  # type: ignore[arg-type]
        command="",
        log_path=path,
        cancel=_Cancel(),  # type: ignore[arg-type]
        timeout_seconds=5,
    )
    assert outcome.status == "failed"
    assert _rows(path) == [
        ("INFO", "started ssh"),
        ("ERROR", "ssh failed: command is required"),
    ]


def test_cancel_does_not_replace_a_success_exit(tmp_path):
    path = tmp_path / "cancel-zero.log"
    process = subprocess.Popen(["true"], start_new_session=True)
    process.wait()
    end = wait_process_group(
        process,
        _Cancel(cancelled=True),  # type: ignore[arg-type]
        Budget.start(5),
    )
    outcome = outcome_from_exit(path, end, operator="bash", detail="echo hello")
    assert outcome.status == "success"
    assert _rows(path) == [("INFO", "bash exited with code 0: echo hello")]


def test_cancel_warns_without_an_exit_result(tmp_path):
    path = tmp_path / "cancel-killed.log"
    process = subprocess.Popen(["sleep", "30"], start_new_session=True)
    end = wait_process_group(
        process,
        _Cancel(cancelled=True),  # type: ignore[arg-type]
        Budget.start(5),
    )
    outcome = outcome_from_exit(path, end, operator="bash", detail="sleep 30")
    assert outcome.status == "cancelled"
    assert _rows(path) == [("WARN", "cancelled bash")]
