from __future__ import annotations

import smtplib
import ssl
from collections.abc import Sequence

TIMEOUT_SECONDS = 30
_SECURITIES = frozenset({"starttls", "ssl", "none"})


class SmtpDeliveryError(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


class SmtpHostInvalid(Exception):
    def __init__(self, reason: str = "host is invalid") -> None:
        self.reason = reason
        super().__init__(reason)


class SmtpSession:
    def __init__(self, client: smtplib.SMTP, *, sender: str, target: str) -> None:
        self.sender = sender
        self.target = target
        self._client = client
        self._closed = False

    def send(self, payload: bytes, recipients: Sequence[str]) -> None:
        if self._closed:
            raise SmtpDeliveryError("smtp session is closed")
        try:
            refused = self._client.sendmail(self.sender, list(recipients), payload)
        except smtplib.SMTPRecipientsRefused:
            raise SmtpDeliveryError("recipient refused") from None
        except (smtplib.SMTPException, OSError) as exc:
            raise SmtpDeliveryError(_public(exc)) from None
        if refused:
            raise SmtpDeliveryError("recipient refused")

    def quit(self) -> None:
        self.close()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._client.quit()
        except (smtplib.SMTPException, OSError) as exc:
            _close_quiet(self._client)
            raise SmtpDeliveryError(_public(exc)) from None


def require_smtp_host(value: str) -> str:
    host = value.strip()
    if (
        host == ""
        or len(host) > 255
        or any(char.isspace() or ord(char) < 32 for char in host)
        or "://" in host
        or "/" in host
        or "@" in host
    ):
        raise SmtpHostInvalid("host is invalid")
    return host


def open_session(
    *,
    host: str,
    port: int,
    security: str,
    username: str | None,
    password: str | None,
    sender: str,
    timeout: float = TIMEOUT_SECONDS,
) -> SmtpSession:
    checked = require_smtp_host(host)
    if security not in _SECURITIES:
        raise SmtpDeliveryError("security is invalid")
    if port < 1 or port > 65535:
        raise SmtpDeliveryError("host is invalid")
    if timeout <= 0:
        raise SmtpDeliveryError("timeout is invalid")
    client: smtplib.SMTP | None = None
    secret = password or ""
    try:
        context = ssl.create_default_context()
        if security == "ssl":
            client = smtplib.SMTP_SSL(checked, port, timeout=timeout, context=context)
        else:
            client = smtplib.SMTP(checked, port, timeout=timeout)
        client.ehlo()
        if security == "starttls":
            client.starttls(context=context)
            client.ehlo()
        if username is not None:
            if not password:
                raise SmtpDeliveryError("username requires a password")
            client.login(username, password)
            client.password = None
            client.user = ""
        opened = client
        client = None
        return SmtpSession(opened, sender=sender, target=f"{checked}:{port}")
    except SmtpDeliveryError:
        raise
    except Exception as exc:
        raise SmtpDeliveryError(_public(exc, secret)) from None
    finally:
        if client is not None:
            client.password = None
            _close_quiet(client)


def _close_quiet(client: smtplib.SMTP) -> None:
    try:
        client.close()
    except (smtplib.SMTPException, OSError):
        return


def _public(exc: BaseException, secret: str = "") -> str:
    text = str(exc).strip()
    if secret:
        text = text.replace(secret, "")
    if not text:
        return "smtp failed"
    line = text.splitlines()[0].strip()
    if not line or len(line) > 240 or "PRIVATE KEY" in line or "BEGIN " in line:
        return "smtp failed"
    return line
