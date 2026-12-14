"""Phase 2 readiness foundation: schema, dependencies, flag, and ready query.

The property test generates seeded random DAGs with branch nodes, retries, and
Clear-subset generations, then compares the PostgreSQL anti-join with a Python
reference oracle. It runs against a real PostgreSQL 16 connection because
``client`` builds each test schema there.
"""

from __future__ import annotations

import random

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import Run, RunStatus
from app.models.run_node_dep import RunNodeDep
from app.services.lifecycle import as_status
from app.services.node_runs import (
    materialize_run_node_deps,
    materialize_run_nodes,
    node_mode_enabled,
    ready_attempt_ids,
)

BRANCH = "branch"


def _create_run(session, definition: dict, *, node_mode: bool = True) -> Run:
    dag = Dag(name=f"node-{random.random()}", concurrency=1)
    session.add(dag)
    session.flush()
    version = DagVersion(dag_id=dag.id, version=1, definition=definition)
    session.add(version)
    session.flush()
    run = Run(
        dag_id=dag.id,
        dag_version_id=version.id,
        status=RunStatus.RUNNING,
        node_mode=node_mode,
        node_max_parallel=4,
    )
    session.add(run)
    session.flush()
    return run


def _add_attempt(
    session,
    run: Run,
    node_id: str | None,
    *,
    status: RunStatus,
    attempt_number: int = 1,
    retry_index: int = 0,
    read_only: bool = False,
    selected_edge: str | None = None,
) -> Attempt:
    attempt = Attempt(
        run_id=run.id,
        node_id=node_id,
        attempt_number=attempt_number,
        retry_index=retry_index,
        status=status,
        read_only=read_only,
        selected_edge=selected_edge,
    )
    session.add(attempt)
    session.flush()
    return attempt


def _reference_ready(
    attempts: list[Attempt],
    deps: list[RunNodeDep],
) -> set[int]:
    """Python oracle for §3.5, independent of the SQL query."""
    current: dict[str, Attempt] = {}
    for attempt in attempts:
        if attempt.read_only or attempt.node_id is None:
            continue
        previous = current.get(attempt.node_id)
        key = (attempt.attempt_number, attempt.retry_index)
        if previous is None or key > (previous.attempt_number, previous.retry_index):
            current[attempt.node_id] = attempt

    by_child: dict[str, list[RunNodeDep]] = {}
    for dep in deps:
        by_child.setdefault(dep.node_id, []).append(dep)

    ready: set[int] = set()
    for node_id, attempt in current.items():
        if as_status(attempt.status) is not RunStatus.QUEUED:
            continue
        blocked = False
        for dep in by_child.get(node_id, []):
            parent = current.get(dep.parent_node_id)
            if parent is None:
                continue  # Clear-subset: parent has no current attempt.
            if as_status(parent.status) is not RunStatus.SUCCESS:
                blocked = True
                break
            if dep.parent_is_branch and parent.selected_edge != dep.edge_label:
                blocked = True
                break
        if not blocked:
            ready.add(attempt.id)
    return ready


def _random_dag(rng: random.Random, size: int) -> dict:
    nodes: list[dict] = []
    for index in range(size):
        node_id = f"n{index}"
        operator = "bash"
        # A branch needs two later nodes for the true/false edges.
        if index <= size - 3 and rng.random() < 0.2:
            operator = BRANCH
        nodes.append(
            {
                "id": node_id,
                "display_name": node_id,
                "operator": operator,
                "config": {"command": "echo x"},
            }
        )

    edges: list[dict] = []
    pair_seen: set[tuple[str, str]] = set()
    branch_targets: dict[str, list[str]] = {}
    for node in nodes:
        if node["operator"] != BRANCH:
            continue
        index = int(node["id"][1:])
        candidates = [f"n{later}" for later in range(index + 1, size)]
        targets = rng.sample(candidates, 2)
        branch_targets[node["id"]] = targets
        for label, target in zip(("true", "false"), targets):
            pair_seen.add((node["id"], target))
            edges.append({"source": node["id"], "target": target, "label": label})

    for source_index in range(size):
        for target_index in range(source_index + 1, size):
            source = f"n{source_index}"
            target = f"n{target_index}"
            if (source, target) in pair_seen:
                continue
            if rng.random() < 0.12:
                edges.append({"source": source, "target": target})
    return {"nodes": nodes, "edges": edges}


