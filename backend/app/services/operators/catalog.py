from __future__ import annotations

import logging
from dataclasses import replace

from app.models.dag_version import OPERATORS
from app.services import artifact_trace
from app.services.operators.identity import OperatorIdentityError, hand_to_operator
from app.services.run_files import (
    RunFileError,
    record_changed_run_artifacts,
    record_run_artifact_producers,
    run_directory,
    snapshot_run_artifacts,
)
from app.services.operators.bash import check as check_bash
from app.services.operators.bash import execute as execute_bash
from app.services.operators.binding import (
    AttemptCtx,
    CheckEnv,
    DataSourceSeat,
    ExpandSite,
    HostSeat,
    HttpSeat,
    Operator,
    SmtpSeat,
)
from app.services.operators.branch import check as check_branch
from app.services.operators.branch import execute as execute_branch
from app.services.operators.contract import BUILTIN_PARAMS
from app.services.operators.empty import check as check_empty
from app.services.operators.empty import execute as execute_empty
from app.services.operators.external_task_sensor import (
    check as check_external_task_sensor,
)
from app.services.operators.external_task_sensor import (
    execute as execute_external_task_sensor,
)
from app.services.operators.file_compress import check as check_file_compress
from app.services.operators.file_compress import execute as execute_file_compress
from app.services.operators.file_import import check as check_file_import
from app.services.operators.file_import import execute as execute_file_import
from app.services.operators.http_request import check as check_http
from app.services.operators.http_request import execute as execute_http
from app.services.operators.http_sensor import check as check_http_sensor
from app.services.operators.http_sensor import execute as execute_http_sensor
from app.services.operators.limits import timeout_error
from app.services.operators.log_text import refused
from app.services.operators.python import check as check_python
from app.services.operators.python import execute as execute_python
from app.services.operators.python_branch import check as check_python_branch
from app.services.operators.python_branch import execute as execute_python_branch
from app.services.operators.python_sensor import check as check_python_sensor
from app.services.operators.python_sensor import execute as execute_python_sensor
from app.services.operators.registry import registry
from app.services.operators.send_email import check as check_send_email
from app.services.operators.send_email import execute as execute_send_email
from app.services.operators.short_circuit import check as check_short_circuit
from app.services.operators.short_circuit import execute as execute_short_circuit
from app.services.operators.sftp import check as check_sftp
from app.services.operators.sftp import execute as execute_sftp
from app.services.operators.sftp_sensor import check as check_sftp_sensor
from app.services.operators.sftp_sensor import execute as execute_sftp_sensor
from app.services.operators.sql_branch import check as check_sql_branch
from app.services.operators.sql_branch import execute as execute_sql_branch
from app.services.operators.sql_check import check as check_sql_check
from app.services.operators.sql_check import execute as execute_sql_check
from app.services.operators.sql_execute import check as check_sql_execute
from app.services.operators.sql_execute import execute as execute_sql_execute
from app.services.operators.sql_export import check as check_sql_export
from app.services.operators.sql_export import execute as execute_sql_export
from app.services.operators.sql_sensor import check as check_sql_sensor
from app.services.operators.sql_sensor import execute as execute_sql_sensor
from app.services.operators.ssh import check as check_ssh
from app.services.operators.ssh import execute as execute_ssh
from app.services.operators.timedelta import check as check_timedelta
from app.services.operators.timedelta import execute as execute_timedelta
from app.services.operators.trigger_task import check as check_trigger_task
from app.services.operators.trigger_task import execute as execute_trigger_task
from app.services.operators.types import OperatorOutcome

logger = logging.getLogger("task_orchestrator.worker")

