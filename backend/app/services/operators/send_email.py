from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from email import policy
from email.mime.application import MIMEApplication
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from html.parser import HTMLParser

from app.database import get_session_factory
from app.services import credentials
from app.services.logs import append_log
from app.services.mail_address import (
    MailboxInvalid,
    parse_address_list,
    split_address_list,
)
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    exited_message,
    refused,
    running_message,
    started_message,
)
from app.services.operators.types import OperatorOutcome
from app.services.run_files import RunFileError, resolve_run_file, run_directory
from app.services.xcom import placeholder_spans

_OPERATOR = "send_email"
_BLOCKS = frozenset({"p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6"})
_SKIPPED = frozenset({"script", "style"})


class EmailRejected(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class OutgoingMail:
    connection: str
    to: tuple[str, ...]
    cc: tuple[str, ...]
    bcc: tuple[str, ...]
    subject: str
    html: str
    attachments: tuple[str, ...]

    @property
    def envelope(self) -> tuple[str, ...]:
        seen: set[str] = set()
        ordered: list[str] = []
        for address in (*self.to, *self.cc, *self.bcc):
            if address in seen:
                continue
            seen.add(address)
            ordered.append(address)
        return tuple(ordered)


def parse_send_email(config: Mapping[str, object]) -> OutgoingMail:
    connection = _connection(config.get("smtp_connection"))
    to = _addresses(config, "to")
    if not to:
        raise EmailRejected("to is required")
    return OutgoingMail(
        connection=connection,
        to=tuple(to),
        cc=tuple(_addresses(config, "cc")),
        bcc=tuple(_addresses(config, "bcc")),
        subject=_subject(config.get("subject")),
        html=_body(config.get("body_html")),
        attachments=_attachment_paths(config.get("attachments")),
    )


def html_to_text(html: str) -> str:
    parser = _HtmlText()
    parser.feed(html)
    parser.close()
    return parser.text()


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        mail = parse_send_email(ctx.config)
    except EmailRejected as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    try:
        with get_session_factory()() as session:
            sender = credentials.resolve_smtp_connection(session, mail.connection)
    except Exception as exc:
        reason = _connection_reason(exc)
        if reason is None:
            raise
        return refused(ctx.log_path, _OPERATOR, reason)
    try:
        files = _files(ctx, mail.attachments)
    except RunFileError as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    payload = _message_bytes(mail, sender=sender, files=files)
    detail = f"{len(mail.envelope)} recipients"
    append_log(ctx.log_path, started_message(_OPERATOR), level="INFO")
    append_log(ctx.log_path, running_message(_OPERATOR, detail), level="INFO")
    if ctx.preview:
        # A debug or try-run validates the message without delivering it. The
        # preview must stay safe even when the connection row is real.
        append_log(
            ctx.log_path,
            f"preview: email not sent ({detail})",
            level="INFO",
        )
        return OperatorOutcome("success", "preview: email not sent")
    try:
        with get_session_factory()() as session:
            smtp = credentials.open_smtp(session, mail.connection)
    except Exception as exc:
        reason = _connection_reason(exc)
        if reason is None:
            raise
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, reason), level="ERROR")
        return _delivery_failure(reason)
    failure: str | None = None
    try:
        smtp.send(payload, mail.envelope)
    except credentials.SmtpDeliveryError as exc:
        failure = exc.reason
    try:
        smtp.close()
    except credentials.SmtpDeliveryError as exc:
        if failure is None:
            failure = exc.reason
    if failure is not None:
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, failure), level="ERROR")
        return _delivery_failure(failure)
    append_log(ctx.log_path, exited_message(_OPERATOR, 0, detail), level="INFO")
    return OperatorOutcome("success", "completed")


def check(config: dict, _env: CheckEnv) -> str | None:
    prepared, problem = _prepared_for_check(config)
    if problem is not None:
        return f"{_OPERATOR}: {problem}"
    try:
        mail = parse_send_email(prepared)
    except EmailRejected as exc:
        return f"{_OPERATOR}: {exc.reason}"
    try:
        with get_session_factory()() as session:
            credentials.resolve_smtp_connection(session, mail.connection)
    except Exception as exc:
        reason = _connection_reason(exc)
        if reason is None:
            raise
        return f"{_OPERATOR}: {reason}"
    return None


