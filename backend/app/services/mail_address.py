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
            mailbox = text[opens[0] + 1 : closes[0]].strip()
        else:
            mailbox = text
        if _MAILBOX.fullmatch(mailbox) is None:
            raise MailboxInvalid("address is invalid")
        found.append(mailbox)
    return found
