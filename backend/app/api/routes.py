"""Dag trigger, run transitions, Clear, and append-only audit reads.

Trigger uses the single_run lock. Cancel and complete use the state machine.
Clear reopens a terminal run on the same id. None of these paths claim a
queued run; that is the worker's job-claim lock.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, Response
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import forbid_run_mutate, forbid_run_read, forbid_unpublished, require
from app.database import get_db
from app.errors import (
    ClearRejected,
    DagNotFound,
    DagVersionMissing,
    InvalidTransition,
    RunNotFound,
    SingleRunConflict,
)
from app.models.attempt import Attempt
from app.models.audit import Audit
from app.models.dag import Dag
from app.models.dag_version import DagVersion
from app.models.data_source import DataSource
from app.models.host import Host
from app.models.role_mapping import RoleMapping, RoleName
from app.models.run import Run, RunStatus
from app.schemas import (
    ClearCreate,
    CompleteCreate,
    DagCreate,
    DagVersionCreate,
    DataSourceCreate,
    HostCreate,
    RoleMappingCreate,
    TriggerCreate,
)
from app.services.clear import clear_run
from app.services.lifecycle import load_attempts, transition_run
from app.services.logs import attempt_log_file, read_log_slice
from app.services.secrets import encrypt_secret
from app.services.serialization import (
    audit_payload,
    dag_payload,
    data_source_payload,
    host_payload,
    run_list_payload,
    run_payload,
    run_summary_payload,
    version_payload,
)
from app.services.rbac import sees_all_runs
from app.services.trigger import trigger_dag

router = APIRouter(dependencies=[Depends(require_session)])


@router.post("/dags", status_code=201)
def create_dag(body: DagCreate, session: Session = Depends(get_db)) -> dict:
    dag = Dag(
        name=body.name,
        description=body.description,
        single_run=body.single_run,
        pass_output_to_downstream=body.pass_output_to_downstream,
    )
    session.add(dag)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="dag name already exists") from None
    return {
        "id": dag.id,
        "name": dag.name,
        "single_run": dag.single_run,
        "pass_output_to_downstream": dag.pass_output_to_downstream,
    }


@router.get("/dags")
def list_dags(session: Session = Depends(get_db)) -> list[dict]:
    dags = session.scalars(select(Dag).order_by(Dag.id.asc())).all()
    return [dag_payload(dag, latest) for dag, latest in _with_latest_runs(session, dags)]


@router.get("/dags/{dag_id}")
def get_dag(dag_id: int, session: Session = Depends(get_db)) -> dict:
    dag = session.get(Dag, dag_id)
    if dag is None:
        raise HTTPException(status_code=404, detail="dag not found")
    latest = _latest_run(session, dag_id)
    return dag_payload(dag, latest)


@router.get("/dags/{dag_id}/runs")
def list_dag_runs(dag_id: int, session: Session = Depends(get_db)) -> list[dict]:
    dag = session.get(Dag, dag_id)
    if dag is None:
        raise HTTPException(status_code=404, detail="dag not found")
    rows = session.scalars(
        select(Run).where(Run.dag_id == dag_id).order_by(Run.id.desc())
    ).all()
    return [run_summary_payload(row) for row in rows]


@router.get("/dags/{dag_id}/versions")
def list_dag_versions(dag_id: int, session: Session = Depends(get_db)) -> list[dict]:
    dag = session.get(Dag, dag_id)
    if dag is None:
        raise HTTPException(status_code=404, detail="dag not found")
    rows = session.scalars(
        select(DagVersion)
        .where(DagVersion.dag_id == dag_id)
        .order_by(DagVersion.version.desc())
    ).all()
    return [version_payload(row) for row in rows]


@router.post("/dags/{dag_id}/versions", status_code=201)
def create_dag_version(
    dag_id: int,
    body: DagVersionCreate,
    session: Session = Depends(get_db),
) -> dict:
    dag = session.get(Dag, dag_id)
    if dag is None:
        raise HTTPException(status_code=404, detail="dag not found")
    current = session.scalar(
        select(func.max(DagVersion.version)).where(DagVersion.dag_id == dag_id)
    )
    version = DagVersion(
        dag_id=dag_id,
        version=(current or 0) + 1,
        definition=body.definition,
    )
    session.add(version)
    session.flush()
    return {"id": version.id, "dag_id": dag_id, "version": version.version}


@router.post("/dags/{dag_id}/trigger", status_code=201)
def trigger_dag_route(dag_id: int, body: TriggerCreate) -> dict:
    try:
        return trigger_dag(dag_id=dag_id, triggered_by=_trigger_actor(body))
    except DagNotFound:
        raise HTTPException(status_code=404, detail="dag not found") from None
    except DagVersionMissing:
        raise HTTPException(status_code=400, detail="dag has no version") from None
    except SingleRunConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "message": "single_run conflict",
                "holder": exc.holder.as_dict(),
            },
        ) from None


@router.post("/data-sources", status_code=201)
def create_data_source(
    body: DataSourceCreate,
    session: Session = Depends(get_db),
) -> dict:
    row = DataSource(
        name=body.name,
        jdbc_url=body.jdbc_url,
        driver=body.driver,
        username=body.username,
        password_ref=None,
        password_ciphertext=encrypt_secret(body.password) if body.password else None,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="data source name already exists") from None
    return data_source_payload(row)


@router.post("/hosts", status_code=201)
def create_host(body: HostCreate, session: Session = Depends(get_db)) -> dict:
    password = body.password if body.password else None
    private_key = body.private_key if body.private_key else None
    row = Host(
        name=body.name,
        hostname=body.hostname,
        port=body.port,
        username=body.username,
        credential_ref=None,
        password_ciphertext=encrypt_secret(password) if password else None,
        private_key_ciphertext=encrypt_secret(private_key) if private_key else None,
    )
    session.add(row)
    try:
        session.flush()
    except IntegrityError:
        raise HTTPException(status_code=409, detail="host name already exists") from None
    return host_payload(row)


@router.get("/hosts")
def list_hosts(session: Session = Depends(get_db)) -> list[dict]:
    rows = session.scalars(select(Host).order_by(Host.id.asc())).all()
    return [host_payload(row) for row in rows]


@router.get("/data-sources")
def list_data_sources(session: Session = Depends(get_db)) -> list[dict]:
    rows = session.scalars(select(DataSource).order_by(DataSource.id.asc())).all()
    return [data_source_payload(row) for row in rows]


@router.get("/runs")
def list_runs(session: Session = Depends(get_db)) -> list[dict]:
    rows = session.execute(
        select(Run, Dag.name).join(Dag, Dag.id == Run.dag_id).order_by(Run.id.desc())
    ).all()
    return [run_list_payload(run, name) for run, name in rows]


@router.get("/runs/{run_id}")
def get_run(run_id: int, session: Session = Depends(get_db)) -> dict:
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    version = session.get(DagVersion, run.dag_version_id)
    definition = version.definition if version is not None else None
    return run_payload(run, load_attempts(session, run.id), definition)


@router.post("/runs/{run_id}/cancel")
def cancel_run(run_id: int, session: Session = Depends(get_db)) -> dict:
    return _transition(session, run_id, RunStatus.CANCELLED)


@router.post("/runs/{run_id}/clear")
def clear_run_route(run_id: int, body: ClearCreate) -> dict:
    try:
        return clear_run(
            run_id=run_id,
            confirm_text=body.confirm_text,
            cascade=body.cascade,
            node_id=body.node_id,
            actor=body.actor,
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


@router.post("/runs/{run_id}/complete")
def complete_run(
    run_id: int,
    body: CompleteCreate,
    session: Session = Depends(get_db),
) -> dict:
    return _transition(session, run_id, RunStatus(body.status))


@router.get("/runs/{run_id}/attempts/{attempt_id}/log", response_model=None)
def read_attempt_log(
    run_id: int,
    attempt_id: int,
    offset: int = 0,
    download: bool = False,
    session: Session = Depends(get_db),
) -> dict | FileResponse | Response:
    """Continue-read an attempt log, or download the whole file.

    ``offset`` is a byte index into ``logs/{dag_id}/{run_id}/{attempt_id}.log``,
    not a line index. The JSON body has ``content``, ``next_offset``, and
    ``eof``. Pass ``next_offset`` as the next ``offset`` to append only the
    new bytes. ``download=true`` returns the raw file and ignores ``offset``.
    """
    run = session.get(Run, run_id)
    attempt = session.get(Attempt, attempt_id)
    if run is None or attempt is None or attempt.run_id != run.id:
        raise HTTPException(status_code=404, detail="attempt not found")
    if offset < 0:
        raise HTTPException(status_code=400, detail="offset must be a byte offset >= 0")
    path = attempt_log_file(run.dag_id, run.id, attempt.id)
    if download:
        filename = f"{attempt.id}.log"
        if not path.is_file():
            return Response(
                content=b"",
                media_type="text/plain; charset=utf-8",
                headers={"Content-Disposition": f'attachment; filename="{filename}"'},
            )
        return FileResponse(
            path,
            media_type="text/plain; charset=utf-8",
            filename=filename,
        )
    content, next_offset, eof = read_log_slice(run.dag_id, run.id, attempt.id, offset)
    return {
        "attempt_id": attempt.id,
        "log_path": attempt.log_path,
        "content": content,
        "offset": offset,
        "next_offset": next_offset,
        "eof": eof,
    }


@router.get("/audits")
def list_audits(session: Session = Depends(get_db)) -> list[dict]:
    rows = session.scalars(select(Audit).order_by(Audit.id.asc())).all()
    return [audit_payload(row) for row in rows]


def _trigger_actor(body: TriggerCreate) -> str:
    if body.triggered_by:
        return body.triggered_by
    actor = get_settings().trigger_actor.strip()
    return actor or "pre-auth"


def _latest_run(session: Session, dag_id: int) -> Run | None:
    return session.scalar(
        select(Run).where(Run.dag_id == dag_id).order_by(Run.id.desc()).limit(1)
    )


def _with_latest_runs(session: Session, dags: list[Dag]) -> list[tuple[Dag, Run | None]]:
    if not dags:
        return []
    ids = [dag.id for dag in dags]
    latest_id = (
        select(Run.dag_id, func.max(Run.id).label("run_id"))
        .where(Run.dag_id.in_(ids))
        .group_by(Run.dag_id)
        .subquery()
    )
    rows = session.scalars(select(Run).join(latest_id, Run.id == latest_id.c.run_id)).all()
    by_dag = {row.dag_id: row for row in rows}
    return [(dag, by_dag.get(dag.id)) for dag in dags]


def _transition(session: Session, run_id: int, target: RunStatus) -> dict:
    run = session.get(Run, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    try:
        updated = transition_run(session, run, target)
    except InvalidTransition as exc:
        raise HTTPException(
            status_code=400,
            detail={
                "message": "invalid transition",
                "current": exc.current.value,
                "target": exc.target.value,
            },
        ) from None
    except RunNotFound:
        raise HTTPException(status_code=404, detail="run not found") from None
    version = session.get(DagVersion, updated.dag_version_id)
    definition = version.definition if version is not None else None
    return run_payload(updated, load_attempts(session, updated.id), definition)
