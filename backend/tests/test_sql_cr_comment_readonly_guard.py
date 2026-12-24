"""Adversarial coverage for CR-terminated ``--`` line comments.

PostgreSQL ends a ``--`` comment at either ``\\r`` or ``\\n``. The read-only
SQL guard must treat a bare carriage return as a line break, otherwise a call
after ``-- comment\\r`` can hide a sequence mutator, a ``SELECT INTO``, or a
write inside an ``EXPLAIN`` / ``WITH`` wrapper.
"""

from __future__ import annotations

import pytest

from app.services.operators.short_circuit import parse_sql
from app.services.operators.sql_branch import parse_branch
from app.services.operators.sql_check import parse_check
from app.services.operators.sql_export import (
    ExportRejected,
    parse_export,
    single_result_statement,
)
from app.services.operators.sql_readonly import ReadonlySqlRejected
from app.services.operators.sql_sensor import parse_spec
from app.services.sql_statement import (
    sequence_mutation_function,
    split_statements,
    statement_selects_into,
)

CR = "\r"

CR_ADVERSARIAL_SQL = (
    # Plain calls whose opening parenthesis follows the CR comment.
    f"SELECT nextval -- note{CR}('seq')",
    f"SELECT setval -- note{CR}('seq', 77)",
    f"SELECT pg_catalog.nextval -- note{CR}('seq')",
    f'SELECT "nextval" -- note{CR}(\'seq\')',
    f"SELECT nextval /* gap */ -- note{CR}('seq')",
    # CRLF closes the comment too; the LF is ordinary whitespace.
    f"SELECT nextval -- note{CR}\r\n('seq')",
    # Several CR-terminated comment lines before the call.
    f"SELECT nextval -- one{CR}-- two{CR}('seq')",
    # Unicode-escaped identifiers (4-digit, 6-digit, plain and UESCAPE).
    rf'''SELECT U&"\006e\0065\0078\0074\0076\0061\006c" -- note{CR}('seq')''',
    rf'''SELECT U&"\+00006e\+000065\+000078\+000074\+000076\+000061\+00006c" -- note{CR}('seq')''',
    rf'''SELECT U&"nextval" -- note{CR}('seq')''',
    rf'''SELECT U&"\0073\0065\0074\0076\0061\006c" -- note{CR}('seq', 77)''',
    rf'''SELECT U&"s!0065tval" UESCAPE '!' -- note{CR}('seq', 77)''',
    rf'''SELECT U&"nex!0074val" UESCAPE -- note{CR} '!'('seq')''',
    rf'''SELECT U&"nex!0074val" UESCAPE '!' /* gap */ -- note{CR}('seq')''',
    rf'''SELECT U&"nex!0074val" UESCAPE E'!' -- note{CR}('seq')''',
    # Schema-qualified and wrapped forms.
    rf'''SELECT pg_catalog.U&"\006e\0065\0078\0074\0076\0061\006c" -- note{CR}('seq')''',
    rf'''WITH x AS (SELECT 1) SELECT U&"\006e\0065\0078\0074\0076\0061\006c" -- note{CR}('seq')''',
    rf'''EXPLAIN (ANALYZE) (SELECT U&"\0073\0065\0074\0076\0061\006c" -- note{CR}('seq', 77))''',
)


@pytest.mark.parametrize("sql", CR_ADVERSARIAL_SQL)
def test_cr_line_comment_sequence_mutators_are_rejected_everywhere(sql):
    assert sequence_mutation_function(sql) in {"nextval", "setval"}

    with pytest.raises(ExportRejected) as export_exc:
        single_result_statement(sql)
    assert "not allowed" in export_exc.value.reason

    with pytest.raises(ExportRejected):
        parse_export({"data_source": "1", "format": "csv", "sql": sql})
    with pytest.raises(ReadonlySqlRejected):
        parse_check({"data_source": "1", "sql": sql})
    with pytest.raises(ReadonlySqlRejected):
        parse_branch({"data_source": "1", "sql": sql})
    with pytest.raises(ReadonlySqlRejected):
        parse_spec({"data_source": "1", "sql": sql})
    with pytest.raises(ReadonlySqlRejected):
        parse_sql({"data_source": "1", "sql": sql})


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT nextval -- note\r FROM t",
        "SELECT nextval -- note\r, 1",
        "SELECT 1 -- note\r",
        "SELECT 'nextval(' -- note\r",
        "SELECT 1 -- nextval(\r AS v",
        "SELECT 1 -- INTO t\r AS v",
        "SELECT 1 /* nextval( */ -- note\r AS v",
    ],
)
def test_cr_line_comments_without_mutation_stay_readable(sql):
    assert sequence_mutation_function(sql) is None
    assert single_result_statement(sql) == sql.strip()


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT 1 -- note\rINTO cr_into FROM (SELECT 1) s",
        "SELECT 1 -- note\r INTO cr_into FROM (SELECT 1) s",
    ],
)
def test_cr_line_comment_cannot_hide_select_into(sql):
    assert statement_selects_into(sql) is True
    with pytest.raises(ExportRejected, match="SELECT INTO"):
        single_result_statement(sql)
    with pytest.raises(ReadonlySqlRejected):
        parse_check({"data_source": "1", "sql": sql})
    with pytest.raises(ReadonlySqlRejected):
        parse_branch({"data_source": "1", "sql": sql})
    with pytest.raises(ReadonlySqlRejected):
        parse_spec({"data_source": "1", "sql": sql})
    with pytest.raises(ReadonlySqlRejected):
        parse_sql({"data_source": "1", "sql": sql})


@pytest.mark.parametrize(
    "sql",
    [
        "EXPLAIN (ANALYZE -- note\r) (WITH x AS (DELETE FROM items RETURNING *) SELECT 1)",
        "EXPLAIN (ANALYZE -- note\r) (WITH x AS (UPDATE items SET x = 1 RETURNING *) SELECT 1)",
        "WITH x AS (SELECT 1 -- note\r) INSERT INTO items VALUES (1)",
    ],
)
def test_cr_line_comment_inside_parentheses_does_not_hide_writes(sql):
    with pytest.raises(ExportRejected, match="is not a result set"):
        single_result_statement(sql)


@pytest.mark.parametrize(
    "sql",
    [
        "WITH x AS (SELECT 1 -- note\r) SELECT 1",
        "EXPLAIN (ANALYZE -- note\r) (SELECT 1)",
    ],
)
def test_cr_line_comment_inside_parentheses_keeps_readable_queries(sql):
    assert single_result_statement(sql) == sql
    assert statement_selects_into(sql) is False


def test_escaped_uescape_hex_literal_is_decoded_and_rejected_as_write():
    sql = r'''SELECT U&"nex!0074val" UESCAPE E'\x21'('seq')'''
    assert sequence_mutation_function(sql) == "nextval"
    with pytest.raises(ExportRejected, match="not allowed"):
        single_result_statement(sql)


@pytest.mark.parametrize(
    ("sql", "expected"),
    [
        ("-- only a comment;\r", []),
        ("SELECT 1 -- a;b\r; SELECT 2", ["SELECT 1 -- a;b", "SELECT 2"]),
        ("SELECT 1; -- c\rSELECT 2", ["SELECT 1", "-- c\rSELECT 2"]),
        ("SELECT 1 -- c\rSELECT 2", ["SELECT 1 -- c\rSELECT 2"]),
        ("SELECT 1 -- c\r\n; SELECT 2", ["SELECT 1 -- c", "SELECT 2"]),
    ],
)
def test_split_statements_treats_cr_as_line_break(sql, expected):
    assert split_statements(sql) == expected
