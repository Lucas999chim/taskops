"""Formal, debug, dry-run, and node run listings plus run logs, XCom, cancel, clear, and complete."""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.multi_query import parse_int_list, split_multi
from app.api.deps import (
    INT4_MAX,
    Int4Id,
    current_actor,
    forbid_run_read,
    require,
    require_session,
)
from app.api.pagination import PageParams, count_rows, get_page_params, page_payload
from app.api.route_helpers import (
    _run_reader,
    _transition,
    _visible_runs,
    apply_run_dag_visibility,
)
from app.database import get_db
from app.errors import (
    ClearRejected,
    InvalidTransition,
    RunNotFound,
)
from app.models.attempt import Attempt
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.run import ListKind, Run, RunStatus
from app.schemas import (
    ClearCreate,
    CompleteCreate,
    NodeBatchClearCreate,
)
from app.services.access import (
    can_view_run_dag,
    can_view_technical_logs,
    is_global_admin,
    require_task_perm,
    task_permissions,
    task_permissions_many,
    visible_dag_ids,
    visible_dag_ids_with_permission,
)
from app.services.clear import clear_run
from app.services.connection_gate import connection_waits
from app.services.graph import node_map
from app.services.lifecycle import load_attempts
from app.services.manual_marks import manual_marks_by_run
from app.services.logs import (
    attempt_log_file,
    filter_user_log_lines,
    read_log_slice,
    read_user_log_full,
    sanitize_log_text_no_dag,
)
from app.services.mark_success import (
    MarkSuccessRejected,
    mark_node_success,
    mark_run_success,
)
from app.services.node_batch_clear import (
    MAX_BATCH_TARGETS,
    BatchClearSkipped,
    clear_run_nodes,
)
from app.services.node_run_explorer import (
    list_node_runs as query_node_runs,
)
from app.services.node_run_explorer import (
    matching_node_targets,
    naive_utc,
    node_run_filters,
)
from app.services.node_runs import run_node_progress_counts
from app.services.run_logs import run_logs_payload
from app.services.run_files import (
    RunFileError,
    artifact_content_disposition,
    artifact_content_type,
    list_run_artifacts,
    resolve_run_artifact,
)
from app.services.run_range import RangeError, validate_started_range
from app.services.serialization import (
    redact_run_artifact_producers,
    redact_run_log_node_identity,
    run_list_payload,
    run_payload,
    sanitize_run_payload,
    strip_run_summary_node_ids,
)
from app.services.xcom_store import read_attempt_xcom

router = APIRouter()


