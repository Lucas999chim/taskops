"""Split SQL text into statements without breaking quoted or commented text.

This is a small scanner, not a regex: it understands single-quoted strings with
``''`` escapes, double-quoted identifiers, ``--`` line comments (ended by either
``\r`` or ``\n``), nested ``/* */`` block comments, and PostgreSQL dollar-quoted
strings (``$$...$$`` and
``$tag$...$tag$``). A top-level semicolon ends a statement; trailing empty
segments (whitespace or comments only) are ignored.
"""

from __future__ import annotations

import re

_DOLLAR_TAG = re.compile(r"\$([A-Za-z_][A-Za-z0-9_]*)?\$")
_LINE_BREAK = re.compile(r"[\r\n]")


def _skip_line_comment(sql: str, index: int) -> int:
    """Return the index just past a ``--`` line comment's line break.

    PostgreSQL ends a ``--`` comment at either ``\\r`` or ``\\n``. Skipping
    only up to ``\\r`` leaves the ``\\n`` of a ``\\r\\n`` pair to be consumed as
    whitespace by the caller.
    """
    match = _LINE_BREAK.search(sql, index)
    return len(sql) if match is None else match.end()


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
            if char in "\r\n":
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


def _skip_space_and_comments(sql: str, index: int) -> int:
    length = len(sql)
    while index < length:
        char = sql[index]
        if char.isspace():
            index += 1
        elif sql.startswith("--", index):
            index = _skip_line_comment(sql, index)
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
        else:
            break
    return index


def _is_escape_string(sql: str, quote_index: int) -> bool:
    """True when the quote at ``quote_index`` starts a PostgreSQL E'...' string."""
    return (
        quote_index > 0
        and sql[quote_index - 1] in "Ee"
        and (quote_index == 1 or not _is_identifier_char(sql[quote_index - 2]))
    )


def _skip_single_quoted(sql: str, index: int, *, escaped: bool = False) -> int:
    index += 1
    while index < len(sql):
        if escaped and sql[index] == "\\":
            index += 2
        elif sql[index] == "'":
            if sql.startswith("''", index):
                index += 2
            else:
                return index + 1
        else:
            index += 1
    return index


def _skip_double_quoted(sql: str, index: int) -> int:
    index += 1
    while index < len(sql):
        if sql[index] == '"':
            if sql.startswith('""', index):
                index += 2
            else:
                return index + 1
        else:
            index += 1
    return index


def _skip_dollar_quoted(sql: str, index: int) -> int:
    if index > 0 and _is_identifier_char(sql[index - 1]):
        return index + 1
    match = _DOLLAR_TAG.match(sql, index)
    if match is None:
        return index + 1
    closing = match.group(0)
    end = sql.find(closing, match.end())
    return len(sql) if end < 0 else end + len(closing)


def _skip_balanced(sql: str, index: int) -> int:
    """``index`` is at ``(``; return the position after its matching ``)``."""
    depth = 0
    length = len(sql)
    while index < length:
        char = sql[index]
        if char == "'":
            index = _skip_single_quoted(sql, index, escaped=_is_escape_string(sql, index))
        elif char == '"':
            index = _skip_double_quoted(sql, index)
        elif char == "$":
            index = _skip_dollar_quoted(sql, index)
        elif sql.startswith("--", index):
            index = _skip_line_comment(sql, index)
        elif sql.startswith("/*", index):
            index = _skip_space_and_comments(sql, index)
        elif char == "(":
            depth += 1
            index += 1
        elif char == ")":
            depth -= 1
            index += 1
            if depth == 0:
                return index
        else:
            index += 1
    return index


def _read_word(sql: str, index: int) -> tuple[str, int]:
    start = index
    while index < len(sql) and (sql[index].isalpha() or sql[index] == "_"):
        index += 1
    return sql[start:index].upper(), index


def _read_identifier(sql: str, index: int) -> tuple[str, int]:
    start = index
    while index < len(sql) and (
        sql[index].isalnum() or sql[index] in "_$"
    ):
        index += 1
    return sql[start:index].upper(), index


_HEX_DIGITS = frozenset("0123456789abcdefABCDEF")


