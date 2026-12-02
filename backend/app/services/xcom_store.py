"""Read and write the XCom rows that belong to one run.

``app.services.xcom`` parses and renders values; this module is the database
side. One row per (run_id, node_id, key), so a node that runs again replaces
its old keys instead of leaving stale ones behind.
"""

from __future__ import annotations

import json

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.database import immediate_transaction
from app.models.attempt import Attempt
from app.models.attempt_xcom import AttemptXcom


def store_attempt_xcom(
    *,
    run_id: int,
    node_id: str,
    attempt_id: int,
    values: dict[str, str],
    typed: dict[str, object],
) -> None:
    """Replace this node's stored XCom in one transaction.

    Deleting first is deliberate: when a re-run publishes fewer keys than the
    previous attempt, the dropped keys must not stay readable downstream.
    """
    with immediate_transaction() as tx:
        tx.session.execute(
            delete(AttemptXcom).where(
                AttemptXcom.run_id == run_id,
                AttemptXcom.node_id == node_id,
            )
        )
        for key, value in values.items():
            typed_json = (
                json.dumps(typed[key], ensure_ascii=False) if key in typed else None
            )
            tx.session.add(
                AttemptXcom(
                    run_id=run_id,
                    node_id=node_id,
                    key=key,
                    value=value,
                    typed_json=typed_json,
                    attempt_id=attempt_id,
                )
            )
        tx.commit()


def load_attempt_xcom(
    session: Session, run_id: int, attempt_id: int
) -> dict[str, object]:
    """Return only the rows this one attempt published.

    The run page lists every attempt separately, so an attempt reads its own
    rows, not the node's latest: an earlier attempt whose rows a re-run
    replaced, or a legacy run with no rows at all, reports no values.
    ``typed_json`` keeps the JSON type; a row without it falls back to the
    string form.
    """
    rows = session.scalars(
        select(AttemptXcom)
        .where(AttemptXcom.run_id == run_id, AttemptXcom.attempt_id == attempt_id)
        .order_by(AttemptXcom.id.asc())
    ).all()
    values: dict[str, object] = {}
    for row in rows:
        if row.typed_json is None:
            values[row.key] = row.value
        else:
            try:
                values[row.key] = json.loads(row.typed_json)
            except ValueError:
                values[row.key] = row.value
    return values


def load_run_xcom(
    session: Session, run_id: int
) -> tuple[dict[str, dict[str, str]], dict[str, dict[str, object]]]:
    """Return this run's latest attempt values per node.

    "Latest" is the highest attempt id for that node. Clear deletes the rows of
    the nodes it re-plans, so an unplanned upstream node keeps the values its
    last successful attempt published.
    """
    latest = (
        select(
            Attempt.node_id.label("node_id"),
            func.max(Attempt.id).label("attempt_id"),
        )
        .where(Attempt.run_id == run_id, Attempt.node_id.is_not(None))
        .group_by(Attempt.node_id)
        .subquery()
    )
    rows = session.scalars(
        select(AttemptXcom)
        .join(
            latest,
            (AttemptXcom.node_id == latest.c.node_id)
            & (AttemptXcom.attempt_id == latest.c.attempt_id),
        )
        .where(AttemptXcom.run_id == run_id)
        .order_by(AttemptXcom.id.asc())
    ).all()
    xcom: dict[str, dict[str, str]] = {}
    typed: dict[str, dict[str, object]] = {}
    for row in rows:
        xcom.setdefault(row.node_id, {})[row.key] = row.value
        if row.typed_json is None:
            typed_value: object = row.value
        else:
            try:
                typed_value = json.loads(row.typed_json)
            except ValueError:
                typed_value = row.value
        typed.setdefault(row.node_id, {})[row.key] = typed_value
    return xcom, typed
