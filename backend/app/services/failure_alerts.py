"""Per-task failure alerts: validation, live test sends, and worker dispatch.

Alerts are configured on a task (never wired as DAG nodes). Channel
connections are resolved at send time through the existing credential helpers,
so passwords and tokens never enter the API payload, alert body, or audit log.
A failed run only notifies when it is a formal run, the task has alerts
enabled, and at least one channel is enabled. Dispatching is best-effort and
never raises into the worker loop or changes run status.
"""

from __future__ import annotations

import io
import json
import logging
import threading
import time
from collections.abc import Callable
from datetime import datetime, timezone
from email import policy
from email.message import EmailMessage
from typing import Any
from urllib.parse import urlsplit

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.dag import Dag
from app.models.http_connection import HttpConnection
from app.models.run import Run, RunStatus
from app.models.smtp_connection import SmtpConnection
from app.services import credentials
from app.services.access import visible_connection_team_ids
from app.services.audit_log import (
    ALERT_FAILED,
    ALERT_SENT,
    FAILURE_ALERTS_UPDATED,
    append_audit,
)
from app.services.http_call import HttpCallError
from app.services.http_url import HttpUrlError, join_base
from app.services.lifecycle import as_attempt_status, as_status
from app.services.logs import bounded_error_summary
from app.services.mail_address import MailboxInvalid, parse_address_list
from app.services.rbac import Actor

logger = logging.getLogger("task_orchestrator.failure_alerts")

ALERT_TIMEOUT_SECONDS = 10.0
MAX_EMAIL_RECIPIENTS = 100
MAX_WEBHOOK_PATH_LENGTH = 1024
# Optional duration SLA warning threshold bounds, in seconds.
SLA_MIN_SECONDS = 60
SLA_MAX_SECONDS = 604800

ALERT_FIELDS = (
    "alert_on_failure",
    "smtp_connection_id",
    "email_enabled",
    "email_to",
    "email_cc",
    "email_bcc",
    "http_connection_id",
    "webhook_enabled",
    "webhook_path",
    "sla_seconds",
)


class FailureAlertError(Exception):
    """A domain refusal that maps directly to an HTTP status and detail."""

    def __init__(self, status_code: int, detail: str) -> None:
        self.status_code = status_code
        self.detail = detail
        super().__init__(detail)


class _NeverCancelled:
    cancelled = False


class _DiscardSink:
    """Consume a webhook response without keeping its body in memory."""

    def __init__(self) -> None:
        self.size = 0

    def write(self, data: bytes) -> int:
        self.size += len(data)
        return len(data)


def default_alert_config() -> dict[str, Any]:
    return {
        "email_enabled": False,
        "email_to": [],
        "email_cc": [],
        "email_bcc": [],
        "webhook_enabled": False,
        "webhook_path": "",
    }


def _clean_string_list(value: object) -> list[str]:
    if not isinstance(value, list):
        return []
    return [item.strip() for item in value if isinstance(item, str) and item.strip()]


def read_alert_config(raw: object) -> dict[str, Any]:
    """Defensive read of the stored JSON column; malformed data stays disabled."""
    config = default_alert_config()
    if not isinstance(raw, dict):
        return config
    config["email_enabled"] = raw.get("email_enabled") is True
    config["webhook_enabled"] = raw.get("webhook_enabled") is True
    for key in ("email_to", "email_cc", "email_bcc"):
        config[key] = _clean_string_list(raw.get(key))
    path = raw.get("webhook_path")
    config["webhook_path"] = path.strip() if isinstance(path, str) else ""
    return config


