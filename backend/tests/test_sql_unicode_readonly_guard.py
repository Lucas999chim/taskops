"""Adversarial coverage for PostgreSQL ``U&"..."`` identifier escapes.

The read-only SQL guard must decode Unicode-escaped identifiers (including
``UESCAPE`` clauses) before deciding whether a statement calls a sequence
mutator such as ``nextval`` or ``setval``.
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
from app.services.sql_statement import SqlStatementError, sequence_mutation_function

# Every payload is a real PostgreSQL call that reaches nextval/setval.
ADVERSARIAL_SQL = (
    # 4-digit \xxxx escapes, lower/upper/mixed hex and keyword case.
    r'''SELECT U&"\006e\0065\0078\0074\0076\0061\006c"('seq')''',
    r'''SELECT U&"\006E\0065\0078\0074\0076\0061\006C"('seq')''',
    r'''SELECT u&"\006e\0065\0078\0074\0076\0061\006c"('seq')''',
    r'''SELECT U&"\0073\0065\0074\0076\0061\006c"('seq', 77)''',
    # 6-digit \+xxxxxx escapes, all-plus and mixed with 4-digit escapes.
    r'''SELECT U&"\+00006e\+000065\+000078\+000074\+000076\+000061\+00006c"('seq')''',
    r'''SELECT U&"\+00006E\0065\+000078\0074\0076\0061\006c"('seq')''',
    r'''SELECT U&"\+000073\+000065\+000074\+000076\+000061\+00006c"('seq', 77)''',
    # Plain U& identifier without escapes.
    r'''SELECT U&"nextval"('seq')''',
    r'''SELECT U&"setval"('seq', 77)''',
    # UESCAPE '!' variants, with and without whitespace/comments.
    r'''SELECT U&"nex!0074val" UESCAPE '!'('seq')''',
    r'''SELECT U&"nex~0074val" UESCAPE '~'('seq')''',
    r'''SELECT U&"nex!0074val" UESCAPE '!' ('seq')''',
    r'''SELECT U&"nex!0074val" uescape '!'('seq')''',
    r'''SELECT U&"s!0065tval" UESCAPE '!'('seq', 77)''',
    r'''SELECT U&"s!0065tval" UESCAPE '!' /* gap */ ('seq', 77)''',
    r'''SELECT U&"!+00006e!0065!0078!0074!0076!0061!006c" UESCAPE '!'('seq')''',
    r'''SELECT U&"nex!0074val" UESCAPE E'!'('seq')''',
    # C-style escaped UESCAPE literals (\xHH, \uHHHH, \UHHHHHHHH, octal, \\, \').
    r'''SELECT U&"nex!0074val" UESCAPE E'\x21'('seq')''',
    r'''SELECT U&"nex!0074val" UESCAPE E'\x21' ('seq')''',
    r'''SELECT U&"nex!0074val" uescape e'\x21'('seq')''',
    r'''SELECT U&"s!0065tval" UESCAPE E'\x21'('seq', 77)''',
    r'''SELECT U&"nex!0074val" UESCAPE E'\u0021'('seq')''',
    r'''SELECT U&"nex!0074val" UESCAPE E'\U00000021'('seq')''',
    r'''SELECT U&"nex!0074val" UESCAPE E'\041'('seq')''',
    r'''SELECT U&"\006e\0065\0078\0074\0076\0061\006c" UESCAPE E'\\'('seq')''',
    # Schema-qualified, CTE, and EXPLAIN wrappers.
    r'''SELECT pg_catalog.U&"\006e\0065\0078\0074\0076\0061\006c"('seq')''',
    r'''SELECT U&"pg_catalog".U&"\006e\0065\0078\0074\0076\0061\006c"('seq')''',
    r'''WITH x AS (SELECT U&"\006e\0065\0078\0074\0076\0061\006c"('seq')) SELECT * FROM x''',
    r'''EXPLAIN (ANALYZE) (SELECT U&"\0073\0065\0074\0076\0061\006c"('seq', 77))''',
)

READABLE_SQL = (
    r'''SELECT U&"myval"(1)''',
    r'''SELECT U&"\006e\0065\0078\0074\0076\0061"('seq')''',
    r'''SELECT U&"nextval" FROM t''',
    r'''SELECT U&"nextval" IS NULL''',
    r'''SELECT 1 AS U&"\006e\0065\0078\0074\0076\0061\006c"''',
    r"""SELECT 1 AS U&"nex!0074val" UESCAPE E'\x21'""",
    r"""SELECT 1 AS U&"nex!0074val" UESCAPE E'\u0021'""",
    r"""SELECT 1 AS U&"nex!0074val" UESCAPE E'\U00000021'""",
    r"""SELECT 1 AS U&"nex!0074val" UESCAPE E'\041'""",
    r"""SELECT 1 AS U&"nex\0065val" UESCAPE E'\\'""",
    r"""SELECT 1 AS U&"nex~0065val" UESCAPE '~'""",
    r'''SELECT U&"next\\val"(1)''',
    r'''SELECT U&"next!!val" UESCAPE '!'(1)''',
    r'''SELECT U&"nextval""" FROM t''',
    "SELECT 'U&\"\\006e\\0065\\0078\\0074\\0076\\0061\\006c\"(''seq'')'",
    "SELECT U&'nextval'",
    r'''SELECT $$U&"\006e\0065\0078\0074\0076\0061\006c"('seq')$$''',
    r'''SELECT 1 /* U&"\006e\0065\0078\0074\0076\0061\006c"('seq') */''',
)


@pytest.mark.parametrize("sql", ADVERSARIAL_SQL)
def test_unicode_escape_sequence_mutators_are_rejected_everywhere(sql):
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


@pytest.mark.parametrize("sql", READABLE_SQL)
def test_unicode_identifiers_that_do_not_mutate_sequences_stay_readable(sql):
    assert sequence_mutation_function(sql) is None
    assert single_result_statement(sql) == sql


@pytest.mark.parametrize(
    "sql",
    [
        r'''SELECT U&"\006"('seq')''',
        r'''SELECT U&"\+0006e"('seq')''',
        r'''SELECT U&"\006e\0065" UESCAPE '!!'('seq')''',
        r'''SELECT U&"\006e\0065" UESCAPE ('seq')''',
        r'''SELECT U&"\D83D"('seq')''',
        r'''SELECT U&"nex!0074val" UESCAPE E'!!'('seq')''',
        r'''SELECT U&"nex!0074val" UESCAPE E''('seq')''',
        r'''SELECT U&"nex!0074val" UESCAPE E'\x'('seq')''',
        r'''SELECT U&"nex!0074val" UESCAPE E'\x211'('seq')''',
        r'''SELECT U&"nex!0074val" UESCAPE E'\x22'('seq')''',
        r'''SELECT U&"nex!0074val" UESCAPE E'\x2b'('seq')''',
        r'''SELECT U&"nex!0074val" UESCAPE E'\x30'('seq')''',
        r'''SELECT U&"nex!0074val" UESCAPE E'\x20'('seq')''',
        r'''SELECT U&"nex!0074val" UESCAPE E'\x27'('seq')''',
        r'''SELECT U&"nex!0074val" UESCAPE E'\u00'('seq')''',
        r'''SELECT U&"nex!0074val" UESCAPE E'\U00110000'('seq')''',
        r"""SELECT U&"nex!0074val" UESCAPE E'\''('seq')""",
        r'''SELECT U&"nex!0074val" UESCAPE E'\x21('seq')''',
        r"""SELECT U&"\006e\0065" UESCAPE ''''('seq')""",
        r"""SELECT U&"nex\u00e9val" UESCAPE E'\u00e9'('seq')""",
        "SELECT U&\"nexéval\" UESCAPE 'é'('seq')",
        r"""SELECT U&"nex!0074val" UESCAPE E'\u0080'('seq')""",
        r"""SELECT U&"nex!0074val" UESCAPE E'\x7f'('seq')""",
    ],
)
def test_malformed_unicode_identifiers_fail_closed(sql):
    with pytest.raises(SqlStatementError):
        sequence_mutation_function(sql)
    with pytest.raises(ExportRejected):
        single_result_statement(sql)