def _is_unicode_identifier_start(sql: str, index: int) -> bool:
    """True when ``sql[index:]`` starts a PostgreSQL ``U&"..."`` identifier."""
    return (
        sql[index : index + 2].upper() == "U&"
        and index + 2 < len(sql)
        and sql[index + 2] == '"'
        and (index == 0 or not _is_identifier_char(sql[index - 1]))
    )


def _read_hex_escape(raw: str, index: int, escape: str) -> tuple[int, int] | None:
    """Read one ``escape``-prefixed 4- or 6-digit hexadecimal code point."""
    if raw.startswith("+", index + 1):
        digits = raw[index + 2 : index + 8]
        if len(digits) == 6 and all(char in _HEX_DIGITS for char in digits):
            return int(digits, 16), index + 8
        return None
    digits = raw[index + 1 : index + 5]
    if len(digits) == 4 and all(char in _HEX_DIGITS for char in digits):
        return int(digits, 16), index + 5
    return None


def _decode_unicode_identifier_body(raw: str, escape: str) -> str | None:
    """Decode the body of a ``U&"..."`` identifier, or None if it is malformed."""
    decoded: list[str] = []
    index = 0
    length = len(raw)
    while index < length:
        char = raw[index]
        if char == '"':
            if raw.startswith('""', index):
                decoded.append('"')
                index += 2
                continue
            return None
        if char != escape:
            decoded.append(char)
            index += 1
            continue
        if index + 1 >= length:
            return None
        if raw[index + 1] == escape:
            decoded.append(escape)
            index += 2
            continue
        parsed = _read_hex_escape(raw, index, escape)
        if parsed is None:
            return None
        codepoint, after = parsed
        if 0xD800 <= codepoint <= 0xDBFF:
            # PostgreSQL combines two 4-digit UTF-16 surrogate escapes.
            if (
                after >= length
                or raw[after] != escape
                or raw[after + 1 : after + 2] == escape
            ):
                return None
            low = _read_hex_escape(raw, after, escape)
            if low is None or not 0xDC00 <= low[0] <= 0xDFFF:
                return None
            codepoint = 0x10000 + ((codepoint - 0xD800) << 10) + (low[0] - 0xDC00)
            after = low[1]
        elif 0xDC00 <= codepoint <= 0xDFFF:
            return None
        if codepoint > 0x10FFFF:
            return None
        decoded.append(chr(codepoint))
        index = after
    return "".join(decoded)


_C_ESCAPE_SIMPLE = {
    "b": "\b",
    "f": "\f",
    "n": "\n",
    "r": "\r",
    "t": "\t",
}
_OCTAL_DIGITS = frozenset("01234567")
_UESCAPE_FORBIDDEN = frozenset("\"'+")


def _decode_c_string_literal(sql: str, quote_index: int) -> tuple[str, int] | None:
    """Decode a PostgreSQL ``E'...'`` literal starting at ``quote_index``.

    Returns ``(decoded, token_end)`` or None when the literal is unterminated
    or contains a malformed escape. Supports the standard C-style escapes that
    PostgreSQL accepts: ``\\b``/``\\f``/``\\n``/``\\r``/``\\t``, one to three
    octal digits, one or two hex digits after ``\\x``, ``\\uXXXX``,
    ``\\UXXXXXXXX``, doubled quotes, and backslash-escaped literal characters.
    """
    out = bytearray()
    index = quote_index + 1
    length = len(sql)
    while index < length:
        char = sql[index]
        if char == "'":
            if sql.startswith("''", index):
                out.extend(b"'")
                index += 2
                continue
            try:
                return out.decode("utf-8"), index + 1
            except UnicodeDecodeError:
                return None
        if char != "\\":
            try:
                out.extend(char.encode("utf-8"))
            except UnicodeEncodeError:
                return None
            index += 1
            continue
        if index + 1 >= length:
            return None
        escaped = sql[index + 1]
        simple = _C_ESCAPE_SIMPLE.get(escaped)
        if simple is not None:
            out.extend(simple.encode("utf-8"))
            index += 2
            continue
        if escaped in _OCTAL_DIGITS:
            end = index + 2
            while end < length and end < index + 4 and sql[end] in _OCTAL_DIGITS:
                end += 1
            value = int(sql[index + 1 : end], 8)
            if value > 0xFF:
                return None
            out.append(value)
            index = end
            continue
        if escaped == "x":
            end = index + 2
            while end < length and end < index + 4 and sql[end] in _HEX_DIGITS:
                end += 1
            if end == index + 2:
                return None
            out.append(int(sql[index + 2 : end], 16))
            index = end
            continue
        if escaped in "uU":
            digits_needed = 4 if escaped == "u" else 8
            start = index + 2
            end = start + digits_needed
            digits = sql[start:end]
            if len(digits) != digits_needed or any(
                digit not in _HEX_DIGITS for digit in digits
            ):
                return None
            codepoint = int(digits, 16)
            if (
                codepoint == 0
                or codepoint > 0x10FFFF
                or 0xD800 <= codepoint <= 0xDFFF
            ):
                return None
            out.extend(chr(codepoint).encode("utf-8"))
            index = end
            continue
        # PostgreSQL treats a backslash before any other character as quoting
        # that character literally (\\, \', \", \+, etc.).
        try:
            out.extend(escaped.encode("utf-8"))
        except UnicodeEncodeError:
            return None
        index += 2
    return None