def build_failure_alerts_payload(
    *,
    alert_on_failure: bool,
    smtp_connection_id: int | None,
    http_connection_id: int | None,
    config: dict[str, Any],
    sla_seconds: int | None = None,
) -> dict[str, Any]:
    return {
        "alert_on_failure": bool(alert_on_failure),
        "smtp_connection_id": smtp_connection_id,
        "email_enabled": bool(config["email_enabled"]),
        "email_to": list(config["email_to"]),
        "email_cc": list(config["email_cc"]),
        "email_bcc": list(config["email_bcc"]),
        "http_connection_id": http_connection_id,
        "webhook_enabled": bool(config["webhook_enabled"]),
        "webhook_path": str(config["webhook_path"]),
        "sla_seconds": sla_seconds,
        "alert_smtp_connection_id": smtp_connection_id,
        "alert_http_connection_id": http_connection_id,
        "alert_config": {
            "email_enabled": bool(config["email_enabled"]),
            "email_to": list(config["email_to"]),
            "email_cc": list(config["email_cc"]),
            "email_bcc": list(config["email_bcc"]),
            "webhook_enabled": bool(config["webhook_enabled"]),
            "webhook_path": str(config["webhook_path"]),
        },
    }


def failure_alerts_payload(dag: Dag) -> dict[str, Any]:
    return build_failure_alerts_payload(
        alert_on_failure=bool(dag.alert_on_failure),
        smtp_connection_id=dag.alert_smtp_connection_id,
        http_connection_id=dag.alert_http_connection_id,
        config=read_alert_config(dag.alert_config),
        sla_seconds=dag.sla_seconds,
    )


def normalize_sla_seconds(value: object) -> int | None:
    """Validate the optional duration SLA warning threshold in seconds."""
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int):
        raise FailureAlertError(
            422, "sla_seconds must be an integer number of seconds or null"
        )
    if value < SLA_MIN_SECONDS:
        raise FailureAlertError(
            422, f"sla_seconds must be at least {SLA_MIN_SECONDS} seconds"
        )
    if value > SLA_MAX_SECONDS:
        raise FailureAlertError(
            422, f"sla_seconds must be at most {SLA_MAX_SECONDS} seconds"
        )
    return value


def normalize_email_addresses(value: object, field: str) -> list[str]:
    """Strictly validate one To/Cc/Bcc field through ``mail_address.py``."""
    if value is None:
        return []
    if isinstance(value, str):
        raw_items = [value]
    elif isinstance(value, (list, tuple)):
        raw_items = []
        for item in value:
            if not isinstance(item, str):
                raise FailureAlertError(422, f"{field} must contain valid email addresses")
            raw_items.append(item)
    else:
        raise FailureAlertError(422, f"{field} must be a list of email addresses")

    addresses: list[str] = []
    try:
        for item in raw_items:
            addresses.extend(parse_address_list(item))
    except MailboxInvalid as exc:
        raise FailureAlertError(422, f"{field}: {exc.reason}") from None
    if len(addresses) > MAX_EMAIL_RECIPIENTS:
        raise FailureAlertError(
            422, f"{field} may contain at most {MAX_EMAIL_RECIPIENTS} addresses"
        )
    # Keep the first occurrence so an address repeated in To/Cc is not mailed twice.
    return list(dict.fromkeys(addresses))


def normalize_webhook_path(value: object) -> str:
    """Allow an empty value or a relative path, never a host override."""
    if value is None:
        return ""
    if not isinstance(value, str):
        raise FailureAlertError(422, "webhook_path must be a string")
    path = value.strip()
    if path == "":
        return ""
    if len(path) > MAX_WEBHOOK_PATH_LENGTH:
        raise FailureAlertError(422, "webhook_path is too long")
    if any(ord(char) < 32 or ord(char) == 127 or char.isspace() for char in path):
        raise FailureAlertError(422, "webhook_path must not contain whitespace or control characters")
    if "\\" in path or path.startswith("//"):
        raise FailureAlertError(422, "webhook_path must be a relative path")
    try:
        parsed = urlsplit(path)
    except ValueError:
        raise FailureAlertError(422, "webhook_path must be a relative path") from None
    if parsed.scheme or parsed.netloc:
        raise FailureAlertError(422, "webhook_path must be a relative path")
    if parsed.path == "":
        raise FailureAlertError(422, "webhook_path must be a relative path")
    try:
        join_base("https://alert.invalid/", path, auth=True)
    except HttpUrlError:
        raise FailureAlertError(422, "webhook_path must be a relative path") from None
    return path