def _prepared_for_check(config: Mapping[str, object]) -> tuple[dict, str | None]:
    """Replace templated address fields with static, checkable placeholders.

    Dry-run runs before any per-run template render, so a valid recipient such
    as ``ops-{{ ds_nodash }}@example.com`` would otherwise look like a broken
    literal address. Dynamic placeholders that can render to a whole mailbox
    (``var.*``, ``input.*``, ``xcom.*``) defer the strict address check only for
    the mailbox they occupy; literal recipients and malformed syntax around
    them are still checked.
    """
    prepared = dict(config)
    for key in ("to", "cc", "bcc"):
        value = config.get(key)
        if not isinstance(value, str):
            continue
        text, problem = _synthetic_addresses(value)
        if problem is not None:
            return prepared, problem
        prepared[key] = text
    return prepared, None


def _without_placeholders(text: str) -> str:
    spans = placeholder_spans(text)
    pieces: list[str] = []
    cursor = 0
    for span in spans:
        pieces.append(text[cursor : span.start])
        cursor = span.end
    pieces.append(text[cursor:])
    return "".join(pieces)


def _synthetic_addresses(value: str) -> tuple[str, str | None]:
    if any(ord(char) < 32 or ord(char) == 127 for char in value):
        return "", "address must not contain control characters"
    try:
        tokens = split_address_list(value)
    except MailboxInvalid as exc:
        return "", exc.reason
    resolved: list[str] = []
    for token in tokens:
        text = token.strip()
        if text == "":
            continue
        mailbox = text
        if "<" in text or ">" in text:
            if text.count("<") != 1 or text.count(">") != 1:
                return "", "address is invalid"
            start = text.find("<")
            end = text.find(">", start + 1)
            if start < 0 or end < start or text[end + 1 :].strip():
                return "", "address is invalid"
            mailbox = text[start + 1 : end].strip()
        if mailbox == "":
            return "", "address is invalid"
        leftover = _without_placeholders(text)
        if "{{" in leftover or "}}" in leftover:
            return "", "address is invalid"
        spans = placeholder_spans(mailbox)
        if not spans:
            resolved.append(mailbox)
            continue
        pieces: list[str] = []
        cursor = 0
        for span in spans:
            pieces.append(mailbox[cursor : span.start])
            cursor = span.end
        pieces.append(mailbox[cursor:])
        literal = "".join(pieces)
        dynamic = [
            _dynamic_address_placeholder(mailbox[span.start : span.end])
            for span in spans
        ]
        if literal == "" and all(dynamic):
            # The whole mailbox comes from a run-time value; only its presence
            # was validated (check_templates already checked the reference).
            resolved.append("placeholder@example.invalid")
            continue
        if any(dynamic) and "@" not in literal:
            # A dynamic placeholder can supply the ``@domain`` part at run
            # time, as in ``prefix-{{ var.alert_to }}``. Keep every literal
            # character in place so invalid spacing or extra syntax still
            # fails the strict address check below.
            substituted: list[str] = []
            supplied = False
            for index, piece in enumerate(pieces):
                substituted.append(piece)
                if index >= len(spans):
                    continue
                if dynamic[index] and not supplied:
                    substituted.append("placeholder@example.invalid")
                    supplied = True
                else:
                    substituted.append("x")
            resolved.append("".join(substituted))
            continue
        # Keep the surrounding literal text checkable: each placeholder that
        # stays inside an address contributes a safe token instead of spaces.
        resolved.append("x".join(pieces))
    return ", ".join(resolved), None


def _dynamic_address_placeholder(placeholder: str) -> bool:
    inner = placeholder[2:-2].strip()
    return inner.startswith(("var.", "input.", "xcom."))


def _connection_reason(exc: Exception) -> str | None:
    if isinstance(exc, credentials.SmtpConnectionNotFound):
        return "smtp connection not found"
    if isinstance(exc, credentials.SmtpAuthIncomplete):
        return "username requires a password"
    if isinstance(exc, credentials.SmtpHostInvalid):
        return exc.reason
    if isinstance(exc, credentials.MailboxInvalid):
        return exc.reason
    if isinstance(exc, credentials.CredentialError):
        return "credential decrypt failed"
    if isinstance(exc, credentials.SmtpDeliveryError):
        return exc.reason
    return None


def _delivery_failure(reason: str) -> OperatorOutcome:
    """A failed delivery. A network timeout is deterministic, not retried."""
    return OperatorOutcome("failed", reason, retryable=not _is_timeout(reason))