def _valid_uescape_char(value: str) -> bool:
    """True when ``value`` is a single legal PostgreSQL UESCAPE character."""
    return (
        len(value) == 1
        and value not in _UESCAPE_FORBIDDEN
        and value not in _HEX_DIGITS
        and not value.isspace()
        and ord(value) >= 32
        and ord(value) != 127
    )


def _uescape_after_identifier(sql: str, quote_end: int) -> tuple[str, int] | None:
    """Read an optional ``UESCAPE 'c'`` or ``UESCAPE E'...'`` clause.

    Returns ``(escape_char, token_end)``, defaulting to backslash when no
    UESCAPE keyword follows. Returns None for a malformed clause or an invalid
    escape character (hex digit, plus sign, quote, whitespace, control,
    multi-character literal, or malformed C-style literal).
    """
    probe = _skip_space_and_comments(sql, quote_end)
    if probe >= len(sql):
        return "\\", quote_end
    word, after = _read_word(sql, probe)
    if word != "UESCAPE" or (
        after < len(sql) and _is_identifier_char(sql[after])
    ):
        return "\\", quote_end
    literal = _skip_space_and_comments(sql, after)
    if literal >= len(sql):
        return None
    if (
        sql[literal] in "Ee"
        and literal + 1 < len(sql)
        and sql[literal + 1] == "'"
        and (literal == 0 or not _is_identifier_char(sql[literal - 1]))
    ):
        decoded = _decode_c_string_literal(sql, literal + 1)
        if decoded is None:
            return None
        content, end = decoded
    else:
        if sql[literal] != "'":
            return None
        end = _skip_single_quoted(sql, literal)
        if end <= literal + 1 or sql[end - 1 : end] != "'":
            return None
        content = sql[literal + 1 : end - 1]
    if not _valid_uescape_char(content):
        return None
    return content, end


def _read_unicode_quoted_identifier(
    sql: str, index: int
) -> tuple[str | None, int]:
    """Decode a ``U&"..." [UESCAPE 'c']`` identifier starting at ``index``."""
    quote_index = index + 2
    end = _skip_double_quoted(sql, quote_index)
    if end <= quote_index + 1 or sql[end - 1 : end] != '"':
        return None, end
    clause = _uescape_after_identifier(sql, end)
    if clause is None:
        return None, end
    escape, token_end = clause
    raw = sql[quote_index + 1 : end - 1]
    return _decode_unicode_identifier_body(raw, escape), token_end


_WRAPPER_OPTIONS = frozenset({"ANALYZE", "ANALYSE", "VERBOSE"})
WRITE_KEYWORDS = frozenset(
    {
        "INSERT",
        "UPDATE",
        "DELETE",
        "MERGE",
        "REPLACE",
        "TRUNCATE",
        "CREATE",
        "DROP",
        "ALTER",
        "GRANT",
        "REVOKE",
        "CALL",
        "EXEC",
        "EXECUTE",
        "UPSERT",
        "COPY",
        "DO",
    }
)

_SEQUENCE_MUTATORS = frozenset({"NEXTVAL", "SETVAL"})