@router.get("/runs")
def list_runs(
    request: Request,
    session: Session = Depends(get_db),
    page: PageParams = Depends(get_page_params),
    kind: ListKind = "formal",
    dag_id: list[str] | None = Query(default=None),
    task: list[str] | None = Query(default=None),
    status: list[str] | None = Query(default=None),
    trigger: list[str] | None = Query(default=None),
    trigger_type: list[str] | None = Query(default=None),
    started_from: datetime | None = None,
    started_to: datetime | None = None,
) -> dict:
    """Runs of one list kind across tasks, newest id first. Defaults to formal.

    Structured filters are applied in the database so paging stays consistent:
    ``dag_id`` (alias ``task``), ``status``, ``trigger`` (alias ``trigger_type``,
    scheduled or manual), and an inclusive ``started_from`` / ``started_to``
    range on ``coalesce(started_at, created_at)``. Filters accept repeated or
    comma-separated values: values in one field are OR-ed and fields are AND-ed.
    """
    actor = current_actor(request)
    if actor.service_account_id is not None:
        raise HTTPException(status_code=403, detail="forbidden")
    require(request, "read_runs")
    try:
        validate_started_range(started_from, started_to)
    except RangeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    dag_ids = parse_int_list(
        split_multi([*(dag_id or []), *(task or [])]), name="dag_id"
    )
    statuses = split_multi(status)
    triggers = split_multi([*(trigger or []), *(trigger_type or [])])
    if dag_ids and not is_global_admin(actor):
        visible = visible_dag_ids(session, actor)
        if any(value not in visible for value in dag_ids):
            raise HTTPException(status_code=403, detail="forbidden")
    wanted_statuses: list[RunStatus] = []
    for value in statuses:
        try:
            wanted_statuses.append(RunStatus(value))
        except ValueError:
            raise HTTPException(
                status_code=422,
                detail="status must be one of queued, running, success, failed, cancelled",
            ) from None
    for value in triggers:
        if value not in {"scheduled", "manual"}:
            raise HTTPException(status_code=422, detail="trigger must be scheduled or manual")
    query = (
        select(Run, Dag.name, DagVersion.version)
        .join(Dag, Dag.id == Run.dag_id)
        .join(DagVersion, DagVersion.id == Run.dag_version_id)
        .where(Run.listed_as(kind))
    )
    if len(dag_ids) == 1:
        query = query.where(Run.dag_id == dag_ids[0])
    elif dag_ids:
        query = query.where(Run.dag_id.in_(dag_ids))
    if len(wanted_statuses) == 1:
        query = query.where(Run.status == wanted_statuses[0])
    elif wanted_statuses:
        query = query.where(Run.status.in_(wanted_statuses))
    if len(triggers) == 1:
        query = query.where(Run.scheduled.is_(triggers[0] == "scheduled"))
    started_expr = func.coalesce(Run.started_at, Run.created_at)
    if started_from is not None:
        query = query.where(started_expr >= naive_utc(started_from))
    if started_to is not None:
        query = query.where(started_expr <= naive_utc(started_to))
    query = _visible_runs(query, actor, session, kind)
    ordered = query.order_by(Run.id.desc())
    total = count_rows(session, ordered)
    rows = session.execute(ordered.limit(page.limit).offset(page.offset)).all()
    counts = run_node_progress_counts(session, [run.id for run, _name, _number in rows])
    page_dags = (
        session.scalars(
            select(Dag).where(Dag.id.in_({run.dag_id for run, _name, _number in rows}))
        ).all()
        if rows
        else []
    )
    page_permissions = task_permissions_many(session, actor, page_dags)
    page_marks = manual_marks_by_run(session, [run.id for run, _name, _number in rows])
    items = []
    for run, name, number in rows:
        item = run_list_payload(
            run,
            name,
            version=number,
            node_counts=counts.get(run.id),
            manual_marks=page_marks.get(run.id),
        )
        if not can_view_run_dag(
            actor, page_permissions.get(run.dag_id, frozenset())
        ):
            strip_run_summary_node_ids(item)
        items.append(item)
    return page_payload(items, total=total, limit=page.limit, offset=page.offset)


@router.get("/node-runs")
def list_node_runs(
    request: Request,
    session: Session = Depends(get_db),
    page: PageParams = Depends(get_page_params),
    kind: ListKind = "formal",
    dag_id: list[str] | None = Query(default=None),
    task: list[str] | None = Query(default=None),
    node: str | None = None,
    operator: list[str] | None = Query(default=None),
    operator_type: list[str] | None = Query(default=None),
    status: list[str] | None = Query(default=None),
    trigger: list[str] | None = Query(default=None),
    trigger_type: list[str] | None = Query(default=None),
    started_from: datetime | None = None,
    started_to: datetime | None = None,
) -> dict:
    """Latest attempt per (run, node) across runs, newest first.

    Retried nodes and Clear generations collapse to their newest writable
    attempt. ``node`` is a substring match on the node id or label; every other
    filter is exact. Multi-value filters accept repeated or comma-separated
    values: values in one field are OR-ed and fields are AND-ed.
    ``started_at`` / ``finished_at`` come from the attempt log and fall back to
    the attempt's created time.
    """
    actor = current_actor(request)
    if actor.service_account_id is not None:
        raise HTTPException(status_code=403, detail="forbidden")
    require(request, "read_runs")
    try:
        validate_started_range(started_from, started_to)
    except RangeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    dag_ids = parse_int_list(
        split_multi([*(dag_id or []), *(task or [])]), name="dag_id"
    )
    viewable_dag_ids = visible_dag_ids_with_permission(
        session, actor, "task.view_node_runs"
    )
    if dag_ids and not is_global_admin(actor):
        if any(value not in viewable_dag_ids for value in dag_ids):
            raise HTTPException(status_code=403, detail="forbidden")
    operators = split_multi([*(operator or []), *(operator_type or [])])
    statuses = split_multi(status)
    triggers = split_multi([*(trigger or []), *(trigger_type or [])])
    try:
        filters = node_run_filters(
            kind=kind,
            dag_ids=dag_ids,
            node=node,
            operators=operators,
            statuses=statuses,
            triggers=triggers,
            started_from=started_from,
            started_to=started_to,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=f"invalid {exc}") from None
    result = query_node_runs(
        session,
        filters,
        actor,
        page,
        visible_dags=viewable_dag_ids,
    )
    return page_payload(
        result["items"], total=result["total"], limit=page.limit, offset=page.offset
    )


