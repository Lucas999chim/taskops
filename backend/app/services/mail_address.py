from __future__ import annotations

import re

_MAILBOX = re.compile(r"^[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+$")


class MailboxInvalid(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def _reject_control_characters(value: str) -> None:
    """Reject header-injection and NUL bytes before any trimming or splitting."""
    if any(ord(char) < 32 or ord(char) == 127 for char in value):
        raise MailboxInvalid("address must not contain control characters")


def split_address_list(value: str) -> list[str]:
    """Split on ``,`` and ``;`` only outside double quotes."""
    parts: list[str] = []
    current: list[str] = []
    in_quotes = False
    escaped = False
    for char in value:
        if escaped:
            current.append(char)
            escaped = False
            continue
        if in_quotes:
            current.append(char)
            if char == "\\":
                escaped = True
            elif char == '"':
                in_quotes = False
            continue
        if char == '"':
            in_quotes = True
            current.append(char)
        elif char in ",;":
            parts.append("".join(current))
            current = []
        else:
            current.append(char)
    if in_quotes:
        raise MailboxInvalid("address is invalid")
    parts.append("".join(current))
    return parts


def require_mailbox(value: str) -> str:
    _reject_control_characters(value)
    mailbox = value.strip()
    if _MAILBOX.fullmatch(mailbox) is None:
        raise MailboxInvalid("from address is invalid")
    return mailbox


def _unquoted_angle_positions(text: str) -> tuple[list[int], list[int]]:
    """Return indexes of ``<`` and ``>`` appearing outside double quotes."""
    opens: list[int] = []
    closes: list[int] = []
    in_quotes = False
    escaped = False
    for index, char in enumerate(text):
        if escaped:
            escaped = False
            continue
        if in_quotes:
            if char == "\\":
                escaped = True
            elif char == '"':
                in_quotes = False
            continue
        if char == '"':
            in_quotes = True
        elif char == "<":
            opens.append(index)
        elif char == ">":
            closes.append(index)
    if in_quotes:
        raise MailboxInvalid("address is invalid")
    return opens, closes


_DISPLAY_NAME_SPECIALS = frozenset('@<>();:\\"[]')


def _valid_display_name(prefix: str) -> bool:
    """Accept an optional RFC-style display name before ``<addr>``.

    The prefix must be either one fully quoted string or a plain phrase of
    printable characters without address syntax. Unquoted address-like text
    containing ``@`` is never accepted as a display name.
    """
    if prefix == "":
        return True
    if prefix.startswith('"'):
        index = 1
        escaped = False
        while index < len(prefix):
            char = prefix[index]
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                return prefix[index + 1 :] == ""
            index += 1
        return False
    if "@" in prefix or '"' in prefix:
        return False
    if any(char in _DISPLAY_NAME_SPECIALS for char in prefix):
        return False
    return any(not char.isspace() for char in prefix)


def parse_address_list(value: str) -> list[str]:
    _reject_control_characters(value)
    found: list[str] = []
    for token in split_address_list(value):
        text = token.strip()
        if text == "":
            continue
        opens, closes = _unquoted_angle_positions(text)
        if opens or closes:
            if len(opens) != 1 or len(closes) != 1 or opens[0] > closes[0]:
                raise MailboxInvalid("address is invalid")
            if text[closes[0] + 1 :].strip() != "":
                raise MailboxInvalid("address is invalid")
            prefix = text[: opens[0]].strip()
            if not _valid_display_name(prefix):
                raise MailboxInvalid("address is invalid")
            mailbox = text[opens[0] + 1 : closes[0]].strip()
        else:
            mailbox = text
        if _MAILBOX.fullmatch(mailbox) is None:
            raise MailboxInvalid("address is invalid")
        found.append(mailbox)
    return found