def _visible_alert_connection(
    session: Session,
    actor: Actor,
    *,
    kind: str,
    connection_id: int | None,
) -> int | None:
    if connection_id is None:
        return None
    if kind == "smtp":
        model = SmtpConnection
        label = "smtp connection"
    else:
        model = HttpConnection
        label = "http connection"
    row = session.get(model, connection_id)
    allowed = visible_connection_team_ids(session, actor)
    team_id = getattr(row, "team_id", None) if row is not None else None
    # Missing and out-of-scope bindings look identical: no existence or name leak.
    if row is None or (allowed is not None and team_id is not None and team_id not in allowed):
        raise FailureAlertError(404, f"{label} not found")
    return int(getattr(row, "id"))


def validate_failure_alert_settings(
    session: Session,
    actor: Actor,
    *,
    alert_on_failure: bool,
    email_enabled: bool,
    email_to: object,
    email_cc: object,
    email_bcc: object,
    webhook_enabled: bool,
    webhook_path: object,
    smtp_connection_id: int | None,
    http_connection_id: int | None,
    sla_seconds: object = None,
) -> tuple[dict[str, Any], int | None, int | None, int | None]:
    """Validate every alert field and Team Scope binding before a write/test."""
    smtp_id = _visible_alert_connection(
        session, actor, kind="smtp", connection_id=smtp_connection_id
    )
    http_id = _visible_alert_connection(
        session, actor, kind="http", connection_id=http_connection_id
    )
    to = normalize_email_addresses(email_to, "email_to")
    cc = normalize_email_addresses(email_cc, "email_cc")
    bcc = normalize_email_addresses(email_bcc, "email_bcc")
    path = normalize_webhook_path(webhook_path)
    sla = normalize_sla_seconds(sla_seconds)

    if email_enabled:
        if smtp_id is None:
            raise FailureAlertError(
                422, "smtp_connection_id is required when email alerts are enabled"
            )
        if not to:
            raise FailureAlertError(
                422, "email_to is required when email alerts are enabled"
            )
    if webhook_enabled and http_id is None:
        raise FailureAlertError(
            422, "http_connection_id is required when webhook alerts are enabled"
        )
    if alert_on_failure and not email_enabled and not webhook_enabled:
        raise FailureAlertError(
            422, "enable email or webhook alerts when failure alerts are enabled"
        )
    if sla is not None and not email_enabled and not webhook_enabled:
        raise FailureAlertError(
            422, "enable email or webhook alerts when an SLA warning threshold is set"
        )

    config = {
        "email_enabled": bool(email_enabled),
        "email_to": to,
        "email_cc": cc,
        "email_bcc": bcc,
        "webhook_enabled": bool(webhook_enabled),
        "webhook_path": path,
    }
    return config, smtp_id, http_id, sla


