"""JSON-ready run and audit payloads."""

from __future__ import annotations

from datetime import datetime

from app.models.attempt import Attempt
from app.models.audit import Audit
from app.models.data_source import DataSource
from app.models.run import Run
from app.services.lifecycle import status_value


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.isoformat()


def attempt_payload(attempt: Attempt) -> dict:
    return {
        "id": attempt.id,
        "run_id": attempt.run_id,
        "node_id": attempt.node_id,
        "attempt_number": attempt.attempt_number,
        "status": status_value(attempt.status),
        "read_only": bool(attempt.read_only),
        "log_path": attempt.log_path,
    }


def run_payload(run: Run, attempts: list[Attempt]) -> dict:
    return {
        "id": run.id,
        "dag_id": run.dag_id,
        "dag_version_id": run.dag_version_id,
        "status": status_value(run.status),
        "triggered_by": run.triggered_by,
        "created_at": _iso(run.created_at),
        "started_at": _iso(run.started_at),
        "finished_at": _iso(run.finished_at),
        "attempts": [attempt_payload(attempt) for attempt in attempts],
    }


def data_source_payload(row: DataSource) -> dict:
    """Public fields only. Ciphertext and plaintext passwords stay out."""
    return {
        "id": row.id,
        "name": row.name,
        "jdbc_url": row.jdbc_url,
        "driver": row.driver,
        "username": row.username,
        "has_password": bool(row.password_ciphertext),
    }


def audit_payload(row: Audit) -> dict:
    return {
        "id": row.id,
        "actor": row.actor,
        "action": row.action,
        "resource_type": row.resource_type,
        "resource_id": row.resource_id,
        "detail": row.detail,
        "created_at": _iso(row.created_at),
    }