def _random_attempt_generation(
    rng: random.Random, session, run: Run, definition: dict
) -> tuple[list[Attempt], bool]:
    attempts: list[Attempt] = []
    clear_applied = False
    node_ids = [node["id"] for node in definition["nodes"]]
    branch_decisions = {
        node["id"]: rng.choice(("true", "false"))
        for node in definition["nodes"]
        if node["operator"] == BRANCH
    }

    # A placeholder row is infrastructure and must be ignored.
    _add_attempt(session, run, None, status=RunStatus.QUEUED, attempt_number=1)

    for node_id in node_ids:
        status = rng.choice(
            [RunStatus.QUEUED, RunStatus.SUCCESS, RunStatus.FAILED, RunStatus.RUNNING]
        )
        selected = branch_decisions.get(node_id)
        if selected is not None and status is RunStatus.QUEUED:
            # A branch decision exists only after success.
            status = RunStatus.SUCCESS

        if rng.random() < 0.25:
            # Retry history: the failed original is superseded by retry_index 1.
            attempts.append(
                _add_attempt(
                    session,
                    run,
                    node_id,
                    status=RunStatus.FAILED,
                    attempt_number=1,
                    retry_index=0,
                )
            )
            attempts.append(
                _add_attempt(
                    session,
                    run,
                    node_id,
                    status=status,
                    attempt_number=1,
                    retry_index=1,
                    selected_edge=selected,
                )
            )
        else:
            attempts.append(
                _add_attempt(
                    session,
                    run,
                    node_id,
                    status=status,
                    attempt_number=1,
                    selected_edge=selected,
                )
            )

    if rng.random() < 0.3:
        clear_applied = True
        # Clear subset: old read-only rows, and a new generation for only some
        # nodes. The rest have no current attempt at all.
        selected_nodes = rng.sample(node_ids, rng.randint(1, max(1, len(node_ids) // 2)))
        for node_id in node_ids:
            existing = [attempt for attempt in attempts if attempt.node_id == node_id]
            for attempt in existing:
                attempt.read_only = True
        for node_id in selected_nodes:
            status = rng.choice([RunStatus.QUEUED, RunStatus.SUCCESS])
            selected = branch_decisions.get(node_id)
            if selected is not None and status is RunStatus.QUEUED:
                status = RunStatus.SUCCESS
            attempts.append(
                _add_attempt(
                    session,
                    run,
                    node_id,
                    status=status,
                    attempt_number=2,
                    retry_index=0,
                    selected_edge=selected,
                )
            )
    return attempts, clear_applied


def test_ready_query_matches_reference_on_random_dags(client):
    rng = random.Random(20261205)
    session_factory = get_session_factory()
    clear_cases = 0

    with session_factory() as session:
        for case in range(300):
            size = rng.randint(1, 30)
            definition = _random_dag(rng, size)
            run = _create_run(session, definition)
            attempts, clear_applied = _random_attempt_generation(rng, session, run, definition)
            if clear_applied:
                clear_cases += 1
            deps = materialize_run_node_deps(session, run.id, definition)
            session.flush()

            sql_ready = set(ready_attempt_ids(session, run_id=run.id))
            oracle_ready = _reference_ready(attempts, deps)
            assert sql_ready == oracle_ready, f"case {case} size {size}"

            # Exactly one current attempt per node; retry rows do not duplicate.
            by_node: dict[str, list[Attempt]] = {}
            for attempt in attempts:
                if not attempt.read_only and attempt.node_id is not None:
                    by_node.setdefault(attempt.node_id, []).append(attempt)
            for rows in by_node.values():
                assert len({(row.attempt_number, row.retry_index) for row in rows}) == len(rows)

            session.rollback()

    # The generator produced both a normal generation and a Clear subset.
    assert 0 < clear_cases < 300


def test_branch_and_clear_subset_rules(
    client, sequential_executor_for_legacy_tests
):
    definition = {
        "nodes": [
            {"id": "start", "display_name": "start", "operator": "bash", "config": {}},
            {
                "id": "gate",
                "display_name": "gate",
                "operator": BRANCH,
                "config": {},
            },
            {"id": "yes", "display_name": "yes", "operator": "bash", "config": {}},
            {"id": "no", "display_name": "no", "operator": "bash", "config": {}},
        ],
        "edges": [
            {"source": "start", "target": "gate"},
            {"source": "gate", "target": "yes", "label": "true"},
            {"source": "gate", "target": "no", "label": "false"},
        ],
    }
    session_factory = get_session_factory()
    with session_factory() as session:
        run = _create_run(session, definition)
        assert node_mode_enabled() is False
        created = materialize_run_nodes(session, run, definition)
        assert [attempt.node_id for attempt in created] == ["start", "gate", "yes", "no"]

        deps = session.scalars(
            select(RunNodeDep).where(RunNodeDep.run_id == run.id)
        ).all()
        assert {(dep.node_id, dep.parent_node_id) for dep in deps} == {
            ("gate", "start"),
            ("yes", "gate"),
            ("no", "gate"),
        }
        branch_dep = next(dep for dep in deps if dep.node_id == "yes")
        assert branch_dep.parent_is_branch is True
        assert branch_dep.edge_label == "true"

        # Idempotent: a normal trigger reuses its rows.
        assert materialize_run_node_deps(session, run.id, definition) == []

        by_id = {attempt.node_id: attempt for attempt in created}
        by_id["start"].status = RunStatus.SUCCESS
        by_id["gate"].status = RunStatus.SUCCESS
        by_id["gate"].selected_edge = "true"
        session.flush()

        ready = set(ready_attempt_ids(session, run_id=run.id))
        assert ready == {by_id["yes"].id}

        # Clear subset: the old branch decision is read-only and the branch has
        # no current attempt. A downstream-only retry must not be blocked.
        session.execute(
            Attempt.__table__.update()
            .where(Attempt.run_id == run.id)
            .values(read_only=True)
        )
        downstream = _add_attempt(
            session,
            run,
            "no",
            status=RunStatus.QUEUED,
            attempt_number=2,
        )
        session.flush()
        assert materialize_run_node_deps(session, run.id, definition) == []
        assert set(ready_attempt_ids(session, run_id=run.id)) == {downstream.id}


def test_flag_off_keeps_runs_sequential_and_flag_on_marks_formal_only(client, monkeypatch):
    monkeypatch.setenv("NODE_LEVEL_CONCURRENCY", "0")
    get_settings.cache_clear()
    dag = client.post("/dags", json={"name": "flag-snapshot", "concurrency": 5})
    assert dag.status_code == 201, dag.text
    dag_id = dag.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "one",
                        "display_name": "one",
                        "operator": "bash",
                        "config": {"command": "true"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text

    session_factory = get_session_factory()

    def run_node_mode(run_id: int) -> bool:
        with session_factory() as session:
            return bool(session.get(Run, run_id).node_mode)

    formal = client.post(f"/dags/{dag_id}/trigger", json={})
    assert formal.status_code == 201, formal.text
    assert run_node_mode(formal.json()["id"]) is False

    monkeypatch.setenv("NODE_LEVEL_CONCURRENCY", "1")
    get_settings.cache_clear()
    assert node_mode_enabled() is True

    formal = client.post(f"/dags/{dag_id}/trigger", json={})
    assert formal.status_code == 201, formal.text
    assert run_node_mode(formal.json()["id"]) is True

    debug = client.post(f"/dags/{dag_id}/debug", json={})
    assert debug.status_code == 201, debug.text
    assert run_node_mode(debug.json()["id"]) is False
    get_settings.cache_clear()


def test_default_flag_marks_formal_runs_node_mode(client, monkeypatch):
    """With no NODE_LEVEL_CONCURRENCY set, formal runs snapshot node_mode=true."""
    monkeypatch.delenv("NODE_LEVEL_CONCURRENCY", raising=False)
    get_settings.cache_clear()
    assert node_mode_enabled() is True

    dag = client.post("/dags", json={"name": "default-flag-snapshot", "concurrency": 5})
    assert dag.status_code == 201, dag.text
    dag_id = dag.json()["id"]
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "one",
                        "display_name": "one",
                        "operator": "bash",
                        "config": {"command": "true"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert version.status_code == 201, version.text

    session_factory = get_session_factory()

    def run_node_mode(run_id: int) -> bool:
        with session_factory() as session:
            return bool(session.get(Run, run_id).node_mode)

    formal = client.post(f"/dags/{dag_id}/trigger", json={})
    assert formal.status_code == 201, formal.text
    assert run_node_mode(formal.json()["id"]) is True

    debug = client.post(f"/dags/{dag_id}/debug", json={})
    assert debug.status_code == 201, debug.text
    assert run_node_mode(debug.json()["id"]) is False
    get_settings.cache_clear()


def test_normal_execution_and_clear_materialize_dependencies(
    client, sequential_executor_for_legacy_tests
):
    from app.database import get_session_factory
    from app.models.run import CLEAR_CONFIRM_TEXT
    from app.services.execution import execute_claimed_run
    from app.services.job_claim import claim_next_job

    definition = {
        "nodes": [
            {
                "id": "extract",
                "display_name": "extract",
                "operator": "bash",
                "config": {"command": "true"},
            },
            {
                "id": "load",
                "display_name": "load",
                "operator": "bash",
                "config": {"command": "true"},
            },
        ],
        "edges": [{"source": "extract", "target": "load"}],
    }
    dag = client.post("/dags", json={"name": "deps-normal", "concurrency": 1})
    assert dag.status_code == 201, dag.text
    dag_id = dag.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    run_id = triggered.json()["id"]
    assert claim_next_job() == run_id
    assert execute_claimed_run(run_id) == "success"

    session_factory = get_session_factory()
    with session_factory() as session:
        deps = session.scalars(
            select(RunNodeDep).where(RunNodeDep.run_id == run_id)
        ).all()
        assert [(dep.node_id, dep.parent_node_id) for dep in deps] == [("load", "extract")]
        assert deps[0].parent_is_branch is False
        assert deps[0].edge_label is None

    cleared = client.post(
        f"/runs/{run_id}/clear",
        json={
            "confirm_text": CLEAR_CONFIRM_TEXT,
            "cascade": True,
            "node_id": "load",
            "node_ids": ["load"],
        },
    )
    assert cleared.status_code == 200, cleared.text

    with session_factory() as session:
        deps = session.scalars(
            select(RunNodeDep).where(RunNodeDep.run_id == run_id)
        ).all()
        assert len(deps) == 1
        fresh = session.scalars(
            select(Attempt).where(
                Attempt.run_id == run_id,
                Attempt.read_only.is_(False),
                Attempt.node_id == "load",
            )
        ).all()
        assert len(fresh) == 1
        assert fresh[0].attempt_number == 2
        assert fresh[0].retry_index == 0

        # The parent was not part of the Clear subset, so it has no current
        # attempt. That must not block the downstream retry.
        run = session.get(Run, run_id)
        run.status = RunStatus.RUNNING
        run.node_mode = True
        session.flush()
        assert set(ready_attempt_ids(session, run_id=run_id)) == {fresh[0].id}


def test_config_rejects_impossible_caps(monkeypatch):
    from app.config import Settings

    monkeypatch.setenv("NODE_LEASE_TTL_SECONDS", "60")
    monkeypatch.setenv("NODE_HEARTBEAT_INTERVAL_SECONDS", "60")
    with pytest.raises(ValueError, match="must be less than"):
        Settings()

    monkeypatch.setenv("NODE_HEARTBEAT_INTERVAL_SECONDS", "5")
    monkeypatch.setenv("NODE_MAX_PARALLEL_PER_RUN", "8")
    monkeypatch.setenv("NODE_MAX_PARALLEL_GLOBAL", "4")
    with pytest.raises(ValueError, match="must not exceed"):
        Settings()