def update_failure_alerts(
    session: Session,
    actor: Actor,
    dag: Dag,
    *,
    alert_on_failure: bool,
    email_enabled: bool,
    email_to: object,
    email_cc: object,
    email_bcc: object,
    webhook_enabled: bool,
    webhook_path: object,
    smtp_connection_id: int | None,
    http_connection_id: int | None,
    sla_seconds: object = None,
) -> dict[str, Any]:
    config, smtp_id, http_id, sla = validate_failure_alert_settings(
        session,
        actor,
        alert_on_failure=alert_on_failure,
        email_enabled=email_enabled,
        email_to=email_to,
        email_cc=email_cc,
        email_bcc=email_bcc,
        webhook_enabled=webhook_enabled,
        webhook_path=webhook_path,
        smtp_connection_id=smtp_connection_id,
        http_connection_id=http_connection_id,
        sla_seconds=sla_seconds,
    )
    previous = failure_alerts_payload(dag)
    dag.alert_on_failure = bool(alert_on_failure)
    dag.alert_smtp_connection_id = smtp_id
    dag.alert_http_connection_id = http_id
    dag.alert_config = config
    dag.sla_seconds = sla
    payload = failure_alerts_payload(dag)
    changed_fields = [key for key in ALERT_FIELDS if previous.get(key) != payload.get(key)]
    append_audit(
        session,
        actor=actor.username,
        action=FAILURE_ALERTS_UPDATED,
        resource_type="dag",
        resource_id=str(dag.id),
        detail={
            "alert_on_failure": payload["alert_on_failure"],
            "email_enabled": payload["email_enabled"],
            "webhook_enabled": payload["webhook_enabled"],
            "smtp_connection_id": payload["smtp_connection_id"],
            "http_connection_id": payload["http_connection_id"],
            "webhook_path": payload["webhook_path"],
            "sla_seconds": payload["sla_seconds"],
            "recipient_counts": {
                "to": len(payload["email_to"]),
                "cc": len(payload["email_cc"]),
                "bcc": len(payload["email_bcc"]),
            },
            "changed_fields": changed_fields,
        },
    )
    session.flush()
    return payload


def webhook_url(base_url: str, path: str) -> str:
    """Resolve an alert webhook path against the connection base URL.

    A leading slash is accepted but treated as relative to the base path so
    ``base/api`` + ``/hooks/taskops`` and ``hooks/taskops`` both append under
    ``/api`` consistently.
    """
    normalized_path = normalize_webhook_path(path)
    if normalized_path == "":
        return base_url
    return join_base(base_url, normalized_path.lstrip("/"), auth=True)


def _alert_channel_active(dag: Dag, *, kind: str) -> bool:
    """True when this task can actually deliver through the given connection kind."""
    if not (bool(dag.alert_on_failure) or dag.sla_seconds is not None):
        return False
    config = read_alert_config(dag.alert_config)
    if kind == "smtp_connection":
        return bool(config["email_enabled"])
    if kind == "http_connection":
        return bool(config["webhook_enabled"])
    return False


def alert_referencing_tasks(
    session: Session, *, kind: str, row_id: int
) -> list[dict[str, int | str]]:
    """Tasks whose active failure alerts or SLA warnings use this connection."""
    if kind == "smtp_connection":
        column = Dag.alert_smtp_connection_id
    elif kind == "http_connection":
        column = Dag.alert_http_connection_id
    else:
        return []
    rows = session.scalars(
        select(Dag).where(column == row_id).order_by(Dag.id.asc())
    ).all()
    return [
        {"id": dag.id, "name": dag.name}
        for dag in rows
        if _alert_channel_active(dag, kind=kind)
    ]


def clear_unbound_alert_references(
    session: Session, *, kind: str, row_id: int
) -> int:
    """Drop retained connection IDs from tasks where the alert channel is inactive.

    Tasks can keep ``alert_smtp_connection_id`` / ``alert_http_connection_id``
    while failure alerts are off or the channel is disabled. Those references
    are unbound, so deleting the connection clears them instead of blocking
    the delete with a misleading 409.
    """
    if kind == "smtp_connection":
        attr = "alert_smtp_connection_id"
        column = Dag.alert_smtp_connection_id
    elif kind == "http_connection":
        attr = "alert_http_connection_id"
        column = Dag.alert_http_connection_id
    else:
        return 0
    rows = session.scalars(select(Dag).where(column == row_id)).all()
    cleared = 0
    for dag in rows:
        if _alert_channel_active(dag, kind=kind):
            continue
        setattr(dag, attr, None)
        cleared += 1
    if cleared:
        session.flush()
    return cleared


