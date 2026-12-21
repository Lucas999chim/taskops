"""Run Python and select direct downstream nodes (Airflow BranchPythonOperator style).

Option A protocol: the code prints ``BRANCH [...]`` or ``BRANCH "node"``. The
payload is JSON; a string selects one direct child, a list selects several
children that run in parallel, and an empty list skips every child. Inline
``config.code`` and a mounted ``PYTHON_SCRIPTS_DIR`` script use the same
contract and the same strict path rules as the ``python`` operator.

The node is executable, not a control node: it has a process, timeout, cancel
group, retries, env, and XCom output like any Python node. A normal ``XCOM``
line can still publish values for the selected children.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from pathlib import Path

from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import failed_message, refused, truncate_log_text
from app.services.operators.python import run_python
from app.services.operators.python_script import (
    FILE_KEYS,
    MODE_FILE,
    MODE_INLINE,
    BranchOutputError,
    ScriptError,
    branch_output_from_log,
    check_config,
    injected_env,
    merged_env,
    mode_of,
    resolve_script,
    run_file,
    script_args,
    with_context_env,
)
from app.services.operators.types import OperatorOutcome
from app.services.workdirs import OUTSIDE_WORKDIR, OutsideWorkdir, attempt_dir

OPERATOR = "python_branch"


def _with_context(
    extra_env: dict[str, str],
    *,
    run_id: int,
    dag_id: int,
    attempt_id: int,
    node_id: str,
    mode: str,
    cwd: str,
    run_dir: str,
    attempt: int = 1,
    retry_index: int = 0,
    macros: Mapping[str, str] | None = None,
) -> dict[str, str]:
    return with_context_env(
        extra_env,
        run_id=run_id,
        dag_id=dag_id,
        attempt_id=attempt_id,
        node_id=node_id,
        mode=mode,
        workdir=cwd,
        run_dir=run_dir,
        attempt=attempt,
        retry_index=retry_index,
        macros=macros,
    )


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    downstream = tuple(ctx.downstream)
    try:
        mode = mode_of(ctx.config)
    except ScriptError as exc:
        append_log(ctx.log_path, failed_message(OPERATOR, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=False)
    if mode == MODE_INLINE and any(key in ctx.config for key in FILE_KEYS):
        return refused(ctx.log_path, OPERATOR, "inline source only")
    keep = ctx.config.get("keep_working_directory") is True
    injected = injected_env(
        parents=ctx.parents,
        typed=ctx.typed,
        downstream=downstream,
    )
    extra_env = merged_env(ctx.config, injected) or {}
    if mode == MODE_FILE:
        try:
            script = resolve_script(ctx.config)
            args = script_args(ctx.config)
        except ScriptError as exc:
            append_log(ctx.log_path, failed_message(OPERATOR, exc.reason), level="ERROR")
            return OperatorOutcome("failed", exc.reason, retryable=False)
        try:
            with attempt_dir(ctx.dag_id, ctx.attempt_id, ctx.node_id, keep=keep) as cwd:
                ran = run_file(
                    script=script,
                    args=args,
                    log_path=ctx.log_path,
                    cancel=ctx.cancel,
                    timeout_seconds=ctx.timeout_seconds,
                    cwd=cwd,
                    extra_env=_with_context(
                        extra_env,
                        run_id=ctx.run_id,
                        dag_id=ctx.dag_id,
                        attempt_id=ctx.attempt_id,
                        node_id=ctx.node_id,
                        mode=mode,
                        cwd=cwd,
                        run_dir=str(ctx.run_dir),
                        attempt=ctx.attempt,
                        retry_index=ctx.retry_index,
                        macros=ctx.macros,
                    ),
                    operator=OPERATOR,
                    run_dir=ctx.run_dir,
                    allowed_connection_team_ids=ctx.allowed_connection_team_ids,
                    local_variables=ctx.local_variables,
                )
        except OutsideWorkdir:
            append_log(ctx.log_path, OUTSIDE_WORKDIR, level="ERROR")
            return OperatorOutcome("failed", OUTSIDE_WORKDIR)
    else:
        try:
            with attempt_dir(ctx.dag_id, ctx.attempt_id, ctx.node_id, keep=keep) as cwd:
                ran = run_python(
                    source=ctx.config.get("code", ""),
                    log_path=ctx.log_path,
                    cancel=ctx.cancel,
                    timeout_seconds=ctx.timeout_seconds,
                    cwd=cwd,
                    extra_env=_with_context(
                        extra_env,
                        run_id=ctx.run_id,
                        dag_id=ctx.dag_id,
                        attempt_id=ctx.attempt_id,
                        node_id=ctx.node_id,
                        mode=mode,
                        cwd=cwd,
                        run_dir=str(ctx.run_dir),
                        attempt=ctx.attempt,
                        retry_index=ctx.retry_index,
                        macros=ctx.macros,
                    ),
                    operator=OPERATOR,
                    run_dir=ctx.run_dir,
                    allowed_connection_team_ids=ctx.allowed_connection_team_ids,
                    local_variables=ctx.local_variables,
                )
        except OutsideWorkdir:
            append_log(ctx.log_path, OUTSIDE_WORKDIR, level="ERROR")
            return OperatorOutcome("failed", OUTSIDE_WORKDIR)
    if ran.status != "success":
        return ran
    try:
        selection = branch_output_from_log(ctx.log_path, downstream)
    except BranchOutputError as exc:
        append_log(ctx.log_path, failed_message(OPERATOR, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=False)
    chosen = list(selection.node_ids)
    append_log(
        ctx.log_path,
        truncate_log_text(
            "branch selected " + (json.dumps(chosen, ensure_ascii=False) if chosen else "[]")
        ),
        level="INFO",
    )
    return OperatorOutcome(
        "success",
        "selected " + (",".join(chosen) if chosen else "none"),
        selected_downstream=tuple(chosen),
    )


def check(config: dict, _env: CheckEnv) -> str | None:
    return check_config(config, OPERATOR)