def statement_keyword(sql: str) -> str:
    """Return the keyword that decides whether an export query is read-only.

    Leading parentheses and ``EXPLAIN`` options are skipped, and ``WITH`` (plus
    ``RECURSIVE``) CTEs are consumed before reading the real statement keyword.
    A leading string or dollar-quoted literal is an expression, not a mutation,
    and returns an empty keyword.
    """
    return _keyword_after_wrappers(sql, _skip_space_and_comments(sql, 0))


def sequence_mutation_function(sql: str) -> str | None:
    """Return the lower-case name of a mutating sequence function call, if any.

    Recognizes ``nextval(`` and ``setval(`` (also schema-qualified, quoted, or
    separated by whitespace/comments) outside strings and comments. These
    PostgreSQL functions change sequence state even inside a SELECT.
    """
    index = 0
    length = len(sql)
    while index < length:
        char = sql[index]
        if char == "'":
            index = _skip_single_quoted(
                sql, index, escaped=_is_escape_string(sql, index)
            )
        elif char == '"':
            start = index + 1
            end = _skip_double_quoted(sql, index)
            name = (
                sql[start : end - 1].replace('""', '"')
                if end > start and end <= length and sql[end - 1 : end] == '"'
                else ""
            )
            if name.upper() in _SEQUENCE_MUTATORS:
                after = _skip_space_and_comments(sql, end)
                if after < length and sql[after] == "(":
                    return name.lower()
            index = max(end, index + 1)
        elif char == "$":
            index = _skip_dollar_quoted(sql, index)
        elif sql.startswith("--", index):
            index = _skip_line_comment(sql, index)
        elif sql.startswith("/*", index):
            index = _skip_space_and_comments(sql, index)
        elif char in "Uu" and _is_unicode_identifier_start(sql, index):
            name, end = _read_unicode_quoted_identifier(sql, index)
            if name is None:
                raise SqlStatementError("invalid Unicode escape in identifier")
            if name.upper() in _SEQUENCE_MUTATORS:
                after = _skip_space_and_comments(sql, end)
                if after < length and sql[after] == "(":
                    return name.lower()
            index = max(end, index + 1)
        elif char.isalpha() or char == "_":
            end = index + 1
            while end < length and (sql[end].isalnum() or sql[end] in "_$"):
                end += 1
            word = sql[index:end]
            if word.upper() in _SEQUENCE_MUTATORS:
                after = _skip_space_and_comments(sql, end)
                if after < length and sql[after] == "(":
                    return word.lower()
            index = end
        else:
            index += 1
    return None


def statement_selects_into(sql: str) -> bool:
    """True when the statement is a top-level ``SELECT ... INTO``.

    PostgreSQL's ``SELECT ... INTO`` creates a table, so the export guard must
    treat it as a write even though the leading keyword is ``SELECT``. Strings,
    quoted identifiers, dollar-quoted strings and comments are skipped, so
    ``SELECT 'into'`` and ``SELECT 1 AS "into"`` stay readable.
    """
    index = _skip_space_and_comments(sql, 0)
    length = len(sql)
    while True:
        index = _skip_space_and_comments(sql, index)
        while index < length and sql[index] == "(":
            index = _skip_space_and_comments(sql, index + 1)
        word, after = _read_word(sql, index)
        if word == "EXPLAIN":
            index = _skip_explain_options(sql, after)
            continue
        if word == "WITH":
            index, mutation = _skip_with_clause(sql, after)
            if mutation:
                return False
            continue
        break
    if word != "SELECT":
        return False
    return _contains_select_into(sql, after)