_COMMAND = (ExpandSite(("command",), "command"),)
_CODE = (
    ExpandSite(("code",), "code"),
    ExpandSite(("script",), "plain"),
    ExpandSite(("args", "*"), "plain"),
)
_SQL = (ExpandSite(("sql",), "sql"),)
_SHORT_CIRCUIT = (
    ExpandSite(("template",), "plain"),
    ExpandSite(("value",), "plain"),
    ExpandSite(("sql",), "sql"),
)
_EXPORT = (
    ExpandSite(("sql",), "sql"),
    ExpandSite(("filename",), "plain"),
    ExpandSite(("filename_prefix",), "plain"),
    ExpandSite(("sheets", "*", "sql"), "sql"),
    ExpandSite(("sheets", "*", "name"), "plain"),
)
_FILE_IMPORT = (ExpandSite(("source_path",), "plain"),)
_FILE_COMPRESS = (
    ExpandSite(("source_paths",), "plain"),
    ExpandSite(("source_paths", "*"), "plain"),
    ExpandSite(("output_path",), "plain"),
)
_HTTP = (
    ExpandSite(("path",), "plain"),
    ExpandSite(("headers", "*", "name"), "plain"),
    ExpandSite(("headers", "*", "value"), "plain"),
    ExpandSite(("body",), "plain"),
    ExpandSite(("body_file",), "plain"),
)
_HTTP_SENSOR = (
    ExpandSite(("path",), "plain"),
    ExpandSite(("headers",), "plain"),
    ExpandSite(("headers", "**"), "plain"),
    ExpandSite(("body",), "plain"),
    ExpandSite(("body", "**"), "plain"),
    ExpandSite(("expected_value",), "plain"),
    ExpandSite(("expected_value", "**"), "plain"),
)
_SFTP = (
    ExpandSite(("local_path",), "plain"),
    ExpandSite(("remote_path",), "plain"),
)
_SENSOR = (
    ExpandSite(("remote_path",), "plain"),
    ExpandSite(("match_pattern",), "plain"),
)
_EXTERNAL_SENSOR = (ExpandSite(("external_run_id",), "plain"),)
_TRIGGER_TASK = (
    ExpandSite(("inputs",), "plain"),
    ExpandSite(("inputs", "**"), "plain"),
)
_WAIT = (
    ExpandSite(("target_time",), "plain"),
    ExpandSite(("timezone",), "plain"),
)
_EMAIL = (
    ExpandSite(("to",), "plain"),
    ExpandSite(("cc",), "plain"),
    ExpandSite(("bcc",), "plain"),
    ExpandSite(("subject",), "plain"),
    ExpandSite(("body_html",), "plain"),
    ExpandSite(("attachments",), "plain"),
)

BINDINGS: dict[str, Operator] = {
    "bash": Operator(
        id="bash",
        expand=_COMMAND,
        seat=None,
        check=check_bash,
        run=execute_bash,
    ),
    "python": Operator(
        id="python",
        expand=_CODE,
        seat=None,
        check=check_python,
        run=execute_python,
    ),
    "python_branch": Operator(
        id="python_branch",
        expand=_CODE,
        seat=None,
        check=check_python_branch,
        run=execute_python_branch,
    ),
    "python_sensor": Operator(
        id="python_sensor",
        expand=(ExpandSite(("code",), "code"),),
        seat=None,
        check=check_python_sensor,
        run=execute_python_sensor,
    ),
    "ssh": Operator(
        id="ssh",
        expand=_COMMAND,
        seat=HostSeat(skip_without_command=True),
        check=check_ssh,
        run=execute_ssh,
    ),
    "sql_execute": Operator(
        id="sql_execute",
        expand=_SQL,
        seat=DataSourceSeat(),
        check=check_sql_execute,
        run=execute_sql_execute,
    ),
    "sql_check": Operator(
        id="sql_check",
        expand=_SQL,
        seat=DataSourceSeat(),
        check=check_sql_check,
        run=execute_sql_check,
    ),
    "sql_branch": Operator(
        id="sql_branch",
        expand=_SQL,
        seat=DataSourceSeat(),
        check=check_sql_branch,
        run=execute_sql_branch,
    ),
    "sql_export": Operator(
        id="sql_export",
        expand=_EXPORT,
        seat=DataSourceSeat(),
        check=check_sql_export,
        run=execute_sql_export,
    ),
    "file_import": Operator(
        id="file_import",
        expand=_FILE_IMPORT,
        seat=DataSourceSeat(),
        check=check_file_import,
        run=execute_file_import,
    ),
    "file_compress": Operator(
        id="file_compress",
        expand=_FILE_COMPRESS,
        seat=None,
        check=check_file_compress,
        run=execute_file_compress,
    ),
    "http": Operator(
        id="http",
        expand=_HTTP,
        seat=HttpSeat(),
        check=check_http,
        run=execute_http,
    ),
    "http_sensor": Operator(
        id="http_sensor",
        expand=_HTTP_SENSOR,
        seat=HttpSeat(),
        check=check_http_sensor,
        run=execute_http_sensor,
    ),
    "sftp": Operator(
        id="sftp",
        expand=_SFTP,
        seat=HostSeat(skip_without_command=False),
        check=check_sftp,
        run=execute_sftp,
    ),
    "sftp_sensor": Operator(
        id="sftp_sensor",
        expand=_SENSOR,
        seat=HostSeat(skip_without_command=False),
        check=check_sftp_sensor,
        run=execute_sftp_sensor,
    ),
    "timedelta": Operator(
        id="timedelta",
        expand=_WAIT,
        seat=None,
        check=check_timedelta,
        run=execute_timedelta,
    ),
    "sql_sensor": Operator(
        id="sql_sensor",
        expand=_SQL,
        seat=DataSourceSeat(),
        check=check_sql_sensor,
        run=execute_sql_sensor,
    ),
    "external_task_sensor": Operator(
        id="external_task_sensor",
        expand=_EXTERNAL_SENSOR,
        seat=None,
        check=check_external_task_sensor,
        run=execute_external_task_sensor,
    ),
    "branch": Operator(
        id="branch",
        expand=(),
        seat=None,
        check=check_branch,
        run=execute_branch,
    ),
    "short_circuit": Operator(
        id="short_circuit",
        expand=_SHORT_CIRCUIT,
        seat=DataSourceSeat(only_mode="sql"),
        check=check_short_circuit,
        run=execute_short_circuit,
    ),
    "empty": Operator(
        id="empty",
        expand=(),
        seat=None,
        check=check_empty,
        run=execute_empty,
    ),
    "send_email": Operator(
        id="send_email",
        expand=_EMAIL,
        seat=SmtpSeat(),
        check=check_send_email,
        run=execute_send_email,
    ),
    "trigger_task": Operator(
        id="trigger_task",
        expand=_TRIGGER_TASK,
        seat=None,
        check=check_trigger_task,
        run=execute_trigger_task,
    ),
}