@router.post("/node-runs/batch-clear")
def batch_clear_node_runs(
    body: NodeBatchClearCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    """Clear selected nodes across runs, or every node matching a filter.

    Each run is handled in its own transaction. A run that is queued, running,
    missing, or whose selected node left the snapshot is skipped with a reason
    while the rest of the batch continues. ``dry_run`` returns the preview
    counts without writing anything.
    """
    actor = _run_reader(request)

    capped = False
    if body.targets is not None:
        if not body.targets:
            raise HTTPException(status_code=400, detail="targets_empty")
        if len(body.targets) > MAX_BATCH_TARGETS:
            raise HTTPException(
                status_code=400,
                detail=f"at most {MAX_BATCH_TARGETS} targets per batch",
            )
        raw_targets = [
            {"run_id": target.run_id, "node_id": target.node_id}
            for target in body.targets
        ]
    elif body.filter is not None:
        try:
            validate_started_range(
                body.filter.started_from, body.filter.started_to
            )
        except RangeError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None
        try:
            filters = node_run_filters(
                kind=body.filter.kind,
                dag_id=body.filter.dag_id,
                dag_ids=body.filter.dag_ids,
                node=body.filter.node,
                operator=body.filter.operator,
                operators=body.filter.operators,
                status=body.filter.status,
                statuses=body.filter.statuses,
                trigger=body.filter.trigger,
                triggers=body.filter.triggers,
                started_from=body.filter.started_from,
                started_to=body.filter.started_to,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=f"invalid {exc}") from None
        raw_targets, capped = matching_node_targets(
            session,
            filters,
            actor,
            limit=MAX_BATCH_TARGETS,
            visible_dags=None
            if actor.service_account_id is not None
            else visible_dag_ids_with_permission(session, actor, "task.view_node_runs"),
        )
        if not raw_targets:
            raise HTTPException(status_code=400, detail="no_matching_targets")
    else:
        raise HTTPException(status_code=422, detail="provide targets or filter")

    by_run: dict[int, list[str]] = {}
    seen: set[tuple[int, str]] = set()
    for target in raw_targets:
        key = (int(target["run_id"]), str(target["node_id"]))
        if key in seen:
            continue
        seen.add(key)
        by_run.setdefault(key[0], []).append(key[1])

    runs = {
        run.id: run
        for run in session.scalars(select(Run).where(Run.id.in_(list(by_run)))).all()
    }
    skipped: list[dict[str, object]] = []
    clearable: dict[int, list[str]] = {}
    if not is_global_admin(actor):
        allowed = visible_dag_ids_with_permission(session, actor, "task.view_node_runs")
    else:
        allowed = None
    for run_id, node_ids in by_run.items():
        run = runs.get(run_id)
        if run is None:
            skipped.append({"run_id": run_id, "reason": "run_not_found"})
            continue
        if allowed is not None and run.dag_id not in allowed:
            skipped.append({"run_id": run_id, "reason": "forbidden"})
            continue
        _run, permissions = require_task_perm(session, actor, run.dag_id, "task.view")
        if "task.clear" not in permissions:
            skipped.append({"run_id": run_id, "reason": "forbidden"})
            continue
        clearable[run_id] = node_ids

    cleared_runs: list[int] = []
    cleared_nodes = 0
    for run_id, node_ids in clearable.items():
        try:
            result = clear_run_nodes(
                run_id=run_id,
                node_ids=node_ids,
                include_downstream=body.include_downstream,
                actor=actor.username,
                dry_run=body.dry_run,
            )
        except BatchClearSkipped as exc:
            skipped.append({"run_id": run_id, "reason": exc.reason})
        else:
            cleared_runs.append(run_id)
            cleared_nodes += result.cleared_nodes

    if body.dry_run:
        return {
            "dry_run": True,
            "affected_runs": len(cleared_runs),
            "selected_nodes": len(seen),
            "expanded_nodes": cleared_nodes,
            "skipped": skipped,
            "capped": capped,
        }
    return {
        "dry_run": False,
        "cleared_runs": len(cleared_runs),
        "cleared_nodes": cleared_nodes,
        "selected_nodes": len(seen),
        "skipped": skipped,
        "capped": capped,
    }


@router.get("/runs/{run_id}", summary="Read one run")
def get_run(run_id: Int4Id, request: Request, session: Session = Depends(get_db)) -> dict:
    """Run detail. A service account can read only a run it started."""
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    if actor.service_account_id is not None:
        forbid_run_read(actor, run)
        run_dag = session.get(Dag, run.dag_id)
        permissions: frozenset[str] = (
            task_permissions(session, actor, run_dag)
            if run_dag is not None
            else frozenset()
        )
    else:
        _dag, permissions = require_task_perm(
            session, actor, run.dag_id, "task.view"
        )
    version = session.get(DagVersion, run.dag_version_id)
    can_tech = can_view_technical_logs(session, actor, run.dag_id)
    payload = run_payload(
        run,
        load_attempts(session, run.id),
        version,
        connection_waits(session, run.id),
        session=session,
        include_technical_details=can_tech,
    )
    payload["can_view_technical_logs"] = can_tech
    payload["dag_name"] = ""
    payload["permissions"] = sorted(permissions)
    dag = session.get(Dag, run.dag_id)
    payload["dag_name"] = dag.name if dag is not None else ""
    return apply_run_dag_visibility(payload, actor, permissions)


@router.get(
    "/runs/{run_id}/artifacts",
    dependencies=[Depends(require_session)],
    summary="List output files produced by one run",
)
def list_run_artifacts_route(
    run_id: Int4Id,
    request: Request,
    node_id: str | None = Query(default=None, min_length=1, max_length=256),
    session: Session = Depends(get_db),
) -> dict:
    """List regular files in the run's shared artifact directory.

    Requires ``task.download_artifacts`` on the run's task. A missing or already-cleaned run
    directory returns an empty list with ``truncated: false``. Hidden files,
    internal metadata directories, symlinks, and in-progress ``.partial`` files
    are omitted; at most 200 files are returned in path order. Each file names
    the node that last wrote it, or ``null`` for legacy runs without producer
    records. ``node_id`` keeps only files attributed to that node.
    """
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    _dag, permissions = require_task_perm(
        session, actor, run.dag_id, "task.download_artifacts"
    )
    missing_dag_permission = not can_view_run_dag(actor, permissions)
    if node_id is not None and missing_dag_permission:
        raise HTTPException(status_code=403, detail="forbidden")
    payload = list_run_artifacts(run.dag_id, run.id, node_id=node_id)
    if missing_dag_permission:
        redact_run_artifact_producers(payload)
    return payload


@router.get(
    "/runs/{run_id}/artifacts/{artifact_path:path}",
    dependencies=[Depends(require_session)],
    response_model=None,
    summary="Download one run artifact as an attachment",
)
def download_run_artifact(
    run_id: Int4Id,
    artifact_path: str,
    request: Request,
    session: Session = Depends(get_db),
) -> FileResponse:
    """Download one artifact below the run's shared directory.

    Requires ``task.download_artifacts`` on the run's task.
    Path traversal, absolute paths, backslashes, null bytes, hidden names, and
    symlinks at any component are refused with 400; missing files return 404.
    The response always carries an attachment disposition and ``nosniff``.
    """
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    require_task_perm(session, actor, run.dag_id, "task.download_artifacts")
    try:
        path = resolve_run_artifact(run.dag_id, run.id, artifact_path)
    except RunFileError as exc:
        if exc.reason in {"file is missing", "path is not a file"}:
            raise HTTPException(status_code=404, detail="artifact not found") from None
        raise HTTPException(status_code=400, detail="invalid artifact path") from None
    name = path.name
    return FileResponse(
        path,
        media_type=artifact_content_type(name),
        headers={
            "Content-Disposition": artifact_content_disposition(name),
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get(
    "/runs/{run_id}/logs",
    summary="Read every node segment and log for one run",
)
def get_run_logs(
    run_id: Int4Id,
    request: Request,
    view: str | None = None,
    session: Session = Depends(get_db),
) -> dict:
    """Aggregated node console for one run.

    Nodes follow the queued version snapshot. Each node reports its newest
    writable attempt, with the tail of its log. The console polls this while a
    run is queued or running and stops once the run is terminal. Task
    ``task.view`` applies, so an unreadable run is 403 and a missing one 404.
    A service account sees only a run it started.

    Callers without ``task.view_logs`` (and not global admins) are strictly forced
    to ``view="output"`` server-side, returning only ``[USER]`` lines and safe
    generic error notices.
    """
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    _dag, permissions = require_task_perm(session, actor, run.dag_id, "task.view")
    if (
        actor.service_account_id is not None
        and run.triggered_by != actor.username
        and "task.view_logs" not in permissions
    ):
        raise HTTPException(status_code=403, detail="forbidden")
    can_tech = can_view_technical_logs(session, actor, run.dag_id)
    effective_view = _resolve_log_view(view, can_tech)
    hide_node_identity = not can_view_run_dag(actor, permissions)
    payload = run_logs_payload(
        session,
        run,
        include_technical_logs=can_tech,
        view=effective_view,
        redact_node_identity=hide_node_identity,
    )
    payload["permissions"] = sorted(permissions)
    if hide_node_identity:
        redact_run_log_node_identity(payload)
    return payload


@router.get("/runs/{run_id}/xcom")
def get_run_xcom(run_id: Int4Id, request: Request, session: Session = Depends(get_db)) -> dict:
    """Each attempt's XCom as stored in ``attempt_xcom``.

    Requires ``task.view_xcom`` on the run's task. The attempt log is not parsed
    here. An attempt whose rows are gone — a
    run from before the table existed, or one the retention sweep cleaned —
    reports empty values instead of an error. A stored value that is not
    finite JSON keeps the behavior the log parser had and reports invalid.
    """
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    _dag, permissions = require_task_perm(session, actor, run.dag_id, "task.view_xcom")
    hide_node_ids = not can_view_run_dag(actor, permissions)
    return {
        "run_id": run.id,
        "attempts": [
            {
                "attempt_id": attempt.id,
                "node_id": None if hide_node_ids else attempt.node_id,
                "attempt_number": attempt.attempt_number,
                "xcom": read_attempt_xcom(session, run.id, attempt.id),
            }
            for attempt in load_attempts(session, run.id)
        ],
    }


@router.post("/runs/{run_id}/cancel", summary="Cancel one run")
def cancel_run(run_id: Int4Id, request: Request, session: Session = Depends(get_db)) -> dict:
    """Cancel a queued or running run.

    The status becomes ``cancelled`` in this request. In-flight work is stopped
    best-effort after the executor sees the run is no longer running.
    """
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    if actor.service_account_id is not None:
        run_dag = session.get(Dag, run.dag_id)
        permissions = (
            task_permissions(session, actor, run_dag)
            if run_dag is not None
            else frozenset()
        )
        # Explicit task.cancel works on any run of a granted task. Legacy API
        # clients could also cancel their own runs with task.trigger.
        if "task.cancel" not in permissions and not (
            run.triggered_by == actor.username and "task.trigger" in permissions
        ):
            raise HTTPException(status_code=403, detail="forbidden")
    else:
        _dag, permissions = require_task_perm(session, actor, run.dag_id, "task.cancel")
    can_tech = can_view_technical_logs(session, actor, run.dag_id)
    payload = _transition(session, run_id, RunStatus.CANCELLED, actor=actor.username)
    _apply_technical_log_visibility(payload, can_tech)
    return apply_run_dag_visibility(payload, actor, permissions)


@router.post("/runs/{run_id}/clear")
def clear_run_route(run_id: Int4Id, body: ClearCreate, request: Request, session: Session = Depends(get_db)) -> dict:
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    _dag, permissions = require_task_perm(session, actor, run.dag_id, "task.clear")
    can_tech = can_view_technical_logs(session, actor, run.dag_id)
    if "inputs" in body.model_fields_set:
        raise HTTPException(
            status_code=400,
            detail={"message": "clear rejected", "reason": "inputs_not_editable"},
        )
    try:
        payload = clear_run(
            run_id=run_id,
            confirm_text=body.confirm_text,
            cascade=body.cascade,
            node_id=body.node_id,
            node_ids=body.node_ids,
            actor=actor.username,
        )
    except RunNotFound:
        raise HTTPException(status_code=404, detail="run not found") from None
    except ClearRejected as exc:
        detail: dict[str, str] = {"message": "clear rejected", "reason": exc.reason}
        if exc.cause is not None:
            detail["cause"] = exc.cause
        raise HTTPException(status_code=exc.status_code, detail=detail) from None
    except InvalidTransition as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "message": "clear rejected",
                "reason": "lost_update",
                "current": exc.current.value,
                "target": exc.target.value,
            },
        ) from None
    return apply_run_dag_visibility(
        _apply_technical_log_visibility(payload, can_tech), actor, permissions
    )


@router.post("/runs/{run_id}/complete")
def complete_run(
    run_id: Int4Id,
    body: CompleteCreate,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    actor = require(request, "complete_run")
    return _transition(session, run_id, RunStatus(body.status), actor=actor.username)


@router.post(
    "/runs/{run_id}/mark-success",
    summary="Mark the run succeeded while preserving node states",
)
def mark_run_success_route(
    run_id: Int4Id,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    """Mark a finished formal run as succeeded without changing any node state.

    Requires ``task.mark_success`` on the run's task. Only the top-level run
    status becomes succeeded and records the marking actor and time; any
    run-level placeholder attempt is synced. Every node attempt keeps its real
    status, timing, and mark metadata, and no operator runs or downstream node
    is queued. The audit row records the preserved node statuses and the
    untouched node attempt ids.
    """
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    _dag, permissions = require_task_perm(session, actor, run.dag_id, "task.mark_success")
    can_tech = can_view_technical_logs(session, actor, run.dag_id)
    # The request session must not hold a read lock across the mark write.
    session.rollback()
    try:
        payload = mark_run_success(run_id=run_id, actor=actor.username)
    except RunNotFound:
        raise HTTPException(status_code=404, detail="run not found") from None
    except MarkSuccessRejected as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"message": "mark success rejected", "reason": exc.reason},
        ) from None
    return apply_run_dag_visibility(
        _apply_technical_log_visibility(payload, can_tech), actor, permissions
    )


@router.post(
    "/runs/{run_id}/nodes/{node_id}/mark-success",
    summary="Mark one node succeeded without dispatching downstream",
)
def mark_success(
    run_id: Int4Id,
    node_id: str,
    request: Request,
    session: Session = Depends(get_db),
) -> dict:
    """Mark one non-succeeded node in a finished formal run as succeeded.

    Requires ``task.mark_success`` on the run's task. Only the selected node
    changes; downstream nodes are not queued. The
    audit row records the previous status and the attempts that were frozen.
    """
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    _dag, permissions = require_task_perm(session, actor, run.dag_id, "task.mark_success")
    can_tech = can_view_technical_logs(session, actor, run.dag_id)
    # The request session must not hold a read lock across the mark write.
    session.rollback()
    try:
        payload = mark_node_success(
            run_id=run_id,
            node_id=node_id,
            actor=actor.username,
        )
    except RunNotFound:
        raise HTTPException(status_code=404, detail="run not found") from None
    except MarkSuccessRejected as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"message": "mark success rejected", "reason": exc.reason},
        ) from None
    return apply_run_dag_visibility(
        _apply_technical_log_visibility(payload, can_tech), actor, permissions
    )