def run_url_for(run_id: int) -> str | None:
    base = get_settings().public_base_url.strip().rstrip("/")
    if not base:
        return None
    return f"{base}/runs/{run_id}"


def _iso_utc(value: datetime | None) -> str:
    moment = value or datetime.now(timezone.utc).replace(tzinfo=None)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    else:
        moment = moment.astimezone(timezone.utc)
    return moment.replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _delivery_error(exc: BaseException) -> str:
    if isinstance(exc, FailureAlertError):
        return bounded_error_summary(exc.detail, max_chars=240) or "delivery failed"
    if isinstance(
        exc,
        (credentials.SmtpConnectionNotFound, credentials.HttpConnectionNotFound),
    ):
        return "connection not found"
    if isinstance(
        exc, (credentials.SmtpAuthIncomplete, credentials.HttpAuthIncomplete)
    ):
        return "username requires a password"
    if isinstance(exc, (credentials.SmtpHostInvalid, credentials.HttpBaseInvalid, MailboxInvalid)):
        return bounded_error_summary(exc.reason, max_chars=240) or "delivery failed"
    if isinstance(exc, HttpUrlError):
        return bounded_error_summary(exc.reason, max_chars=240) or "delivery failed"
    if isinstance(exc, credentials.CredentialError):
        return "credential decrypt failed"
    if isinstance(exc, (credentials.SmtpDeliveryError, HttpCallError)):
        return bounded_error_summary(exc.reason, max_chars=240) or "delivery failed"
    text = str(exc).strip()
    if not text or "PRIVATE KEY" in text or "BEGIN " in text or len(text) > 480:
        return "delivery failed"
    line = text.splitlines()[0].strip()
    return bounded_error_summary(line, max_chars=240) or "delivery failed"


def _envelope(recipients: tuple[list[str], list[str], list[str]]) -> list[str]:
    to, cc, bcc = recipients
    seen: set[str] = set()
    ordered: list[str] = []
    for address in (*to, *cc, *bcc):
        if address in seen:
            continue
        seen.add(address)
        ordered.append(address)
    return ordered


def build_alert_email_bytes(
    *,
    sender: str,
    to: list[str],
    cc: list[str],
    bcc: list[str],
    subject: str,
    body: str,
) -> bytes:
    """Build a plain-text alert message. Bcc stays in the SMTP envelope only."""
    message = EmailMessage(policy=policy.SMTP)
    message["From"] = sender
    message["To"] = ", ".join(to)
    if cc:
        message["Cc"] = ", ".join(cc)
    message["Subject"] = subject
    message.set_content(body, subtype="plain", charset="utf-8")
    return message.as_bytes(policy=policy.SMTP)


def send_alert_email(
    session: Session,
    connection_id: int,
    *,
    to: list[str],
    cc: list[str],
    bcc: list[str],
    subject: str,
    body: str,
    timeout: float = ALERT_TIMEOUT_SECONDS,
) -> dict[str, Any]:
    """Deliver one alert email. Every failure becomes a per-channel error."""
    if not to:
        return {"ok": False, "error": "email recipients are not configured"}
    failure: str | None = None
    smtp = None
    try:
        sender = credentials.resolve_smtp_connection(session, connection_id)
        payload = build_alert_email_bytes(
            sender=sender,
            to=to,
            cc=cc,
            bcc=bcc,
            subject=subject,
            body=body,
        )
        smtp = credentials.open_smtp(session, connection_id, timeout=timeout)
        try:
            smtp.send(payload, _envelope((to, cc, bcc)))
        except Exception as exc:
            failure = _delivery_error(exc)
    except Exception as exc:
        failure = _delivery_error(exc)
    finally:
        if smtp is not None:
            try:
                smtp.close()
            except Exception as exc:
                if failure is None:
                    failure = _delivery_error(exc)
    return {"ok": failure is None, "error": failure}


