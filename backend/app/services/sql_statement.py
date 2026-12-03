"""Split SQL text into statements without breaking quoted or commented text.

This is a small scanner, not a regex: it understands single-quoted strings with
``''`` escapes, double-quoted identifiers, ``--`` line comments, nested
``/* */`` block comments, and PostgreSQL dollar-quoted strings (``$$...$$`` and
``$tag$...$tag$``). A top-level semicolon ends a statement; trailing empty
segments (whitespace or comments only) are ignored.
"""

from __future__ import annotations

import re

_DOLLAR_TAG = re.compile(r"\$([A-Za-z_][A-Za-z0-9_]*)?\$")


def _is_identifier_char(char: str) -> bool:
    """Characters that can appear in an unquoted SQL identifier."""
    return char.isalnum() or char in "_$"


class SqlStatementError(ValueError):
    """The text cannot be scanned safely as SQL."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def split_statements(sql: str) -> list[str]:
    """Return the non-empty statements in ``sql``, with the terminator removed.

    Raises ``SqlStatementError`` for an unterminated quote, identifier, block
    comment, or dollar-quoted string. An empty or comment-only text returns an
    empty list.
    """
    statements: list[str] = []
    start = 0
    index = 0
    length = len(sql)
    has_code = False
    state = "normal"
    dollar_tag = ""

    while index < length:
        char = sql[index]
        if state == "normal":
            if char == "'":
                if (
                    index > 0
                    and sql[index - 1] in "Ee"
                    and (index == 1 or not _is_identifier_char(sql[index - 2]))
                ):
                    state = "single_escape"
                else:
                    state = "single"
                has_code = True
                index += 1
            elif char == '"':
                state = "double"
                has_code = True
                index += 1
            elif char == "-" and sql.startswith("--", index):
                state = "line_comment"
                index += 2
            elif char == "/" and sql.startswith("/*", index):
                state = "block_comment"
                depth = 1
                index += 2
                while index < length and depth:
                    if sql.startswith("/*", index):
                        depth += 1
                        index += 2
                    elif sql.startswith("*/", index):
                        depth -= 1
                        index += 2
                    else:
                        index += 1
                if depth:
                    raise SqlStatementError("unterminated block comment")
                state = "normal"
            elif char == "$":
                # A dollar quote must not continue an identifier: PostgreSQL
                # treats SELECT a$b$c as the identifier a$b$c, not a quote.
                previous_continues_identifier = index > 0 and _is_identifier_char(
                    sql[index - 1]
                )
                match = (
                    None
                    if previous_continues_identifier
                    else _DOLLAR_TAG.match(sql, index)
                )
                if match:
                    dollar_tag = match.group(0)
                    state = "dollar"
                    has_code = True
                    index = match.end()
                else:
                    has_code = True
                    index += 1
            elif char == ";":
                if has_code:
                    statements.append(sql[start:index].strip())
                has_code = False
                start = index + 1
                index += 1
            else:
                if not char.isspace():
                    has_code = True
                index += 1
        elif state == "single":
            if char == "'":
                if sql.startswith("''", index):
                    index += 2
                else:
                    state = "normal"
                    index += 1
            else:
                index += 1
        elif state == "single_escape":
            if char == "\\":
                index += 2
            elif char == "'":
                if sql.startswith("''", index):
                    index += 2
                else:
                    state = "normal"
                    index += 1
            else:
                index += 1
        elif state == "double":
            if char == '"':
                if sql.startswith('""', index):
                    index += 2
                else:
                    state = "normal"
                    index += 1
            else:
                index += 1
        elif state == "line_comment":
            if char == "\n":
                state = "normal"
            index += 1
        elif state == "dollar":
            if sql.startswith(dollar_tag, index):
                index += len(dollar_tag)
                state = "normal"
            else:
                index += 1
        else:  # pragma: no cover - the scanner never leaves these states open
            raise SqlStatementError(f"unexpected scanner state {state}")

    if state in ("single", "single_escape"):
        raise SqlStatementError("unterminated single-quoted string")
    if state == "double":
        raise SqlStatementError("unterminated double-quoted identifier")
    if state == "dollar":
        raise SqlStatementError("unterminated dollar-quoted string")
    if state == "block_comment":
        raise SqlStatementError("unterminated block comment")

    if has_code:
        statements.append(sql[start:].strip())
    return statements


def leading_keyword(sql: str) -> str:
    """Return the first keyword after leading whitespace and comments."""
    index = 0
    length = len(sql)
    while index < length:
        char = sql[index]
        if char.isspace():
            index += 1
        elif sql.startswith("--", index):
            newline = sql.find("\n", index)
            index = length if newline < 0 else newline + 1
        elif sql.startswith("/*", index):
            depth = 1
            index += 2
            while index < length and depth:
                if sql.startswith("/*", index):
                    depth += 1
                    index += 2
                elif sql.startswith("*/", index):
                    depth -= 1
                    index += 2
                else:
                    index += 1
            if depth:
                raise SqlStatementError("unterminated block comment")
        else:
            break
    # Skip leading punctuation such as a parenthesis or a stray quote so a
    # wrapped mutation still reports its keyword, as the old guard did.
    while index < length and not (sql[index].isalpha() or sql[index] == "_"):
        index += 1
    start = index
    while index < length and (sql[index].isalpha() or sql[index] == "_"):
        index += 1
    return sql[start:index].upper()