def _apply_technical_log_visibility(payload: dict, can_tech: bool) -> dict:
    """Mask technical attempt fields when the caller lacks technical log access."""
    if can_tech:
        payload["can_view_technical_logs"] = True
    else:
        sanitize_run_payload(payload)
    return payload


def _resolve_log_view(requested: str | None, can_tech: bool) -> str:
    """Force ``output`` for callers without technical log permission."""
    if not can_tech:
        return "output"
    if requested == "output":
        return "output"
    return "all"


@router.get(
    "/runs/{run_id}/attempts/{attempt_id}/log",
    response_model=None,
    summary="Read or download an attempt log",
)
def read_attempt_log(
    run_id: Int4Id,
    attempt_id: Int4Id,
    request: Request,
    offset: int = Query(default=0, le=INT4_MAX),
    download: bool = False,
    view: str | None = None,
    session: Session = Depends(get_db),
) -> dict | FileResponse | Response:
    """Continue-read an attempt log, or download the whole file.

    ``offset`` is a byte index into ``logs/{dag_id}/{run_id}/{attempt_id}.log``,
    not a line index. The JSON body has ``content``, ``next_offset``, and
    ``eof``. Pass ``next_offset`` as the next ``offset`` to append only the
    new bytes. ``download=true`` returns the file as written for callers with
    ``task.view_logs`` and global admins; callers without ``task.view_logs``
    are strictly forced to ``view="output"`` server-side and receive only
    ``[USER]`` lines on both JSON and ``download=true`` responses.
    """
    actor = _run_reader(request)
    run = session.get(Run, run_id)
    attempt = session.get(Attempt, attempt_id)
    if run is None or attempt is None or attempt.run_id != run.id:
        raise HTTPException(status_code=404, detail="attempt not found")
    _dag, permissions = require_task_perm(session, actor, run.dag_id, "task.view")
    if (
        actor.service_account_id is not None
        and run.triggered_by != actor.username
        and "task.view_logs" not in permissions
    ):
        raise HTTPException(status_code=403, detail="forbidden")
    if offset < 0:
        raise HTTPException(status_code=400, detail="offset must be a byte offset >= 0")
    can_tech = can_view_technical_logs(session, actor, run.dag_id)
    effective_view = _resolve_log_view(view, can_tech)
    user_only = effective_view == "output"
    hide_node_identity = not can_view_run_dag(actor, permissions)
    node_ids, operators, labels = _run_log_tokens(
        session, run, attempt.node_id
    )
    path = attempt_log_file(run.dag_id, run.id, attempt.id)
    if download:
        filename = f"{attempt.id}.log"
        if user_only:
            filtered = read_user_log_full(run.dag_id, run.id, attempt.id)
            return Response(
                content=filtered,
                media_type="text/plain; charset=utf-8",
                headers={
                    "Content-Disposition": f'attachment; filename="{filename}"',
                    "X-Content-Type-Options": "nosniff",
                },
            )
        if not path.is_file():
            return Response(
                content=b"",
                media_type="text/plain; charset=utf-8",
                headers={"Content-Disposition": f'attachment; filename="{filename}"'},
            )
        if hide_node_identity:
            raw_text = path.read_text(encoding="utf-8", errors="replace")
            sanitized = sanitize_log_text_no_dag(
                raw_text, node_ids=node_ids, operators=operators, labels=labels
            )
            return Response(
                content=sanitized.encode("utf-8"),
                media_type="text/plain; charset=utf-8",
                headers={
                    "Content-Disposition": f'attachment; filename="{filename}"',
                    "X-Content-Type-Options": "nosniff",
                },
            )
        return FileResponse(
            path,
            media_type="text/plain; charset=utf-8",
            filename=filename,
        )
    if hide_node_identity:
        # Restricted callers get one fully sanitized snapshot so a topology line
        # can never straddle a byte-slice boundary and leak a partial node id.
        if path.is_file():
            next_offset = path.stat().st_size
            if offset == 0:
                raw_text = path.read_text(encoding="utf-8", errors="replace")
                content = sanitize_log_text_no_dag(
                    raw_text, node_ids=node_ids, operators=operators, labels=labels
                )
                if user_only:
                    content = filter_user_log_lines(content)
            else:
                content = ""
            eof = True
        else:
            content, next_offset, eof = "", 0, True
    else:
        content, next_offset, eof = read_log_slice(
            run.dag_id,
            run.id,
            attempt.id,
            offset,
            user_only=user_only,
        )
    return {
        "attempt_id": attempt.id,
        "log_path": attempt.log_path if can_tech and not hide_node_identity else None,
        "content": content,
        "offset": offset,
        "next_offset": next_offset,
        "eof": eof,
        "view": effective_view,
        "can_view_technical_logs": can_tech,
    }


def _run_log_tokens(
    session: Session, run: Run, attempt_node_id: str | None
) -> tuple[set[str], set[str], set[str]]:
    """Node ids, operator names, and labels to scrub from logs without view_dag."""
    version = session.get(DagVersion, run.dag_version_id)
    definition = version.definition if version is not None else None
    nodes = node_map(definition)
    node_ids = set(nodes)
    if attempt_node_id:
        node_ids.add(attempt_node_id)
    if run.try_node_id:
        node_ids.add(run.try_node_id)
    operators = {
        str(value)
        for node in nodes.values()
        if isinstance((value := node.get("operator")), str) and value.strip()
    }
    labels = {
        str(value)
        for node in nodes.values()
        for value in (node.get("display_name"), node.get("label"))
        if isinstance(value, str) and value.strip()
    }
    return node_ids, operators, labels