def _is_timeout(reason: str) -> bool:
    text = " ".join(reason.strip().lower().split())
    return text == "timeout" or "timed out" in text


def _files(ctx: AttemptCtx, relative_paths: tuple[str, ...]) -> tuple[tuple[str, bytes], ...]:
    root = run_directory(ctx.dag_id, ctx.run_id)
    loaded: list[tuple[str, bytes]] = []
    for relative in relative_paths:
        path = resolve_run_file(root, relative, must_exist=True)
        try:
            payload = path.read_bytes()
        except OSError:
            raise RunFileError("file is missing") from None
        loaded.append((path.name, payload))
    return tuple(loaded)


def _message_bytes(
    mail: OutgoingMail,
    *,
    sender: str,
    files: tuple[tuple[str, bytes], ...],
) -> bytes:
    alternative = MIMEMultipart("alternative")
    alternative.attach(MIMEText(html_to_text(mail.html), "plain", "utf-8"))
    alternative.attach(MIMEText(mail.html, "html", "utf-8"))
    if files:
        root = MIMEMultipart("mixed")
        root.attach(alternative)
        for name, payload in files:
            part = MIMEApplication(payload)
            part.add_header("Content-Disposition", "attachment", filename=name)
            root.attach(part)
    else:
        root = alternative
    root["From"] = sender
    root["To"] = ", ".join(mail.to)
    if mail.cc:
        root["Cc"] = ", ".join(mail.cc)
    root["Subject"] = mail.subject
    return root.as_bytes(policy=policy.SMTP)


def build_message_bytes(
    mail: OutgoingMail,
    *,
    sender: str,
    files: tuple[tuple[str, bytes], ...] = (),
) -> bytes:
    """Public wrapper used by the connection broker's SMTP hook."""
    return _message_bytes(mail, sender=sender, files=files)


def _connection(value: object) -> str:
    if isinstance(value, bool) or not isinstance(value, (str, int)) or str(value).strip() == "":
        raise EmailRejected("smtp connection is required")
    return str(value)


def _addresses(config: Mapping[str, object], key: str) -> list[str]:
    if key not in config or config[key] is None:
        return []
    value = config[key]
    if not isinstance(value, str):
        raise EmailRejected("address is invalid")
    try:
        return parse_address_list(value)
    except MailboxInvalid as exc:
        raise EmailRejected(exc.reason) from None


def _subject(value: object) -> str:
    if value is None:
        return ""
    if not isinstance(value, str) or "\r" in value or "\n" in value:
        raise EmailRejected("subject is invalid")
    return value


def _body(value: object) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise EmailRejected("body is invalid")
    return value


def _attachment_paths(value: object) -> tuple[str, ...]:
    if value is None:
        return ()
    if not isinstance(value, str):
        raise EmailRejected("attachments are invalid")
    return tuple(line.strip() for line in value.splitlines() if line.strip())


class _HtmlText(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._parts: list[str] = []
        self._skip = 0
        self._anchor: list[str] | None = None
        self._href = ""

    def text(self) -> str:
        return "".join(self._parts)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self._start(tag, attrs)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self._start(tag, attrs)

    def handle_endtag(self, tag: str) -> None:
        name = tag.lower()
        if name in _SKIPPED:
            if self._skip:
                self._skip -= 1
            return
        if self._skip or name != "a" or self._anchor is None:
            return
        visible = "".join(self._anchor)
        href = self._href.strip()
        if href and href not in visible:
            visible = f"{visible} ({href})"
        self._anchor = None
        self._href = ""
        self._parts.append(visible)

    def handle_data(self, data: str) -> None:
        if self._skip:
            return
        self._write(data)

    def _start(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        name = tag.lower()
        if name in _SKIPPED:
            self._skip += 1
            return
        if self._skip:
            return
        if name in _BLOCKS and self._anchor is None:
            self._break()
        if name == "br":
            self._write("\n")
        if name == "a" and self._anchor is None:
            self._anchor = []
            self._href = ""
            for key, val in attrs:
                if key.lower() == "href" and val:
                    self._href = val

    def _write(self, text: str) -> None:
        if self._anchor is not None:
            self._anchor.append(text)
            return
        self._parts.append(text)

    def _break(self) -> None:
        current = "".join(self._parts)
        if current.strip() == "":
            self._parts = []
            return
        self._parts = [current.rstrip("\n") + "\n\n"]
