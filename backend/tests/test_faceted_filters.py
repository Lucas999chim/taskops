"""Multi-value faceted filters for audits, runs and node runs."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import select

from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.audit import Audit
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from tests.rbac_helpers import create_local_user, login


def _publish(client, name: str, nodes: list[dict] | None = None) -> tuple[int, int]:
    created = client.post("/dags", json={"name": name, "concurrency": 4})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    definition = {
        "nodes": nodes
        or [
            {
                "id": "extract",
                "display_name": "Extract",
                "operator": "bash",
                "config": {"command": "true"},
            }
        ],
        "edges": [],
    }
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id, int(version.json()["id"])


def _seed_run(
    dag_id: int,
    version_id: int,
    *,
    status: RunStatus,
    scheduled: bool,
    started_at: datetime,
    nodes: list[tuple[str, str, str]],
) -> int:
    with get_session_factory()() as session:
        run = Run(
            dag_id=dag_id,
            dag_version_id=version_id,
            status=status,
            scheduled=scheduled,
            triggered_by="scheduler" if scheduled else "local-admin",
            created_at=started_at,
            started_at=started_at,
            finished_at=started_at + timedelta(minutes=1)
            if status != RunStatus.RUNNING
            else None,
            node_mode=True,
        )
        session.add(run)
        session.flush()
        for index, (node_id, operator, attempt_status) in enumerate(nodes):
            # The node metadata comes from the published definition; the
            # operator column records what the snapshot would resolve to.
            session.add(
                Attempt(
                    run_id=run.id,
                    node_id=node_id,
                    attempt_number=1,
                    retry_index=0,
                    status=RunStatus(attempt_status),
                    read_only=False,
                    created_at=started_at + timedelta(seconds=index),
                )
            )
            _ = operator
        session.commit()
        return run.id


def _seed_audits() -> datetime:
    base = datetime.now(timezone.utc).replace(tzinfo=None, microsecond=0) - timedelta(days=2)
    with get_session_factory()() as session:
        rows = [
            ("alice", "trigger", "run", base),
            ("alice", "cancel", "run", base + timedelta(minutes=1)),
            ("bob", "trigger", "dag", base + timedelta(minutes=2)),
            ("carol", "publish", "dag_version", base + timedelta(minutes=3)),
        ]
        for actor, action, resource_type, created_at in rows:
            session.add(
                Audit(
                    actor=actor,
                    action=action,
                    resource_type=resource_type,
                    resource_id="1",
                    detail={"tag": action},
                    created_at=created_at,
                )
            )
        session.commit()
    return base


def test_audit_multi_value_filters_and_date_range(client):
    base = _seed_audits()

    # Repeated parameters and comma-separated parameters are equivalent.
    repeated = client.get("/audits?actor=alice&actor=bob&resource_type=run")
    assert repeated.status_code == 200, repeated.text
    assert {(row["actor"], row["action"]) for row in repeated.json()["items"]} == {
        ("alice", "trigger"),
        ("alice", "cancel"),
    }
    comma = client.get("/audits?actor=alice,bob&resource_type=run,dag")
    assert comma.status_code == 200, comma.text
    assert comma.json()["total"] == 3

    # One field is OR, fields combine with AND.
    actions = client.get("/audits?action=trigger,cancel&actor=alice")
    assert {row["action"] for row in actions.json()["items"]} == {"trigger", "cancel"}
    cross = client.get("/audits?action=trigger&actor=alice&resource_type=dag")
    assert cross.json()["total"] == 0

    # Single-value calls stay compatible.
    single = client.get("/audits?actor=bob&action=trigger&resource_type=dag")
    assert [row["actor"] for row in single.json()["items"]] == ["bob"]

    # Date range plus q search.
    ranged = client.get(
        "/audits",
        params={
            "from": (base + timedelta(minutes=1, seconds=1)).isoformat() + "Z",
            "to": (base + timedelta(minutes=2, seconds=1)).isoformat() + "Z",
            "q": "trigger",
        },
    )
    assert ranged.status_code == 200, ranged.text
    assert [row["actor"] for row in ranged.json()["items"]] == ["bob"]
    reversed_range = client.get(
        "/audits", params={"from": "2025-04-01T00:00:00Z", "to": "2025-01-01T00:00:00Z"}
    )
    assert reversed_range.status_code == 422


def test_audit_facets_counts_and_auth(client):
    _seed_audits()
    facets = client.get("/audits/facets")
    assert facets.status_code == 200, facets.text
    body = facets.json()
    assert {row["value"]: row["count"] for row in body["actors"]} == {
        "alice": 2,
        "bob": 1,
        "carol": 1,
    }
    assert {row["value"]: row["count"] for row in body["actions"]} == {
        "cancel": 1,
        "publish": 1,
        "trigger": 2,
    }
    assert {row["value"]: row["count"] for row in body["resource_types"]} == {
        "dag": 1,
        "dag_version": 1,
        "run": 2,
    }

    create_local_user(client, "facet-viewer")
    headers = login(client, "facet-viewer")
    assert client.get("/audits/facets", headers=headers).status_code == 403
    # Non-admins keep their own read-only audit list.
    assert client.get("/audits", headers=headers).status_code == 200

    anonymous = {"Authorization": ""}
    assert client.get("/audits/facets", headers=anonymous).status_code == 401
    assert client.get("/audits", headers=anonymous).status_code == 401


def test_runs_multi_value_filters_and_compat(client):
    alpha, alpha_version = _publish(client, "alpha")
    beta, beta_version = _publish(client, "beta")
    gamma, gamma_version = _publish(client, "gamma")
    base = datetime(2026, 1, 1, 0, 0, 0)
    _seed_run(
        alpha,
        alpha_version,
        status=RunStatus.SUCCESS,
        scheduled=False,
        started_at=base,
        nodes=[("extract", "bash", "success")],
    )
    _seed_run(
        beta,
        beta_version,
        status=RunStatus.FAILED,
        scheduled=True,
        started_at=base + timedelta(days=10),
        nodes=[("extract", "bash", "failed")],
    )
    _seed_run(
        gamma,
        gamma_version,
        status=RunStatus.RUNNING,
        scheduled=False,
        started_at=base + timedelta(days=20),
        nodes=[("extract", "bash", "running")],
    )

    statuses = client.get("/runs?status=failed&status=running")
    assert {row["dag_id"] for row in statuses.json()["items"]} == {beta, gamma}
    comma = client.get("/runs?status=failed,running")
    assert {row["dag_id"] for row in comma.json()["items"]} == {beta, gamma}
    assert [row["dag_id"] for row in client.get("/runs?status=failed").json()["items"]] == [beta]

    by_task = client.get(f"/runs?dag_id={alpha}&dag_id={beta}")
    assert {row["dag_id"] for row in by_task.json()["items"]} == {alpha, beta}
    alias_task = client.get(f"/runs?task={alpha},{gamma}")
    assert {row["dag_id"] for row in alias_task.json()["items"]} == {alpha, gamma}

    triggers = client.get("/runs?trigger=scheduled&trigger=manual&task=" + str(beta) + "," + str(gamma))
    assert {row["dag_id"] for row in triggers.json()["items"]} == {beta, gamma}
    scheduled = client.get("/runs?trigger_type=scheduled")
    assert [row["dag_id"] for row in scheduled.json()["items"]] == [beta]

    # Cross-field AND and single-value compatibility.
    combo = client.get(f"/runs?status=failed,running&trigger=manual&dag_id={gamma}")
    assert [row["dag_id"] for row in combo.json()["items"]] == [gamma]
    single = client.get(f"/runs?dag_id={beta}&status=failed&trigger=scheduled")
    assert [row["dag_id"] for row in single.json()["items"]] == [beta]

    # Invalid statuses and the 90-day cap stay enforced.
    assert client.get("/runs?status=failed,bogus").status_code == 422
    assert client.get("/runs?trigger=scheduled,hourly").status_code == 422
    assert client.get("/runs?dag_id=nope").status_code == 422
    over = client.get(
        "/runs?started_from=2026-01-01T00:00:00Z&started_to=2026-04-02T00:00:00Z"
    )
    assert over.status_code == 422
    exact = client.get(
        "/runs?started_from=2026-01-01T00:00:00Z&started_to=2026-04-01T00:00:00Z"
    )
    assert exact.status_code == 200, exact.text


def test_node_runs_multi_value_filters_and_compat(client):
    nodes = [
        {"id": "extract", "display_name": "Extract", "operator": "bash", "config": {"command": "true"}},
        {"id": "load", "display_name": "Load", "operator": "python", "config": {"code": "print(1)"}},
    ]
    alpha, alpha_version = _publish(client, "alpha-nodes", nodes)
    beta, beta_version = _publish(client, "beta-nodes", nodes)
    gamma, gamma_version = _publish(client, "gamma-nodes", nodes)
    base = datetime(2026, 1, 1, 0, 0, 0)
    alpha_run = _seed_run(
        alpha,
        alpha_version,
        status=RunStatus.SUCCESS,
        scheduled=False,
        started_at=base,
        nodes=[("extract", "bash", "success")],
    )
    beta_run = _seed_run(
        beta,
        beta_version,
        status=RunStatus.FAILED,
        scheduled=True,
        started_at=base + timedelta(days=10),
        nodes=[("load", "python", "failed")],
    )
    gamma_run = _seed_run(
        gamma,
        gamma_version,
        status=RunStatus.RUNNING,
        scheduled=False,
        started_at=base + timedelta(days=20),
        nodes=[("load", "python", "running")],
    )

    statuses = client.get("/node-runs?status=failed&status=running")
    assert {row["run_id"] for row in statuses.json()["items"]} == {beta_run, gamma_run}
    assert {
        row["run_id"]
        for row in client.get("/node-runs?status=failed,running").json()["items"]
    } == {beta_run, gamma_run}
    single = client.get("/node-runs?status=failed")
    assert [row["run_id"] for row in single.json()["items"]] == [beta_run]

    by_task = client.get(f"/node-runs?dag_id={alpha},{beta}")
    assert {row["run_id"] for row in by_task.json()["items"]} == {alpha_run, beta_run}
    assert {
        row["run_id"]
        for row in client.get(f"/node-runs?task={alpha}&task={gamma}").json()["items"]
    } == {alpha_run, gamma_run}

    operators = client.get("/node-runs?operator=bash&operator=python&status=success")
    assert [row["run_id"] for row in operators.json()["items"]] == [alpha_run]
    alias_operator = client.get("/node-runs?operator_type=python&status=failed,running")
    assert {row["run_id"] for row in alias_operator.json()["items"]} == {beta_run, gamma_run}
    python_load = client.get("/node-runs?operator_type=python&dag_id=" + str(gamma))
    assert [row["node_id"] for row in python_load.json()["items"]] == ["load"]

    assert client.get("/node-runs?trigger=scheduled,running").status_code == 422
    scheduled = client.get("/node-runs?trigger_type=scheduled")
    assert [row["run_id"] for row in scheduled.json()["items"]] == [beta_run]
    either = client.get("/node-runs?trigger=scheduled,manual")
    assert {row["run_id"] for row in either.json()["items"]} == {
        alpha_run,
        beta_run,
        gamma_run,
    }

    assert client.get("/node-runs?status=failed,bogus").status_code == 422
    assert client.get("/node-runs?dag_id=oops").status_code == 422
    assert (
        client.get(
            "/node-runs?started_from=2026-01-01T00:00:00Z&started_to=2026-04-02T00:00:00Z"
        ).status_code
        == 422
    )
    preview = client.post(
        "/node-runs/batch-clear",
        json={
            "filter": {"statuses": ["failed", "running"], "operators": ["python"]},
            "dry_run": True,
        },
    )
    assert preview.status_code == 200, preview.text
    body = preview.json()
    # Both nodes matched; the active running run is skipped by Clear.
    assert body["selected_nodes"] == 2
    assert body["affected_runs"] == 1
    assert [row["run_id"] for row in body["skipped"]] == [gamma_run]

    # The same 90-day guard and multi filters reach the select-all batch path.
    with get_session_factory()() as session:
        version = session.scalars(
            select(DagVersion).where(DagVersion.dag_id == beta)
        ).one()
        assert version is not None
    assert (
        client.post(
            "/node-runs/batch-clear",
            json={
                "filter": {
                    "statuses": ["failed", "running"],
                    "started_from": "2026-01-01T00:00:00Z",
                    "started_to": "2026-04-02T00:00:00Z",
                },
                "dry_run": True,
            },
        ).status_code
        == 422
    )
