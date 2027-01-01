"""Dashboard aggregate: KPIs, Macau time windows, and strict RBAC scoping.

The endpoint must never leak another task's metadata to a restricted identity,
and a user with no visible task gets an empty payload rather than a 403.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import select

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus

from tests.rbac_helpers import (
    create_local_user,
    grant_task_acl,
    login,
)


def _dag(client, name: str) -> int:
    created = client.post("/dags", json={"name": name, "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "true"}}
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    return dag_id


def _seed_run(
    dag_id: int,
    *,
    status: RunStatus,
    created_at: datetime,
    started_at: datetime | None,
    scheduled_for: datetime | None = None,
    failed_node: str | None = None,
    heartbeat_at: datetime | None = None,
    node_mode: bool = False,
    last_progress_at: datetime | None = None,
) -> int:
    with get_session_factory()() as session:
        version = session.scalars(
            select(DagVersion)
            .where(DagVersion.dag_id == dag_id)
            .order_by(DagVersion.version.desc())
        ).first()
        assert version is not None
        run = Run(
            dag_id=dag_id,
            dag_version_id=version.id,
            status=status,
            triggered_by="local-admin",
            scheduled=scheduled_for is not None,
            scheduled_for=scheduled_for,
            created_at=created_at,
            started_at=started_at,
            finished_at=(
                started_at + timedelta(seconds=5)
                if started_at is not None and status not in {RunStatus.RUNNING, RunStatus.QUEUED}
                else None
            ),
            heartbeat_at=heartbeat_at,
            node_mode=node_mode,
            last_progress_at=last_progress_at,
        )
        session.add(run)
        session.flush()
        if failed_node is not None:
            session.add(
                Attempt(
                    run_id=run.id,
                    node_id=failed_node,
                    attempt_number=1,
                    retry_index=0,
                    status=RunStatus.FAILED,
                    failure_cause="operator_failed",
                    created_at=created_at,
                )
            )
        session.commit()
        return run.id


def _seed_attempt(
    run_id: int,
    *,
    status: AttemptStatus,
    lease_owner: str | None,
    lease_expires_at: datetime | None,
    created_at: datetime,
    reschedule_at: datetime | None = None,
) -> int:
    with get_session_factory()() as session:
        attempt = Attempt(
            run_id=run_id,
            node_id="n",
            attempt_number=1,
            retry_index=0,
            status=status,
            lease_owner=lease_owner,
            lease_expires_at=lease_expires_at,
            created_at=created_at,
            reschedule_at=reschedule_at,
        )
        session.add(attempt)
        session.commit()
        return attempt.id


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def test_admin_summary_aggregates_kpis_and_task_health(client):
    dag_a = _dag(client, "alpha")
    dag_b = _dag(client, "beta")
    now = _now()

    _seed_run(
        dag_a,
        status=RunStatus.SUCCESS,
        created_at=now - timedelta(hours=2),
        started_at=now - timedelta(hours=2) + timedelta(seconds=30),
    )
    _seed_run(
        dag_a,
        status=RunStatus.FAILED,
        created_at=now - timedelta(hours=1),
        started_at=now - timedelta(hours=1),
        scheduled_for=now - timedelta(hours=1),
        failed_node="load",
    )
    # Outside a 24h window, but still the newest run of beta if inserted last,
    # so seed it before the active one.
    _seed_run(
        dag_b,
        status=RunStatus.SUCCESS,
        created_at=now - timedelta(days=3),
        started_at=now - timedelta(days=3),
    )
    _seed_run(
        dag_b,
        status=RunStatus.RUNNING,
        created_at=now - timedelta(minutes=5),
        started_at=now - timedelta(minutes=5),
        heartbeat_at=now,
    )

    response = client.get("/dashboard/summary?range=24h")
    assert response.status_code == 200, response.text
    payload = response.json()

    kpis = payload["kpis"]
    assert kpis["total_runs"] == 3
    assert kpis["succeeded"] == 1
    assert kpis["failed"] == 1
    assert kpis["running"] == 1
    assert kpis["success_rate"] == 50.0
    assert kpis["avg_queue_delay_seconds"] is not None

    assert payload["failure_alert"]["has_failures"] is True
    assert payload["failure_alert"]["failed_runs"] == 1
    assert payload["failure_alert"]["failed_nodes"] == 1

    tasks = {row["name"]: row for row in payload["tasks"]}
    # The seeded built-in examples are visible tasks with zero runs; the two
    # user tasks below still carry every aggregated number.
    assert {"alpha", "beta"} <= set(tasks)
    assert tasks["alpha"]["runs_in_range"] == 2
    assert tasks["alpha"]["failed_in_range"] == 1
    assert tasks["alpha"]["success_rate"] == 50.0
    assert tasks["alpha"]["last_run"]["status"] == "failed"
    assert [run["status"] for run in tasks["alpha"]["recent_runs"]] == ["failed", "success"]
    assert tasks["beta"]["runs_in_range"] == 1
    assert tasks["beta"]["last_run"]["status"] == "running"

    issues = payload["issues"]["recent_runs"]
    assert [row["run_id"] for row in issues][0] == tasks["alpha"]["last_run"]["id"]
    assert issues[0]["node_id"] == "load"
    assert issues[0]["can_clear"] is True
    assert payload["system_health"] is not None
    assert payload["system_health"]["queue_depth"] == 0
    assert payload["system_health"]["running_runs"] == 1
    assert payload["system_health"]["stale_after_seconds"] == int(
        get_settings().worker_stale_timeout_seconds
    )
    assert payload["system_health"]["node_stall_after_seconds"] == int(
        get_settings().node_run_stall_seconds
    )


def test_dashboard_published_flag_skips_empty_and_archived_versions(client):
    """Only a published, archived-free, non-empty graph counts as published."""
    with get_session_factory()() as session:
        empty = Dag(name="empty-graph-task", concurrency=1)
        archived = Dag(name="archived-graph-task", concurrency=1)
        session.add_all([empty, archived])
        session.flush()
        session.add_all(
            [
                DagVersion(
                    dag_id=empty.id,
                    version=1,
                    definition={"nodes": [], "edges": []},
                    published=True,
                    archived=False,
                ),
                DagVersion(
                    dag_id=archived.id,
                    version=1,
                    definition={
                        "nodes": [
                            {
                                "id": "n",
                                "display_name": "n",
                                "operator": "bash",
                                "config": {"command": "true"},
                            }
                        ],
                        "edges": [],
                    },
                    published=True,
                    archived=True,
                ),
            ]
        )
        session.commit()

    payload = client.get("/dashboard/summary?range=24h").json()
    tasks = {row["name"]: row for row in payload["tasks"]}
    assert tasks["empty-graph-task"]["published"] is False
    assert tasks["archived-graph-task"]["published"] is False


def test_custom_range_uses_macau_calendar_boundaries(client):
    dag_id = _dag(client, "windowed")
    # Macau is UTC+8. 2026-01-10 local day runs from 2026-01-09T16:00Z to
    # 2026-01-10T15:59:59.999999Z.
    before = datetime(2026, 1, 9, 15, 59, 0)
    inside_start = datetime(2026, 1, 9, 16, 0, 0)
    inside_end = datetime(2026, 1, 10, 15, 59, 0)
    after = datetime(2026, 1, 10, 16, 0, 0)
    for moment in (before, inside_start, inside_end, after):
        _seed_run(
            dag_id,
            status=RunStatus.SUCCESS,
            created_at=moment,
            started_at=moment,
        )

    response = client.get(
        "/dashboard/summary?range=custom&date_from=2026-01-10&date_to=2026-01-10"
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["range"]["from"] == "2026-01-09T16:00:00"
    assert payload["range"]["to"] == "2026-01-10T15:59:59.999999"
    assert payload["kpis"]["total_runs"] == 2

    week = client.get("/dashboard/summary?range=7d")
    assert week.status_code == 200, week.text
    assert week.json()["kpis"]["total_runs"] == 0

    month = client.get("/dashboard/summary?range=30d")
    assert month.status_code == 200, month.text
    assert month.json()["range"]["kind"] == "30d"
    assert month.json()["kpis"]["total_runs"] == 0

    invalid = client.get(
        "/dashboard/summary?range=custom&date_from=2026-01-10&date_to=2026-01-09"
    )
    assert invalid.status_code == 422
    unknown = client.get("/dashboard/summary?range=90d")
    assert unknown.status_code == 422
    assert unknown.json()["detail"] == "range must be one of 24h, 7d, 30d, custom"


def test_dashboard_30d_window_counts_only_runs_inside_30_days(client):
    folder = client.post("/folders", json={"name": "Last Month"})
    assert folder.status_code == 201, folder.text
    folder_id = folder.json()["id"]
    inside = client.post(
        "/dags", json={"name": "monthly-folder-task", "folder_id": folder_id}
    )
    assert inside.status_code == 201, inside.text
    inside_id = inside.json()["id"]
    version = client.post(
        f"/dags/{inside_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "n",
                        "display_name": "n",
                        "operator": "bash",
                        "config": {"command": "true"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text
    outside_id = _dag(client, "monthly-other-task")
    now = _now()

    marked_id = _seed_run(
        inside_id,
        status=RunStatus.FAILED,
        created_at=now - timedelta(days=20),
        started_at=now - timedelta(days=20),
        failed_node="job",
    )
    _seed_run(
        inside_id,
        status=RunStatus.FAILED,
        created_at=now - timedelta(days=3),
        started_at=now - timedelta(days=3),
        failed_node="job",
    )
    _seed_run(
        inside_id,
        status=RunStatus.SUCCESS,
        created_at=now - timedelta(days=31),
        started_at=now - timedelta(days=31),
    )
    _seed_run(
        outside_id,
        status=RunStatus.SUCCESS,
        created_at=now - timedelta(days=10),
        started_at=now - timedelta(days=10),
    )
    with get_session_factory()() as session:
        marked = session.get(Run, marked_id)
        assert marked is not None
        # A manually marked failed run is reported as succeeded.
        marked.status = RunStatus.SUCCESS
        marked.marked_success_by = "local-admin"
        marked.marked_success_at = now - timedelta(days=1)
        session.commit()

    before = _now()
    folder_response = client.get(
        f"/dashboard/summary?range=30d&folder_id={folder_id}"
    )
    after = _now()
    assert folder_response.status_code == 200, folder_response.text
    payload = folder_response.json()
    range_info = payload["range"]
    assert range_info["kind"] == "30d"
    start = datetime.fromisoformat(range_info["from"])
    end = datetime.fromisoformat(range_info["to"])
    assert end - start == timedelta(days=30)
    assert before - timedelta(seconds=1) <= end <= after + timedelta(seconds=1)
    assert payload["folder_id"] == folder_id
    kpis = payload["kpis"]
    assert kpis["total_runs"] == 2
    assert kpis["succeeded"] == 1
    assert kpis["failed"] == 1
    assert kpis["marked_succeeded"] == 1
    assert [row["name"] for row in payload["tasks"]] == ["monthly-folder-task"]
    task = payload["tasks"][0]
    assert task["runs_in_range"] == 2
    assert task["marked_succeeded"] == 1

    all_tasks = client.get("/dashboard/summary?range=30d")
    assert all_tasks.status_code == 200, all_tasks.text
    assert all_tasks.json()["kpis"]["total_runs"] == 3
    names = {row["name"] for row in all_tasks.json()["tasks"]}
    assert {"monthly-folder-task", "monthly-other-task"} <= names


def test_restricted_user_only_sees_granted_task(client):
    granted = _dag(client, "granted")
    hidden = _dag(client, "hidden")
    now = _now()
    _seed_run(
        granted,
        status=RunStatus.FAILED,
        created_at=now - timedelta(minutes=30),
        started_at=now - timedelta(minutes=30),
        failed_node="job",
    )
    _seed_run(
        hidden,
        status=RunStatus.FAILED,
        created_at=now - timedelta(minutes=10),
        started_at=now - timedelta(minutes=10),
        failed_node="secret",
    )

    create_local_user(client, "dash-viewer")
    grant_task_acl(client, granted, "dash-viewer", "Viewer")
    viewer = login(client, "dash-viewer")

    response = client.get("/dashboard/summary?range=24h", headers=viewer)
    assert response.status_code == 200, response.text
    payload = response.json()

    assert payload["kpis"]["total_runs"] == 1
    assert payload["kpis"]["failed"] == 1
    assert [row["name"] for row in payload["tasks"]] == ["granted"]
    assert {row["dag_id"] for row in payload["issues"]["recent_runs"]} == {granted}
    assert payload["system_health"] is None
    # A viewer cannot clear runs.
    assert all(row["can_clear"] is False for row in payload["issues"]["recent_runs"])

    hidden_read = client.get(f"/dags/{hidden}", headers=viewer)
    assert hidden_read.status_code == 403


def test_zero_permission_user_gets_empty_payload(client):
    _dag(client, "unrelated")
    create_local_user(client, "dash-nobody")
    nobody = login(client, "dash-nobody")

    response = client.get("/dashboard/summary?range=7d", headers=nobody)
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["kpis"]["total_runs"] == 0
    assert payload["tasks"] == []
    assert payload["issues"]["recent_runs"] == []
    assert payload["folders"] == []
    assert payload["failure_alert"]["has_failures"] is False
    assert payload["system_health"] is None


def test_folder_filter_scopes_every_widget(client):
    folder = client.post("/folders", json={"name": "Ops"})
    assert folder.status_code == 201, folder.text
    folder_id = folder.json()["id"]
    in_folder = client.post(
        "/dags", json={"name": "folder-task", "folder_id": folder_id}
    )
    assert in_folder.status_code == 201, in_folder.text
    folder_dag = in_folder.json()["id"]
    client.post(
        f"/dags/{folder_dag}/versions",
        json={
            "definition": {
                "nodes": [
                    {"id": "n", "display_name": "n", "operator": "bash", "config": {"command": "true"}}
                ],
                "edges": [],
            }
        },
    )
    other = _dag(client, "loose-task")
    now = _now()
    _seed_run(
        folder_dag,
        status=RunStatus.SUCCESS,
        created_at=now - timedelta(minutes=20),
        started_at=now - timedelta(minutes=20),
    )
    _seed_run(
        other,
        status=RunStatus.FAILED,
        created_at=now - timedelta(minutes=10),
        started_at=now - timedelta(minutes=10),
    )

    response = client.get(f"/dashboard/summary?range=24h&folder_id={folder_id}")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["kpis"]["total_runs"] == 1
    assert payload["kpis"]["failed"] == 0
    assert [row["name"] for row in payload["tasks"]] == ["folder-task"]
    assert [row["name"] for row in payload["folders"]] == ["Ops"]


def test_node_mode_run_with_a_live_lease_is_not_stale(client):
    """AC1: an old run heartbeat alone never marks a node-mode run stale."""
    dag_id = _dag(client, "node-live")
    now = datetime.now(timezone.utc)
    run_id = _seed_run(
        dag_id,
        status=RunStatus.RUNNING,
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        started_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        heartbeat_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        node_mode=True,
        last_progress_at=now,
    )
    _seed_attempt(
        run_id,
        status=AttemptStatus.RUNNING,
        lease_owner="worker-live",
        lease_expires_at=now + timedelta(seconds=30),
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
    )

    payload = client.get("/dashboard/summary?range=24h").json()
    health = payload["system_health"]
    assert health["running_runs"] == 1
    assert health["stale_runs"] == 0
    # Backward-compatible fallback still reports a run heartbeat.
    assert health["last_worker_heartbeat_at"] is not None


def test_node_mode_run_with_an_expired_lease_is_stale(client):
    """AC2: an expired executable lease marks the node-mode run stale once."""
    dag_id = _dag(client, "node-stale")
    now = datetime.now(timezone.utc)
    run_id = _seed_run(
        dag_id,
        status=RunStatus.RUNNING,
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        started_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        heartbeat_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        node_mode=True,
        last_progress_at=now,
    )
    _seed_attempt(
        run_id,
        status=AttemptStatus.RUNNING,
        lease_owner="worker-gone",
        lease_expires_at=now - timedelta(seconds=30),
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
    )

    payload = client.get("/dashboard/summary?range=24h").json()
    assert payload["system_health"]["stale_runs"] == 1


def test_node_mode_run_with_a_stalled_progress_clock_is_stale(client):
    """A live run clock that stopped moving also makes the run stale."""
    dag_id = _dag(client, "node-stalled")
    now = datetime.now(timezone.utc)
    stale_progress = now - timedelta(
        seconds=get_settings().node_run_stall_seconds + 60
    )
    _seed_run(
        dag_id,
        status=RunStatus.RUNNING,
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        started_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        heartbeat_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        node_mode=True,
        last_progress_at=stale_progress,
    )

    payload = client.get("/dashboard/summary?range=24h").json()
    assert payload["system_health"]["stale_runs"] == 1


def test_legacy_run_with_an_expired_heartbeat_is_still_stale(client):
    """Sequential runs keep the original heartbeat-based stale check."""
    dag_id = _dag(client, "legacy-stale")
    now = _now()
    _seed_run(
        dag_id,
        status=RunStatus.RUNNING,
        created_at=now - timedelta(minutes=10),
        started_at=now - timedelta(minutes=10),
        heartbeat_at=now - timedelta(minutes=10),
    )

    payload = client.get("/dashboard/summary?range=24h").json()
    assert payload["system_health"]["stale_runs"] == 1


def test_node_mode_run_with_a_long_live_lease_is_not_stale(client):
    """A running node refreshes its lease, so an old progress clock is fine."""
    dag_id = _dag(client, "node-long-live")
    now = datetime.now(timezone.utc)
    stale_progress = now - timedelta(
        seconds=get_settings().node_run_stall_seconds + 60
    )
    run_id = _seed_run(
        dag_id,
        status=RunStatus.RUNNING,
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        started_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        heartbeat_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        node_mode=True,
        last_progress_at=stale_progress,
    )
    _seed_attempt(
        run_id,
        status=AttemptStatus.RUNNING,
        lease_owner="worker-live",
        lease_expires_at=now + timedelta(seconds=30),
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
    )

    payload = client.get("/dashboard/summary?range=24h").json()
    assert payload["system_health"]["stale_runs"] == 0


def test_node_mode_run_waiting_for_a_reschedule_is_not_stale(client):
    """A parked attempt with a future wake is deliberately waiting, so not stalled."""
    dag_id = _dag(client, "node-rescheduled")
    now = datetime.now(timezone.utc)
    stale_progress = now - timedelta(
        seconds=get_settings().node_run_stall_seconds + 60
    )
    run_id = _seed_run(
        dag_id,
        status=RunStatus.RUNNING,
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        started_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        heartbeat_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        node_mode=True,
        last_progress_at=stale_progress,
    )
    _seed_attempt(
        run_id,
        status=AttemptStatus.RESCHEDULED,
        lease_owner=None,
        lease_expires_at=None,
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        reschedule_at=now + timedelta(minutes=5),
    )

    payload = client.get("/dashboard/summary?range=24h").json()
    assert payload["system_health"]["stale_runs"] == 0


def test_overdue_reschedule_with_no_worker_is_stale(client):
    """A wake nobody picked up counts even while the progress clock is fresh."""
    dag_id = _dag(client, "node-overdue-reschedule")
    now = datetime.now(timezone.utc)
    run_id = _seed_run(
        dag_id,
        status=RunStatus.RUNNING,
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        started_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        heartbeat_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        node_mode=True,
        last_progress_at=now,
    )
    _seed_attempt(
        run_id,
        status=AttemptStatus.RESCHEDULED,
        lease_owner=None,
        lease_expires_at=None,
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        reschedule_at=now - timedelta(minutes=5),
    )

    payload = client.get("/dashboard/summary?range=24h").json()
    assert payload["system_health"]["stale_runs"] == 1


def test_reschedule_inside_the_wake_grace_is_still_waiting(client):
    """A wake that just came due is not stale before a poll can claim it."""
    dag_id = _dag(client, "node-reschedule-grace")
    now = datetime.now(timezone.utc)
    stale_progress = now - timedelta(
        seconds=get_settings().node_run_stall_seconds + 60
    )
    run_id = _seed_run(
        dag_id,
        status=RunStatus.RUNNING,
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        started_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        heartbeat_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        node_mode=True,
        last_progress_at=stale_progress,
    )
    _seed_attempt(
        run_id,
        status=AttemptStatus.RESCHEDULED,
        lease_owner=None,
        lease_expires_at=None,
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        reschedule_at=now - timedelta(seconds=5),
    )

    payload = client.get("/dashboard/summary?range=24h").json()
    assert payload["system_health"]["stale_runs"] == 0


def test_rescheduled_attempt_without_a_wake_time_is_stale(client):
    """A parked row with no reschedule_at can never be woken."""
    dag_id = _dag(client, "node-missing-reschedule")
    now = datetime.now(timezone.utc)
    run_id = _seed_run(
        dag_id,
        status=RunStatus.RUNNING,
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        started_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        heartbeat_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        node_mode=True,
        last_progress_at=now,
    )
    _seed_attempt(
        run_id,
        status=AttemptStatus.RESCHEDULED,
        lease_owner=None,
        lease_expires_at=None,
        created_at=now.replace(tzinfo=None) - timedelta(minutes=10),
        reschedule_at=None,
    )

    payload = client.get("/dashboard/summary?range=24h").json()
    assert payload["system_health"]["stale_runs"] == 1


def test_node_mode_stall_clock_falls_back_to_the_start(client):
    """Without a progress mark, the run start clock decides the stall."""
    dag_id = _dag(client, "node-no-progress")
    now = _now()
    recent = now - timedelta(seconds=5)
    _seed_run(
        dag_id,
        status=RunStatus.RUNNING,
        created_at=now - timedelta(days=1),
        started_at=recent,
        heartbeat_at=now - timedelta(minutes=10),
        node_mode=True,
    )

    payload = client.get("/dashboard/summary?range=24h").json()
    assert payload["system_health"]["stale_runs"] == 0

    stalled = now - timedelta(
        seconds=get_settings().node_run_stall_seconds + 60
    )
    _seed_run(
        dag_id,
        status=RunStatus.RUNNING,
        created_at=stalled - timedelta(minutes=1),
        started_at=stalled,
        heartbeat_at=now - timedelta(minutes=10),
        node_mode=True,
    )

    payload = client.get("/dashboard/summary?range=24h").json()
    assert payload["system_health"]["stale_runs"] == 1


def test_dashboard_clear_action_requires_both_clear_and_view_node_runs(client):
    """The Clear shortcut opens Node Runs, so it needs both permissions."""
    dag_id = _dag(client, "dash-clear-permissions")
    now = _now()
    _seed_run(
        dag_id,
        status=RunStatus.FAILED,
        created_at=now - timedelta(minutes=20),
        started_at=now - timedelta(minutes=20),
        failed_node="job",
    )

    cases = (
        ("Dash Clear Only", ["task.view", "task.clear"], False),
        ("Dash Node Runs Only", ["task.view", "task.view_node_runs"], False),
        (
            "Dash Clear And Node Runs",
            ["task.view", "task.clear", "task.view_node_runs"],
            True,
        ),
    )
    for index, (role_name, permissions, expected_clear) in enumerate(cases):
        created_role = client.post(
            "/roles", json={"name": role_name, "permissions": permissions}
        )
        assert created_role.status_code == 201, created_role.text
        username = f"dash-clear-user-{index}"
        create_local_user(client, username)
        grant_task_acl(client, dag_id, username, role_name)
        headers = login(client, username)

        response = client.get("/dashboard/summary?range=24h", headers=headers)
        assert response.status_code == 200, response.text
        rows = response.json()["issues"]["recent_runs"]
        assert len(rows) == 1
        assert rows[0]["dag_id"] == dag_id
        assert rows[0]["can_clear"] is expected_clear, role_name