def send_alert_webhook(
    session: Session,
    connection_id: int,
    *,
    path: str,
    payload: dict[str, Any],
    timeout: float = ALERT_TIMEOUT_SECONDS,
) -> dict[str, Any]:
    """POST one JSON webhook. Paths stay on the connection's base origin."""
    failure: str | None = None
    status_code: int | None = None
    call = None
    try:
        call = credentials.open_http(session, connection_id)
        url = webhook_url(call.base_url, path)
        raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        exchange = call.perform(
            method="POST",
            url=url,
            headers=(
                ("Content-Type", "application/json"),
                ("Accept", "application/json"),
            ),
            body=io.BytesIO(raw),
            timeout_seconds=timeout,
            sink=_DiscardSink(),
            cancel=_NeverCancelled(),
        )
        status_code = int(exchange.status_code)
        if not 200 <= status_code < 300:
            failure = f"unexpected status {status_code}"
    except Exception as exc:
        failure = _delivery_error(exc)
    finally:
        if call is not None:
            try:
                call.close()
            except Exception:
                pass
    return {"ok": failure is None, "error": failure}


def _run_channel_job(job: Callable[[Session], dict[str, Any]]) -> dict[str, Any]:
    try:
        with get_session_factory()() as session:
            return job(session)
    except Exception as exc:
        return {"ok": False, "error": _delivery_error(exc)}


def run_alert_channels(
    *,
    email_enabled: bool,
    email_connection_id: int | None,
    email_to: list[str],
    email_cc: list[str],
    email_bcc: list[str],
    email_subject: str,
    email_body: str,
    webhook_enabled: bool,
    http_connection_id: int | None,
    webhook_path: str,
    webhook_payload: dict[str, Any],
) -> dict[str, dict[str, Any]]:
    """Run every enabled channel in parallel, each capped at 10 seconds."""
    results: dict[str, dict[str, Any]] = {
        "email": {"ok": False, "error": "email alerts are not enabled", "enabled": False},
        "webhook": {
            "ok": False,
            "error": "webhook alerts are not enabled",
            "enabled": False,
        },
    }
    jobs: dict[str, Callable[[], dict[str, Any]]] = {}

    if email_enabled:
        results["email"] = {"ok": False, "error": "email alerts are not enabled", "enabled": True}

        def email_job() -> dict[str, Any]:
            if email_connection_id is None:
                return {"ok": False, "error": "smtp connection is not configured"}
            return _run_channel_job(
                lambda session: send_alert_email(
                    session,
                    email_connection_id,
                    to=email_to,
                    cc=email_cc,
                    bcc=email_bcc,
                    subject=email_subject,
                    body=email_body,
                )
            )

        jobs["email"] = email_job

    if webhook_enabled:
        results["webhook"] = {"ok": False, "error": "webhook alerts are not enabled", "enabled": True}

        def webhook_job() -> dict[str, Any]:
            if http_connection_id is None:
                return {"ok": False, "error": "http connection is not configured"}
            return _run_channel_job(
                lambda session: send_alert_webhook(
                    session,
                    http_connection_id,
                    path=webhook_path,
                    payload=webhook_payload,
                )
            )

        jobs["webhook"] = webhook_job

    if jobs:
        outcomes: dict[str, dict[str, Any]] = {}

        def runner(name: str, job: Callable[[], dict[str, Any]]) -> None:
            try:
                outcome = job()
                if not isinstance(outcome, dict):
                    outcome = {"ok": False, "error": "delivery failed"}
            except Exception as exc:
                outcome = {"ok": False, "error": _delivery_error(exc)}
            outcomes[name] = outcome

        threads: dict[str, threading.Thread] = {}
        for name, job in jobs.items():
            thread = threading.Thread(
                target=runner,
                args=(name, job),
                name=f"taskops-alert-{name}",
                daemon=True,
            )
            threads[name] = thread
            thread.start()
        deadline = time.monotonic() + ALERT_TIMEOUT_SECONDS
        for name, thread in threads.items():
            thread.join(max(0.0, deadline - time.monotonic()))
            if thread.is_alive():
                results[name] = {
                    "ok": False,
                    "error": "alert delivery timed out",
                    "enabled": True,
                }
                continue
            outcome = outcomes.get(name, {"ok": False, "error": "delivery failed"})
            results[name] = {
                "ok": bool(outcome.get("ok")),
                "error": outcome.get("error"),
                "enabled": True,
            }
    return results


