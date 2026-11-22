from __future__ import annotations

import re

_MAILBOX = re.compile(r"^[^@\s]+@[^@\s]+$")
_SPLIT = re.compile(r"[,;\n]")


class MailboxInvalid(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def require_mailbox(value: str) -> str:
    mailbox = value.strip()
    if _MAILBOX.fullmatch(mailbox) is None:
        raise MailboxInvalid("from address is invalid")
    return mailbox


def parse_address_list(value: str) -> list[str]:
    found: list[str] = []
    for token in _SPLIT.split(value):
        text = token.strip()
        if text == "":
            continue
        if "<" in text or ">" in text:
            start = text.find("<")
            end = text.find(">", start + 1)
            if start < 0 or end < 0:
                raise MailboxInvalid("address is invalid")
            mailbox = text[start + 1 : end].strip()
        else:
            mailbox = text
        if _MAILBOX.fullmatch(mailbox) is None:
            raise MailboxInvalid("address is invalid")
        found.append(mailbox)
    return found