_bound = set(BINDINGS)
_known = set(OPERATORS)
if _bound != _known:
    raise RuntimeError(
        "operator bindings do not match DagVersion.OPERATORS: "
        f"only in bindings {sorted(_bound - _known)}; "
        f"only in OPERATORS {sorted(_known - _bound)}"
    )
if set(BUILTIN_PARAMS) != _known:
    raise RuntimeError(
        "operator parameter contract does not match DagVersion.OPERATORS: "
        f"only in contract {sorted(set(BUILTIN_PARAMS) - _known)}; "
        f"only in OPERATORS {sorted(_known - set(BUILTIN_PARAMS))}"
    )

# The built-ins are registered once, here, where the locked table is complete.
registry.set_builtins(BINDINGS)


def run_operator(ctx: AttemptCtx) -> OperatorOutcome:
    binding = registry.get(ctx.operator)
    if binding is None:
        return refused(
            ctx.log_path,
            ctx.operator,
            f"operator plugin '{ctx.operator}' not found",
        )
    try:
        directory = run_directory(ctx.dag_id, ctx.run_id)
        hand_to_operator(directory)
    except (RunFileError, OperatorIdentityError) as exc:
        return refused(ctx.log_path, ctx.operator, str(exc))
    trace = artifact_trace.begin(directory) if ctx.node_id else None
    before = None if trace is not None else snapshot_run_artifacts(directory)
    try:
        if trace is None:
            return binding.run(replace(ctx, run_dir=directory))
        with trace:
            return binding.run(replace(ctx, run_dir=directory))
    finally:
        if ctx.node_id:
            try:
                if trace is not None:
                    record_run_artifact_producers(
                        directory,
                        trace.finish(),
                        node_id=ctx.node_id,
                        node_name=ctx.node_name or ctx.node_id,
                    )
                else:
                    record_changed_run_artifacts(
                        directory,
                        before if before is not None else {},
                        node_id=ctx.node_id,
                        node_name=ctx.node_name or ctx.node_id,
                    )
            except (OSError, RunFileError):
                logger.exception(
                    "could not record artifact producer for node %s", ctx.node_id
                )


def check_operator(operator: object, config: dict, env: CheckEnv) -> str | None:
    if not isinstance(operator, str):
        return f"operator {operator!r} is not executed in this slice"
    binding = registry.get(operator)
    if binding is None:
        return f"operator {operator!r} is not executed in this slice"
    problem = timeout_error(config)
    if problem:
        return f"{operator}: {problem}"
    return binding.check(config, env)


def expand_sites(operator: object) -> tuple[ExpandSite, ...]:
    if not isinstance(operator, str):
        return ()
    binding = registry.get(operator)
    if binding is None:
        return ()
    return binding.expand