def send_test_alert(
    dag: Dag,
    *,
    email_enabled: bool,
    email_to: list[str],
    email_cc: list[str],
    email_bcc: list[str],
    smtp_connection_id: int | None,
    webhook_enabled: bool,
    webhook_path: str,
    http_connection_id: int | None,
) -> dict[str, dict[str, Any]]:
    sent_at = _iso_utc(None)
    task_name = " ".join(str(dag.name).split())
    subject = f'[TaskOps Alert] Test alert for Task "{task_name}"'
    body = "\n".join(
        [
            "This is a test alert from TaskOps.",
            "",
            f"Task: {dag.name}",
            f"Task ID: {dag.id}",
            f"Sent at: {sent_at}",
            "",
        ]
    )
    payload = {
        "event": "test_alert",
        "task_id": dag.id,
        "task_name": dag.name,
        "message": "TaskOps test alert",
        "sent_at": sent_at,
    }
    return run_alert_channels(
        email_enabled=email_enabled,
        email_connection_id=smtp_connection_id,
        email_to=email_to,
        email_cc=email_cc,
        email_bcc=email_bcc,
        email_subject=subject,
        email_body=body,
        webhook_enabled=webhook_enabled,
        http_connection_id=http_connection_id,
        webhook_path=webhook_path,
        webhook_payload=payload,
    )


def _trigger_type(run: Run) -> str:
    if bool(run.scheduled):
        return "scheduled"
    if isinstance(run.triggered_by, str) and run.triggered_by.startswith("service:"):
        return "api"
    return "manual"


def _failed_details(
    session: Session, run_id: int, fallback_error: str | None
) -> tuple[list[str], str]:
    attempts = session.scalars(
        select(Attempt)
        .where(Attempt.run_id == run_id, Attempt.read_only.is_(False))
        .order_by(Attempt.id.asc())
    ).all()
    current: dict[str, tuple[tuple[int, int, int], Attempt]] = {}
    for attempt in attempts:
        if attempt.node_id is None:
            continue
        key = (int(attempt.attempt_number or 0), int(attempt.retry_index or 0), int(attempt.id))
        previous = current.get(attempt.node_id)
        if previous is None or key > previous[0]:
            current[attempt.node_id] = (key, attempt)
    failed: list[tuple[str, Attempt]] = []
    for node_id, (_key, attempt) in current.items():
        if as_attempt_status(attempt.status) is AttemptStatus.FAILED:
            failed.append((node_id, attempt))
    failed.sort(key=lambda item: item[0])
    failed_nodes = [node_id for node_id, _attempt in failed]
    pieces = [
        f"{node_id}: {attempt.error_summary}"
        for node_id, attempt in failed
        if attempt.error_summary
    ]
    summary = bounded_error_summary(
        "; ".join(pieces) or None,
        fallback_error or "failed",
        max_chars=240,
    )
    return failed_nodes, summary or "failed"


def _write_alert_audit(run_id: int, action: str, detail: dict[str, Any]) -> None:
    try:
        with get_session_factory()() as session:
            append_audit(
                session,
                actor="worker",
                action=action,
                resource_type="run",
                resource_id=str(run_id),
                detail=detail,
            )
            session.commit()
    except Exception:
        logger.exception("could not write failure alert audit for run %s", run_id)


