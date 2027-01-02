"""Node Runs explorer and batch Clear.

The explorer collapses retries and Clear generations to one row per
``(run_id, node_id)`` and applies every filter in the database. Batch Clear
groups targets by run, keeps one audit row per affected run, and skips a run
that cannot be cleared instead of failing the whole batch.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select

from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.audit import Audit
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import CLEAR_CONFIRM_TEXT, Run, RunStatus
from app.services.ldap_auth import set_directory
from app.services.logs import attempt_log_file
from app.services.node_run_explorer import NodeRunFilters, _count_sql, _list_sql
from app.services.rbac import Actor


class FakeDirectory:
    def __init__(self, users: dict[str, tuple[str, list[str]]]) -> None:
        self.users = users

    def authenticate(self, username: str, password: str) -> list[str] | None:
        row = self.users.get(username)
        if row is None or row[0] != password:
            return None
        return list(row[1])


def _login(client, username: str, password: str):
    return client.post("/auth/login", json={"username": username, "password": password})

CHAIN = {
    "nodes": [
        {"id": "start", "display_name": "Start", "operator": "start", "config": {}},
        {"id": "extract", "display_name": "Extract Data", "operator": "bash", "config": {"command": "true"}},
        {"id": "transform", "display_name": "Transform", "operator": "python", "config": {"code": "print(1)"}},
        {"id": "load", "display_name": "Load", "operator": "sql_execute", "config": {}},
    ],
    "edges": [
        {"source": "start", "target": "extract"},
        {"source": "extract", "target": "transform"},
        {"source": "transform", "target": "load"},
    ],
}


def _publish(client, name: str, definition: dict | None = None) -> tuple[int, int]:
    created = client.post("/dags", json={"name": name, "concurrency": 10})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": CHAIN if definition is None else definition},
    )
    assert version.status_code == 201, version.text
    return dag_id, version.json()["id"]


def _seed_run(
    client,
    *,
    name: str,
    attempts: list[dict],
    definition: dict | None = None,
    status: RunStatus = RunStatus.SUCCESS,
    debug: bool = False,
    dry_run: bool = False,
    scheduled: bool = False,
    triggered_by: str = "local-admin",
    base: datetime | None = None,
) -> tuple[int, int]:
    dag_id, version_id = _publish(client, name, definition)
    moment = base or datetime(2026, 1, 1, 0, 0, 0)
    with get_session_factory()() as session:
        run = Run(
            dag_id=dag_id,
            dag_version_id=version_id,
            status=status,
            debug=debug,
            dry_run=dry_run,
            scheduled=scheduled,
            triggered_by=triggered_by,
            created_at=moment,
            started_at=moment,
            finished_at=moment + timedelta(minutes=1) if status != RunStatus.RUNNING else None,
            node_mode=True,
        )
        session.add(run)
        session.flush()
        for index, spec in enumerate(attempts):
            session.add(
                Attempt(
                    run_id=run.id,
                    node_id=spec["node_id"],
                    attempt_number=spec.get("attempt_number", 1),
                    retry_index=spec.get("retry_index", 0),
                    status=RunStatus(spec.get("status", "success")),
                    read_only=spec.get("read_only", False),
                    created_at=(spec.get("created_at") or (moment + timedelta(seconds=index))),
                )
            )
        session.commit()
        return run.id, dag_id


def _attempts(node_id: str, status: str = "success", **extra) -> dict:
    return {"node_id": node_id, "status": status, **extra}


def _writable(session, run_id: int, node_id: str) -> list[Attempt]:
    return list(
        session.scalars(
            select(Attempt)
            .where(
                Attempt.run_id == run_id,
                Attempt.node_id == node_id,
                Attempt.read_only.is_(False),
            )
            .order_by(Attempt.attempt_number)
        ).all()
    )


def test_runs_structured_filters(client):
    _, alpha = _seed_run(
        client, name="alpha", attempts=[_attempts("extract")], scheduled=False
    )
    _, beta = _seed_run(
        client,
        name="beta",
        attempts=[_attempts("load", status="failed")],
        status=RunStatus.FAILED,
        scheduled=True,
    )
    _, gamma = _seed_run(
        client,
        name="gamma",
        attempts=[_attempts("load", status="running")],
        status=RunStatus.RUNNING,
        base=datetime(2026, 2, 1, 0, 0, 0),
    )

    by_dag = client.get(f"/runs?dag_id={beta}").json()
    assert [row["dag_id"] for row in by_dag["items"]] == [beta]

    by_status = client.get("/runs?status=failed").json()
    assert [row["dag_id"] for row in by_status["items"]] == [beta]

    scheduled = client.get("/runs?trigger=scheduled").json()
    assert [row["dag_id"] for row in scheduled["items"]] == [beta]
    manual = client.get("/runs?trigger=manual").json()
    assert {row["dag_id"] for row in manual["items"]} == {alpha, gamma}

    ranged = client.get(
        "/runs?started_from=2026-01-15T00:00:00Z&started_to=2026-03-01T00:00:00Z"
    ).json()
    assert [row["dag_id"] for row in ranged["items"]] == [gamma]

    assert client.get("/runs?status=bogus").status_code == 422
    assert client.get("/runs?trigger=hourly").status_code == 422

    # Custom is capped at 90 days; a from-only preset must stay inside it.
    exactly_90 = client.get(
        "/runs?started_from=2026-01-01T00:00:00Z&started_to=2026-04-01T00:00:00Z"
    )
    assert exactly_90.status_code == 200, exactly_90.text
    assert (
        client.get(
            "/runs?started_from=2026-01-01T00:00:00Z&started_to=2026-04-02T00:00:00Z"
        ).status_code
        == 422
    )
    recent = (datetime.now(timezone.utc) - timedelta(days=1)).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )
    preset = client.get(f"/runs?started_from={recent}")
    assert preset.status_code == 200, preset.text
    # A from-only window older than 90 days is an unbounded history scan.
    assert client.get("/runs?started_from=2026-01-01T00:00:00Z").status_code == 422
    assert client.get("/runs?started_to=2026-01-01T00:00:00Z").status_code == 422
    assert (
        client.get(
            "/runs?started_from=2026-04-01T00:00:00Z&started_to=2026-01-01T00:00:00Z"
        ).status_code
        == 422
    )


def _node_rows(client, query: str = "") -> list[dict]:
    response = client.get(f"/node-runs{query}")
    assert response.status_code == 200, response.text
    return response.json()["items"]


def test_node_runs_latest_attempt_per_node(client):
    run_id, _ = _seed_run(
        client,
        name="explorer",
        attempts=[
            _attempts("start"),
            _attempts("extract", status="failed"),
            _attempts("extract", status="success", retry_index=1),
            _attempts("extract", status="queued", attempt_number=2, read_only=True),
            _attempts("transform", status="failed"),
            _attempts("load", status="running"),
        ],
    )

    rows = _node_rows(client)
    assert [row["node_id"] for row in rows] == ["load", "transform", "extract", "start"]
    by_node = {row["node_id"]: row for row in rows}
    assert by_node["extract"]["attempt_no"] == 1
    assert by_node["extract"]["retry_index"] == 1
    assert by_node["extract"]["status"] == "success"
    assert by_node["extract"]["node_label"] == "Extract Data"
    assert by_node["extract"]["operator"] == "bash"
    assert by_node["transform"]["node_label"] == "Transform"
    assert by_node["transform"]["operator"] == "python"
    assert by_node["load"]["status"] == "running"
    assert by_node["load"]["run_id"] == run_id
    assert all("attempts" not in row for row in rows)


def test_node_runs_status_filter_only_matches_the_latest_attempt(client):
    """A failed attempt superseded by a retry must not resurface."""
    _, dag_id = _seed_run(
        client,
        name="retry-status",
        attempts=[
            _attempts("extract", status="failed"),
            _attempts("extract", status="success", retry_index=1),
        ],
    )

    assert _node_rows(client, f"?dag_id={dag_id}&status=failed") == []
    rows = _node_rows(client, f"?dag_id={dag_id}")
    assert len(rows) == 1
    assert rows[0]["status"] == "success"

    preview = client.post(
        "/node-runs/batch-clear",
        json={"filter": {"kind": "formal", "status": "failed"}, "dry_run": True},
    )
    assert preview.status_code == 400
    assert preview.json()["detail"] == "no_matching_targets"


def test_node_runs_clear_generation_hides_the_old_failed_attempt(client):
    """The queued Clear generation is the latest attempt, not the old failure."""
    run_id, dag_id = _seed_run(
        client,
        name="clear-status",
        attempts=[
            _attempts("start"),
            _attempts("extract", status="failed"),
            _attempts("load"),
        ],
    )

    cleared = client.post(
        f"/runs/{run_id}/clear",
        json={
            "confirm_text": CLEAR_CONFIRM_TEXT,
            "cascade": False,
            "node_id": "extract",
        },
    )
    assert cleared.status_code == 200, cleared.text

    assert _node_rows(client, f"?dag_id={dag_id}&status=failed") == []
    rows = _node_rows(client, f"?dag_id={dag_id}")
    by_node = {row["node_id"]: row for row in rows}
    assert by_node["extract"]["status"] == "queued"

    preview = client.post(
        "/node-runs/batch-clear",
        json={"filter": {"kind": "formal", "status": "failed"}, "dry_run": True},
    )
    assert preview.status_code == 400
    assert preview.json()["detail"] == "no_matching_targets"


def test_node_runs_started_to_filter_only_matches_the_latest_attempt(client):
    """A newer attempt outside the window must not fall back to an older one."""
    base = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(hours=2)
    _, dag_id = _seed_run(
        client,
        name="window-latest",
        attempts=[
            _attempts("extract", status="failed", created_at=base),
            _attempts(
                "extract",
                status="success",
                retry_index=1,
                created_at=base + timedelta(minutes=30),
            ),
        ],
        base=base,
    )

    started_from = (base - timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    narrow_to = (base + timedelta(minutes=10)).strftime("%Y-%m-%dT%H:%M:%SZ")
    assert (
        _node_rows(
            client,
            f"?dag_id={dag_id}&started_from={started_from}&started_to={narrow_to}",
        )
        == []
    )

    wide_to = (base + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    rows = _node_rows(
        client,
        f"?dag_id={dag_id}&started_from={started_from}&started_to={wide_to}",
    )
    assert [row["status"] for row in rows] == ["success"]


def test_node_runs_error_summary_and_terminal_timestamps(client):
    base = datetime(2026, 1, 1, 0, 0, 0)
    run_id, dag_id = _seed_run(
        client,
        name="errors",
        status=RunStatus.FAILED,
        attempts=[
            _attempts("extract", status="failed"),
            _attempts("load", status="success"),
            _attempts("transform", status="running"),
            _attempts("cleanup", status="cancelled"),
        ],
        base=base,
    )
    with get_session_factory()() as session:
        attempts = {
            row.node_id: row
            for row in session.scalars(
                select(Attempt).where(Attempt.run_id == run_id)
            ).all()
        }
        failed_id = attempts["extract"].id
        cancelled_id = attempts["cleanup"].id

    path = attempt_log_file(dag_id, run_id, failed_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "[2026-01-01T00:00:01.000Z] INFO - starting\n"
        "[2026-01-01T00:00:03.000Z] ERROR - socket timeout while reading\n"
        "[2026-01-01T00:00:04.000Z] INFO - giving up\n",
        encoding="utf-8",
    )
    cancelled_path = attempt_log_file(dag_id, run_id, cancelled_id)
    cancelled_path.parent.mkdir(parents=True, exist_ok=True)
    cancelled_path.write_text(
        "[2026-01-01T00:00:02.000Z] ERROR - cancelled by operator\n",
        encoding="utf-8",
    )

    rows = {row["node_id"]: row for row in _node_rows(client, f"?dag_id={dag_id}")}
    failed_row = rows["extract"]
    assert failed_row["error_summary"] == "socket timeout while reading"
    assert failed_row["started_at"] == "2026-01-01T00:00:01.000Z"
    assert failed_row["finished_at"] == "2026-01-01T00:00:04.000Z"
    assert rows["cleanup"]["error_summary"] == "cancelled by operator"

    assert rows["load"]["error_summary"] is None
    assert rows["transform"]["error_summary"] is None
    assert rows["transform"]["finished_at"] is None
    # A historical attempt whose node left the snapshot still falls back to
    # its node id and has no operator metadata.
    assert rows["cleanup"]["node_label"] == "cleanup"
    assert rows["cleanup"]["operator"] is None


def test_node_run_query_pushes_filters_before_the_window():
    """AC1: runs and attempts are narrowed before row_number() runs."""
    actor = Actor(username="perf-admin", role="admin", auth_source="local")
    filters = NodeRunFilters(
        kind="formal",
        dag_id=7,
        status="failed",
        started_from=datetime(2026, 1, 1, 0, 0, 0),
        started_to=datetime(2026, 2, 1, 0, 0, 0),
    )
    statement, params, with_meta = _list_sql(filters, actor, None, limit=50, offset=100)

    assert with_meta is False
    assert "jsonb_array_elements" not in statement
    assert "JOIN candidate_run cr ON cr.id = a.run_id" in statement
    assert statement.index("candidate_run") < statement.index("row_number()")
    assert "r.dag_id = :dag_id" in statement
    assert "LIMIT :limit OFFSET :offset" in statement
    assert params["dag_id"] == 7

    # Status and the time window belong to the selected latest attempt, so a
    # retried or re-planned node cannot fall back to a superseded attempt.
    selected = statement.index("WHERE rn = 1")
    assert selected < statement.index("a.status = :status")
    assert selected < statement.index("a.created_at >= :started_from")
    assert selected < statement.index("a.created_at <= :started_to")

    count_statement, _ = _count_sql(filters, actor, None)
    assert "jsonb_array_elements" not in count_statement
    assert "dag_versions" not in count_statement
    assert "FROM current_attempt a" in count_statement
    count_selected = count_statement.index("WHERE rn = 1")
    assert count_selected < count_statement.index("a.status = :status")
    assert count_selected < count_statement.index("a.created_at <= :started_to")

    # JSON expansion only appears when the filter itself needs a node label or
    # operator, and then it is applied before pagination and count.
    node_statement, _, with_meta = _list_sql(
        NodeRunFilters(kind="formal", node="extract"), actor, None, limit=50, offset=0
    )
    assert with_meta is True
    assert "jsonb_array_elements" in node_statement
    node_count, _ = _count_sql(
        NodeRunFilters(kind="formal", operator="bash"), actor, None
    )
    assert "jsonb_array_elements" in node_count

    empty_scope, _, _ = _list_sql(
        NodeRunFilters(kind="formal"), actor, set(), limit=50, offset=0
    )
    assert "1 = 0" in empty_scope


def test_node_runs_structured_filters_and_paging(client):
    _, alpha = _seed_run(
        client,
        name="alpha-nodes",
        attempts=[
            _attempts("extract"),
            _attempts("transform", status="failed"),
        ],
    )
    _, debug_dag = _seed_run(
        client,
        name="debug-nodes",
        attempts=[_attempts("extract", status="success")],
        debug=True,
        triggered_by="local-admin",
    )
    _, dry_dag = _seed_run(
        client,
        name="dry-nodes",
        attempts=[_attempts("load", status="success")],
        dry_run=True,
    )

    assert {row["dag_id"] for row in _node_rows(client)} == {alpha}
    assert {row["dag_id"] for row in _node_rows(client, "?kind=debug")} == {debug_dag}
    assert {row["dag_id"] for row in _node_rows(client, "?kind=dry")} == {dry_dag}

    assert {row["node_id"] for row in _node_rows(client, f"?dag_id={alpha}")} == {
        "extract",
        "transform",
    }
    assert [row["node_id"] for row in _node_rows(client, "?node=data")] == ["extract"]
    assert [row["node_id"] for row in _node_rows(client, "?node=transf")] == ["transform"]
    assert [row["node_id"] for row in _node_rows(client, "?operator=python")] == ["transform"]
    assert [row["node_id"] for row in _node_rows(client, "?status=failed")] == ["transform"]

    scheduled_run, _ = _seed_run(
        client, name="scheduled-nodes", attempts=[_attempts("load")], scheduled=True
    )
    scheduled_rows = _node_rows(client, "?trigger=scheduled")
    assert {row["run_id"] for row in scheduled_rows} == {scheduled_run}
    manual_nodes = {row["node_id"] for row in _node_rows(client, "?trigger=manual&dag_id=" + str(alpha))}
    assert manual_nodes == {"extract", "transform"}

    first = client.get("/node-runs?limit=1&offset=0").json()
    second = client.get("/node-runs?limit=1&offset=1").json()
    assert first["total"] == 3
    assert len(first["items"]) == 1 and len(second["items"]) == 1
    assert first["has_more"] is True and second["has_more"] is True

    assert client.get("/node-runs?status=bogus").status_code == 422
    assert client.get("/node-runs?trigger=hourly").status_code == 422

    # The same 90-day and one-sided guard applies to Node Runs.
    assert (
        client.get(
            "/node-runs?started_from=2026-01-01T00:00:00Z&started_to=2026-04-02T00:00:00Z"
        ).status_code
        == 422
    )
    recent = (datetime.now(timezone.utc) - timedelta(hours=1)).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )
    assert client.get(f"/node-runs?started_from={recent}").status_code == 200
    assert client.get("/node-runs?started_from=2026-01-01T00:00:00Z").status_code == 422
    assert client.get("/node-runs?started_to=2026-01-01T00:00:00Z").status_code == 422
    assert (
        client.get(
            "/node-runs?started_from=2026-01-01T00:00:00Z&started_to=2026-04-01T00:00:00Z"
        ).status_code
        == 200
    )

    # A clear-select-all filter with an over-long window is refused too.
    assert (
        client.post(
            "/node-runs/batch-clear",
            json={
                "filter": {
                    "kind": "formal",
                    "started_from": "2026-01-01T00:00:00Z",
                    "started_to": "2026-04-02T00:00:00Z",
                },
                "dry_run": True,
            },
        ).status_code
        == 422
    )


def test_batch_clear_keeps_untouched_nodes_visible(client):
    run_id, dag_id = _seed_run(
        client,
        name="clear-keeps-graph",
        attempts=[
            _attempts("start"),
            _attempts("extract"),
            _attempts("transform"),
            _attempts("load"),
        ],
    )

    cleared = client.post(
        f"/runs/{run_id}/clear",
        json={
            "confirm_text": CLEAR_CONFIRM_TEXT,
            "cascade": False,
            "node_id": "transform",
        },
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["status"] == "queued"

    rows = _node_rows(client, f"?dag_id={dag_id}")
    by_node = {row["node_id"]: row for row in rows}
    # Only transform was re-planned; every other node keeps its last attempt
    # instead of disappearing from the explorer.
    assert set(by_node) == {"start", "extract", "transform", "load"}
    assert by_node["extract"]["status"] == "success"
    assert by_node["load"]["status"] == "success"
    assert by_node["transform"]["status"] == "queued"
    assert by_node["transform"]["attempt_no"] == 2

    listing = client.get(f"/runs?dag_id={dag_id}").json()["items"][0]
    assert listing["nodes_total"] == 4
    assert listing["nodes_succeeded"] == 3
    assert listing["nodes_running"] == 0


def test_batch_clear_selected_only(client):
    run_id, _ = _seed_run(
        client,
        name="clear-selected",
        attempts=[
            _attempts("start"),
            _attempts("extract"),
            _attempts("transform"),
            _attempts("load"),
        ],
    )

    preview = client.post(
        "/node-runs/batch-clear",
        json={
            "targets": [{"run_id": run_id, "node_id": "transform"}],
            "include_downstream": False,
            "dry_run": True,
        },
    )
    assert preview.status_code == 200, preview.text
    body = preview.json()
    assert body["affected_runs"] == 1
    assert body["selected_nodes"] == 1
    assert body["expanded_nodes"] == 1
    assert body["skipped"] == []

    cleared = client.post(
        "/node-runs/batch-clear",
        json={
            "targets": [{"run_id": run_id, "node_id": "transform"}],
            "include_downstream": False,
        },
    )
    assert cleared.status_code == 200, cleared.text
    summary = cleared.json()
    assert summary["cleared_runs"] == 1
    assert summary["cleared_nodes"] == 1
    assert summary["skipped"] == []

    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        assert run is not None and run.status == RunStatus.QUEUED
        history = session.scalars(
            select(Attempt).where(
                Attempt.run_id == run_id, Attempt.node_id == "transform"
            )
        ).all()
        assert sorted((row.status, row.read_only) for row in history) == [
            (RunStatus.QUEUED, False),
            (RunStatus.SUCCESS, True),
        ]
        load = session.scalars(
            select(Attempt).where(Attempt.run_id == run_id, Attempt.node_id == "load")
        ).one()
        assert load.status == RunStatus.SUCCESS and load.read_only is True
        audits = session.scalars(
            select(Audit).where(Audit.action == "clear", Audit.resource_id == str(run_id))
        ).all()
        assert len(audits) == 1
        assert audits[0].detail["batch"] is True
        assert audits[0].detail["include_downstream"] is False
        assert audits[0].detail["node_ids"] == ["transform"]


def test_batch_clear_with_downstream_expands(client):
    run_id, _ = _seed_run(
        client,
        name="clear-downstream",
        attempts=[
            _attempts("start"),
            _attempts("extract"),
            _attempts("transform"),
            _attempts("load"),
        ],
    )

    preview = client.post(
        "/node-runs/batch-clear",
        json={
            "targets": [{"run_id": run_id, "node_id": "extract"}],
            "include_downstream": True,
            "dry_run": True,
        },
    ).json()
    assert preview["selected_nodes"] == 1
    assert preview["expanded_nodes"] == 3

    cleared = client.post(
        "/node-runs/batch-clear",
        json={
            "targets": [{"run_id": run_id, "node_id": "extract"}],
            "include_downstream": True,
        },
    ).json()
    assert cleared["cleared_nodes"] == 3

    with get_session_factory()() as session:
        for node_id in ("extract", "transform", "load"):
            statuses = [row.status for row in _writable(session, run_id, node_id)]
            assert statuses == [RunStatus.QUEUED]
            history = session.scalars(
                select(Attempt).where(
                    Attempt.run_id == run_id, Attempt.node_id == node_id
                )
            ).all()
            assert sorted(row.read_only for row in history) == [False, True]
        start = session.scalars(
            select(Attempt).where(Attempt.run_id == run_id, Attempt.node_id == "start")
        ).one()
        assert start.status == RunStatus.SUCCESS and start.read_only is True


def test_batch_clear_dry_run_does_not_mutate(client):
    run_id, _ = _seed_run(
        client,
        name="clear-dry",
        attempts=[_attempts("extract"), _attempts("transform")],
    )

    with get_session_factory()() as session:
        before = session.scalars(select(Attempt).where(Attempt.run_id == run_id)).all()
        before_ids = sorted(row.id for row in before)

    body = client.post(
        "/node-runs/batch-clear",
        json={
            "filter": {"dag_id": None, "kind": "formal"},
            "include_downstream": True,
            "dry_run": True,
        },
    ).json()
    assert body["dry_run"] is True
    assert body["affected_runs"] == 1
    assert body["expanded_nodes"] == 3

    with get_session_factory()() as session:
        after = session.scalars(select(Attempt).where(Attempt.run_id == run_id)).all()
        assert sorted(row.id for row in after) == before_ids
        assert session.get(Run, run_id).status == RunStatus.SUCCESS
        assert (
            session.scalars(select(Audit).where(Audit.action == "clear")).all() == []
        )


def test_batch_clear_skips_active_missing_and_unknown(client):
    ok_run, _ = _seed_run(client, name="clear-ok", attempts=[_attempts("extract")])
    active_run, _ = _seed_run(
        client,
        name="clear-active",
        attempts=[_attempts("extract")],
        status=RunStatus.RUNNING,
    )

    ghost_run, _ = _seed_run(
        client, name="clear-ghost", attempts=[_attempts("extract")]
    )
    body = client.post(
        "/node-runs/batch-clear",
        json={
            "targets": [
                {"run_id": ok_run, "node_id": "extract"},
                {"run_id": active_run, "node_id": "extract"},
                {"run_id": 999999, "node_id": "extract"},
                {"run_id": ghost_run, "node_id": "ghost"},
            ],
            "include_downstream": False,
        },
    )
    assert body.status_code == 200, body.text
    summary = body.json()
    assert summary["cleared_runs"] == 1
    assert summary["cleared_nodes"] == 1
    reasons = {(row["run_id"], row.get("reason", "")) for row in summary["skipped"]}
    assert (active_run, "run_is_active") in reasons
    assert (999999, "run_not_found") in reasons
    assert any(
        run_id == ghost_run and str(reason).startswith("node_not_in_graph")
        for run_id, reason in reasons
    )


def test_batch_clear_select_all_is_capped_at_200(client):
    nodes = [{"id": f"n{index}", "display_name": f"Node {index}", "operator": "bash", "config": {}} for index in range(205)]
    edges = [
        {"source": f"n{index}", "target": f"n{index + 1}"} for index in range(204)
    ]
    definition = {"nodes": nodes, "edges": edges}
    run_id, _ = _seed_run(
        client,
        name="clear-cap",
        attempts=[_attempts(node["id"]) for node in nodes],
        definition=definition,
    )

    preview = client.post(
        "/node-runs/batch-clear",
        json={"filter": {"kind": "formal"}, "include_downstream": False, "dry_run": True},
    )
    assert preview.status_code == 200, preview.text
    body = preview.json()
    assert body["capped"] is True
    assert body["selected_nodes"] == 200

    listed = client.get("/node-runs?limit=1").json()
    assert listed["total"] == 205

    too_many = client.post(
        "/node-runs/batch-clear",
        json={
            "targets": [{"run_id": run_id, "node_id": node["id"]} for node in nodes],
            "include_downstream": False,
        },
    )
    assert too_many.status_code == 400


def test_batch_clear_requires_task_clear_permission(client):
    from tests.rbac_helpers import create_local_user, grant_task_acl, login

    create_local_user(client, "dev")
    headers = login(client, "dev")
    set_directory(None)

    run_id, dag_id = _seed_run(
        client, name="clear-without-acl", attempts=[_attempts("extract")]
    )
    denied = client.post(
        "/node-runs/batch-clear",
        headers=headers,
        json={"targets": [{"run_id": run_id, "node_id": "extract"}]},
    )
    assert denied.status_code == 200, denied.text
    assert denied.json()["cleared_runs"] == 0
    assert denied.json()["skipped"] == [{"run_id": run_id, "reason": "forbidden"}]

    # The Operator role carries task.clear, so the same batch now clears.
    grant_task_acl(client, dag_id, "dev", "Operator")
    allowed = client.post(
        "/node-runs/batch-clear",
        headers=headers,
        json={"targets": [{"run_id": run_id, "node_id": "extract"}]},
    )
    assert allowed.status_code == 200, allowed.text
    assert allowed.json()["cleared_runs"] == 1


def test_batch_clear_uses_view_node_runs_permission_instead_of_view_dag(client):
    from tests.rbac_helpers import create_local_user, grant_task_acl, login

    node_runner_role = client.post(
        "/roles",
        json={
            "name": "Node Runs Clear Only",
            "permissions": ["task.view", "task.view_node_runs", "task.clear"],
        },
    )
    assert node_runner_role.status_code == 201, node_runner_role.text
    dag_only_role = client.post(
        "/roles",
        json={
            "name": "Dag Clear Only",
            "permissions": ["task.view", "task.view_dag", "task.clear"],
        },
    )
    assert dag_only_role.status_code == 201, dag_only_role.text

    create_local_user(client, "node-clear-user")
    create_local_user(client, "dag-clear-user")
    node_headers = login(client, "node-clear-user")
    dag_headers = login(client, "dag-clear-user")
    set_directory(None)

    run_id, dag_id = _seed_run(
        client, name="clear-view-node-runs", attempts=[_attempts("extract")]
    )
    grant_task_acl(client, dag_id, "node-clear-user", "Node Runs Clear Only")
    grant_task_acl(client, dag_id, "dag-clear-user", "Dag Clear Only")

    # task.view_dag + task.clear without task.view_node_runs is denied.
    denied = client.post(
        "/node-runs/batch-clear",
        headers=dag_headers,
        json={"targets": [{"run_id": run_id, "node_id": "extract"}], "dry_run": True},
    )
    assert denied.status_code == 200, denied.text
    assert denied.json()["affected_runs"] == 0
    assert denied.json()["skipped"] == [{"run_id": run_id, "reason": "forbidden"}]

    # Filter-based dry run with task.view_node_runs + task.clear succeeds.
    filtered = client.post(
        "/node-runs/batch-clear",
        headers=node_headers,
        json={"filter": {"dag_ids": [dag_id]}, "dry_run": True},
    )
    assert filtered.status_code == 200, filtered.text
    assert filtered.json()["affected_runs"] == 1
    assert filtered.json()["skipped"] == []

    # Target-based clear with task.view_node_runs + task.clear succeeds.
    cleared = client.post(
        "/node-runs/batch-clear",
        headers=node_headers,
        json={"targets": [{"run_id": run_id, "node_id": "extract"}]},
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["cleared_runs"] == 1
    assert cleared.json()["skipped"] == []


EXTREME_OFFSET_TIMESTAMPS = [
    "9999-12-31T23:59:59-14:00",
    "0001-01-01T00:00:00+14:00",
]


@pytest.mark.parametrize("endpoint", ["/runs", "/node-runs"])
@pytest.mark.parametrize("field", ["started_from", "started_to"])
@pytest.mark.parametrize("value", EXTREME_OFFSET_TIMESTAMPS)
def test_extreme_timezone_offsets_in_run_ranges_return_422(
    client, endpoint, field, value
):
    response = client.get(endpoint, params={field: value})
    assert response.status_code == 422, (
        endpoint,
        field,
        value,
        response.status_code,
        response.text,
    )
    assert isinstance(response.json()["detail"], str)


@pytest.mark.parametrize("value", EXTREME_OFFSET_TIMESTAMPS)
def test_extreme_timezone_offsets_in_batch_clear_return_422(client, value):
    response = client.post(
        "/node-runs/batch-clear",
        json={
            "filter": {"kind": "formal", "started_from": value, "started_to": value},
            "dry_run": True,
        },
    )
    assert response.status_code == 422, (value, response.status_code, response.text)
    assert isinstance(response.json()["detail"], str)
