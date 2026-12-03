"""SQL statement scanning and the single-statement rule for sql_execute."""

from __future__ import annotations

import os
import sqlite3

import psycopg
import pytest
from sqlalchemy.engine import make_url

from app.services.operators.sql_execute import run_sql_execute
from app.services.sql_statement import SqlStatementError, split_statements


class _NoCancel:
    cancelled = False

    def bind_sql(self, _connection: object) -> None:
        return None


def _run(connection, sql: str, log_path):
    return run_sql_execute(
        connection=connection,
        sql=sql,
        log_path=log_path,
        cancel=_NoCancel(),
        timeout_seconds=5,
    )


@pytest.mark.parametrize(
    ("sql", "expected"),
    [
        ("SELECT 'a;b'", ["SELECT 'a;b'"]),
        ("SELECT 'it''s; fine'", ["SELECT 'it''s; fine'"]),
        ('SELECT "a;b" FROM t', ['SELECT "a;b" FROM t']),
        ("SELECT 1 -- a;b\n", ["SELECT 1 -- a;b"]),
        ("SELECT 1 -- a;b\n; SELECT 2", ["SELECT 1 -- a;b", "SELECT 2"]),
        ("SELECT /* a;b */ 1", ["SELECT /* a;b */ 1"]),
        ("SELECT /* a /* nested; */ b */ 1", ["SELECT /* a /* nested; */ b */ 1"]),
        ("SELECT $$a;b$$", ["SELECT $$a;b$$"]),
        ("SELECT $tag$a;b$tag$", ["SELECT $tag$a;b$tag$"]),
        ("DO $body$ BEGIN PERFORM 1; END $body$", ["DO $body$ BEGIN PERFORM 1; END $body$"]),
        ("SELECT $$a;b$$; SELECT 2", ["SELECT $$a;b$$", "SELECT 2"]),
        ("SELECT 1 AS a$b$c", ["SELECT 1 AS a$b$c"]),
        ("SELECT 1 AS foo$$bar", ["SELECT 1 AS foo$$bar"]),
        ("SELECT E'it\\'s; fine'", ["SELECT E'it\\'s; fine'"]),
        ("SELECT e'a\\'b;c'", ["SELECT e'a\\'b;c'"]),
        ("SELECT 1; SELECT 2", ["SELECT 1", "SELECT 2"]),
        ("SELECT 1;", ["SELECT 1"]),
        ("  SELECT 1 ;  ", ["SELECT 1"]),
        ("", []),
        ("   ", []),
        ("-- only a comment;\n", []),
        ("/* only; a comment */", []),
    ],
)
def test_split_statements(sql, expected):
    assert split_statements(sql) == expected


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT 'unterminated",
        'SELECT "unterminated',
        "SELECT $$unterminated",
        "SELECT $tag$unterminated",
        "SELECT /* unterminated",
    ],
)
def test_unterminated_text_is_rejected(sql):
    with pytest.raises(SqlStatementError):
        split_statements(sql)


def test_sqlite_accepts_one_statement_and_rejects_two(tmp_path):
    connection = sqlite3.connect(":memory:")
    try:
        assert _run(connection, "CREATE TABLE t(n integer)", tmp_path / "ok.log").status == "success"
        for sql in (
            "INSERT INTO t(n) VALUES (1)",
            "INSERT INTO t(n) VALUES (2);",
            "INSERT INTO t(n) VALUES (3) -- trailing; comment",
            "INSERT INTO t(n) VALUES (4) /* block; comment */",
            "INSERT INTO t(n) VALUES (5) ",
        ):
            assert _run(connection, sql, tmp_path / "ok.log").status == "success", sql
        assert connection.execute("SELECT count(*) FROM t").fetchone() == (5,)

        rejected = _run(
            connection,
            "INSERT INTO t(n) VALUES (9); INSERT INTO t(n) VALUES (10)",
            tmp_path / "rejected.log",
        )
        assert rejected.status == "failed"
        assert "single statement" in (tmp_path / "rejected.log").read_text()
        assert connection.execute("SELECT count(*) FROM t").fetchone() == (5,)

        quoted = _run(
            connection,
            "INSERT INTO t(n) VALUES (11); -- not a second statement",
            tmp_path / "quoted.log",
        )
        assert quoted.status == "success"
        assert connection.execute("SELECT count(*) FROM t").fetchone() == (6,)
    finally:
        connection.close()


def _postgres_connection():
    base = os.environ.get("TEST_POSTGRES_URL", "").strip()
    if not base:
        pytest.skip("TEST_POSTGRES_URL is not set")
    url = make_url(base)
    return psycopg.connect(
        host=url.host,
        port=url.port or 5432,
        dbname=url.database,
        user=url.username,
        password=url.password,
    )


def test_postgres_accepts_one_statement_and_rejects_two(tmp_path):
    connection = _postgres_connection()
    try:
        for sql in (
            "SELECT 'a;b' AS v",
            "SELECT 1 -- trailing; comment",
            "SELECT /* block; comment */ 2 AS v",
            "SELECT $$a;b$$ AS v",
            "SELECT $tag$a;b$tag$ AS v",
            "SELECT 1 AS a$b$c",
            "SELECT 1 AS foo$$bar",
            "SELECT E'it\\'s' AS v",
            "SELECT 1;",
        ):
            outcome = _run(connection, sql, tmp_path / "pg.log")
            assert outcome.status == "success", sql

        rejected = _run(connection, "SELECT 1; SELECT 2", tmp_path / "pg-rejected.log")
        assert rejected.status == "failed"
        assert "single statement" in (tmp_path / "pg-rejected.log").read_text()

        empty = _run(connection, "-- only a comment;", tmp_path / "pg-empty.log")
        assert empty.status == "failed"
        assert "sql is required" in (tmp_path / "pg-empty.log").read_text()

        unterminated = _run(connection, "SELECT 'unterminated", tmp_path / "pg-quote.log")
        assert unterminated.status == "failed"
        assert "unterminated single-quoted string" in (tmp_path / "pg-quote.log").read_text()
    finally:
        connection.close()