def _dispatch(run_id: int, fallback_error: str | None) -> None:
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        if run is None or as_status(run.status) is not RunStatus.FAILED:
            return
        # Only formal runs alert. Debug, try-run, and dry-run never do.
        if run.kind != "formal":
            return
        dag = session.get(Dag, run.dag_id)
        if dag is None or not bool(dag.alert_on_failure):
            return
        config = read_alert_config(dag.alert_config)
        email_enabled = bool(config["email_enabled"])
        webhook_enabled = bool(config["webhook_enabled"])
        email_to = list(config["email_to"])
        email_cc = list(config["email_cc"])
        email_bcc = list(config["email_bcc"])
        webhook_path = str(config["webhook_path"])
        smtp_connection_id = dag.alert_smtp_connection_id
        http_connection_id = dag.alert_http_connection_id
        failed_nodes, error_summary = _failed_details(session, run_id, fallback_error)
        trigger_type = _trigger_type(run)
        failed_at = _iso_utc(run.finished_at)
        run_url = run_url_for(run_id)
        task_id = dag.id
        task_name = dag.name

    task_name_header = " ".join(str(task_name).split())
    subject = f'[TaskOps Alert] Task "{task_name_header}" Run {run_id} failed'
    body_lines = [
        f"Task: {task_name}",
        f"Run ID: {run_id}",
        f"Trigger: {trigger_type}",
        f"Failed at: {failed_at}",
        f"Failed nodes: {', '.join(failed_nodes) if failed_nodes else 'none'}",
        f"Error: {error_summary}",
    ]
    if run_url:
        body_lines.append(f"Run URL: {run_url}")
    body = "\n".join(body_lines) + "\n"
    webhook_payload = {
        "event": "run_failed",
        "task_id": task_id,
        "task_name": task_name,
        "run_id": run_id,
        "status": "failed",
        "trigger_type": trigger_type,
        "failed_at": failed_at,
        "failed_nodes": failed_nodes,
        "error_summary": error_summary,
        "run_url": run_url,
    }
    results = run_alert_channels(
        email_enabled=email_enabled,
        email_connection_id=smtp_connection_id,
        email_to=email_to,
        email_cc=email_cc,
        email_bcc=email_bcc,
        email_subject=subject,
        email_body=body,
        webhook_enabled=webhook_enabled,
        http_connection_id=http_connection_id,
        webhook_path=webhook_path,
        webhook_payload=webhook_payload,
    )

    channels = [
        name
        for name, enabled in (("email", email_enabled), ("webhook", webhook_enabled))
        if enabled
    ]
    failed_channels = [
        name for name in channels if not bool(results.get(name, {}).get("ok"))
    ]
    first_error = next(
        (
            str(results[name].get("error") or "delivery failed")
            for name in failed_channels
        ),
        None,
    )
    if not channels:
        first_error = "no alert channel is enabled"
    action = ALERT_FAILED if failed_channels or not channels else ALERT_SENT
    summary_error = (
        bounded_error_summary(first_error, max_chars=240) if first_error else None
    )
    audited_results: dict[str, dict[str, Any]] = {}
    for name in channels:
        item = results.get(name, {})
        error = item.get("error")
        audited_results[name] = {
            "ok": bool(item.get("ok")),
            "error": bounded_error_summary(str(error), max_chars=240) if error else None,
        }
    _write_alert_audit(
        run_id,
        action,
        {
            "status": "failed" if action == ALERT_FAILED else "sent",
            "channels": channels,
            "failed_channels": failed_channels,
            "results": audited_results,
            "task_id": task_id,
            "run_id": run_id,
            "trigger_type": trigger_type,
            "error_summary": summary_error,
        },
    )


def dispatch_run_failure_alerts(run_id: int, *, fallback_error: str | None = None) -> None:
    """Best-effort hook called after a failed run's transaction commits.

    It never raises and never touches the run row, worker loop, or task state.
    """
    try:
        _dispatch(run_id, fallback_error)
    except Exception:
        logger.exception("failure alert dispatch failed for run %s", run_id)