def _contains_select_into(sql: str, index: int) -> bool:
    """Find a top-level ``INTO`` that is not a column alias.

    Only ``... AS into`` and ``table.into`` are read-only uses: PostgreSQL
    accepts a keyword as a column label after ``AS`` and as an attribute name
    after ``.``. Any other top-level ``INTO`` starts the table-creating clause,
    even when the next token is an unquoted word such as ``between`` or
    ``values`` that PostgreSQL also accepts as a table name.
    """
    depth = 0
    previous = ""
    length = len(sql)
    while index < length:
        char = sql[index]
        if char == "'":
            index = _skip_single_quoted(sql, index, escaped=_is_escape_string(sql, index))
            previous = "literal"
        elif char == '"':
            index = _skip_double_quoted(sql, index)
            previous = "IDENT"
        elif char == "$":
            start = index
            index = _skip_dollar_quoted(sql, index)
            previous = "literal" if index > start + 1 else "$"
        elif sql.startswith("--", index):
            index = _skip_line_comment(sql, index)
        elif sql.startswith("/*", index):
            index = _skip_space_and_comments(sql, index)
        elif char == "(":
            depth += 1
            index += 1
            previous = "("
        elif char == ")":
            depth = max(depth - 1, 0)
            index += 1
            previous = ")"
        elif char.isdigit():
            index += 1
            while index < length and (sql[index].isdigit() or sql[index] == "."):
                index += 1
            previous = "#num"
        elif depth == 0 and (char.isalpha() or char == "_"):
            if index == 0 or not _is_identifier_char(sql[index - 1]):
                word, after = _read_identifier(sql, index)
                if word == "INTO" and previous not in ("AS", "."):
                    return True
                previous = word
                index = max(after, index + 1)
            else:
                index += 1
        elif char == ".":
            qualified = (
                previous == "IDENT"
                or previous in (")", "]")
                or previous[:1] == "_"
                or (previous[:1].isalpha() and previous != "literal")
            )
            previous = "." if qualified else "#num"
            index += 1
        else:
            if not char.isspace():
                previous = char
            index += 1
    return False


def _keyword_after_wrappers(sql: str, index: int) -> str:
    length = len(sql)
    index = _skip_space_and_comments(sql, index)
    while index < length and sql[index] == "(":
        index = _skip_space_and_comments(sql, index + 1)
    if index >= length:
        return ""
    if sql[index] in ("'", '"', "$"):
        return ""
    word, index = _read_word(sql, index)
    if not word:
        return ""
    if word == "EXPLAIN":
        index = _skip_explain_options(sql, index)
        return _keyword_after_wrappers(sql, index)
    if word == "WITH":
        index, cte_mutation = _skip_with_clause(sql, index)
        if cte_mutation:
            return cte_mutation
        return _keyword_after_wrappers(sql, index)
    return word


def _skip_explain_options(sql: str, index: int) -> int:
    """Skip EXPLAIN options, but never consume the statement's own parentheses.

    ``EXPLAIN (ANALYZE) (SELECT 1)`` has one option group and then a
    parenthesised statement. Only the first parenthesised group is options; the
    caller unwraps the next one as a statement. Bare options such as
    ``EXPLAIN VERBOSE ANALYZE`` are also consumed.
    """
    length = len(sql)
    index = _skip_space_and_comments(sql, index)
    if index < length and sql[index] == "(":
        return _skip_space_and_comments(sql, _skip_balanced(sql, index))
    while True:
        index = _skip_space_and_comments(sql, index)
        word, after = _read_word(sql, index)
        if word in _WRAPPER_OPTIONS and after > index:
            index = after
            continue
        return index


def _skip_with_clause(sql: str, index: int) -> tuple[int, str]:
    length = len(sql)
    mutation = ""
    index = _skip_space_and_comments(sql, index)
    word, after = _read_word(sql, index)
    if word == "RECURSIVE":
        index = after
    while True:
        index = _skip_space_and_comments(sql, index)
        if index >= length:
            return index, mutation
        if sql[index] == '"':
            index = _skip_double_quoted(sql, index)
        else:
            while index < length and not sql[index].isspace() and sql[index] not in "(,;":
                index += 1
        index = _skip_space_and_comments(sql, index)
        if index < length and sql[index] == "(":
            index = _skip_balanced(sql, index)
            index = _skip_space_and_comments(sql, index)
        word, after = _read_word(sql, index)
        if word == "AS":
            index = _skip_space_and_comments(sql, after)
            word, after = _read_word(sql, index)
            if word == "NOT":
                index = _skip_space_and_comments(sql, after)
                word, after = _read_word(sql, index)
            if word == "MATERIALIZED":
                index = _skip_space_and_comments(sql, after)
        if index < length and sql[index] == "(":
            body_start = _skip_space_and_comments(sql, index + 1)
            body_keyword = _keyword_after_wrappers(sql, body_start)
            if body_keyword in WRITE_KEYWORDS and not mutation:
                mutation = body_keyword
            index = _skip_balanced(sql, index)
        index = _skip_space_and_comments(sql, index)
        if index < length and sql[index] == ",":
            index += 1
            continue
        return index, mutation
