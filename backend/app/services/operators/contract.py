"""Canonical built-in operator contract.

``OPERATORS`` in ``app.models.dag_version`` is the locked execution set.
``BINDINGS`` in ``app.services.operators.catalog`` binds each id to its check and
run functions. This module adds the descriptive part the API and the frontend
share: label, category, kind, and the scalar parameter surface with defaults,
select options and connection kinds.

``registry.catalog()`` serves these entries from ``/operators/catalog``. The
frontend fallback is generated from the same data (see
``scripts/export_operator_contract.py``), and both test suites compare their
local definitions with the committed contract, so adding an operator or a
parameter on one side without the other fails CI.
"""

from __future__ import annotations

from app.models.dag_version import OPERATORS
from app.services.operators.binding import ParamSpec

# Display order for the palette; a category not listed sorts after these.
CONTRACT_VERSION = 1

BUILTIN_META: dict[str, tuple[str, str, str]] = {
    "bash": ("Bash", "Command", "Run a shell command on the worker."),
    "python": ("Python", "Code", "Run inline or mounted Python."),
    "python_branch": ("Python Branch", "Code", "Run Python and select downstream nodes."),
    "python_sensor": (
        "Python Sensor",
        "Code",
        "Run a Python snippet once per wake until it returns true.",
    ),
    "ssh": ("SSH Command", "Remote", "Run a command on a host over SSH."),
    "sql_execute": ("SQL Execute", "Database", "Run SQL against a data source."),
    "sql_check": (
        "SQL Check",
        "Database",
        "Run a read-only query and fail unless it passes.",
    ),
    "sql_branch": (
        "SQL Branch",
        "Database",
        "Pick a branch from a read-only SQL query.",
    ),
    "sql_export": ("SQL Export", "Database", "Export SQL results to a spreadsheet file."),
    "file_import": (
        "File Import",
        "Database",
        "Import a CSV or XLSX file from the run folder into a database table.",
    ),
    "file_compress": (
        "File Compress",
        "Files",
        "Compress or extract ZIP and GZIP archives in the run folder.",
    ),
    "sql_sensor": (
        "SQL Sensor",
        "Database",
        "Poll a read-only query until it passes.",
    ),
    "http": ("HTTP Request", "Network", "Call an HTTP connection."),
    "http_sensor": (
        "HTTP Sensor",
        "Sensor",
        "Poll an HTTP endpoint until a status, JSON field, or regex matches.",
    ),
    "sftp": ("SFTP Transfer", "Network", "Transfer files over SFTP."),
    "sftp_sensor": ("SFTP Sensor", "Network", "Wait for a remote file to match."),
    "timedelta": (
        "Wait",
        "Control",
        "Wait for a duration, after the schedule time, or until a specific time.",
    ),
    "branch": ("Branch", "Control", "Compare two values and pick true or false."),
    "short_circuit": (
        "Short Circuit",
        "Control",
        "Evaluate a condition and skip all downstream nodes when it is false.",
    ),
    "empty": ("Empty", "Control", "Succeed immediately as a join or anchor."),
    "external_task_sensor": (
        "External Task Sensor",
        "Control",
        "Wait for another task's run or node to reach a state.",
    ),
    "send_email": ("Send Email", "Messaging", "Send an email through SMTP."),
    "trigger_task": (
        "Trigger Task",
        "Control",
        "Trigger another task's active published version and optionally wait for it.",
    ),
}

# ``branch`` selects downstream edges; ``sensor`` parks and wakes. Everything
# else is a standard node. The frontend uses the same values for its fallback
# entries and for plugin manifests.
BUILTIN_KINDS: dict[str, str] = {
    "branch": "branch",
    "python_branch": "branch",
    "sql_branch": "branch",
    "short_circuit": "branch",
    "python_sensor": "sensor",
    "http_sensor": "sensor",
    "sftp_sensor": "sensor",
    "sql_sensor": "sensor",
    "external_task_sensor": "sensor",
}

# Select options. These are the values the operator check functions accept; the
# frontend exports the same arrays and a contract test pins both sides.
CONTRACT_ENUMS: dict[str, tuple[object, ...]] = {
    "branch_ops": ("==", "!=", ">", ">=", "<", "<="),
    "right_kinds": ("number", "string", "bool"),
    "export_formats": ("csv", "xlsx"),
    "csv_encodings": ("utf-8-sig", "utf-8"),
    "file_import_formats": ("auto", "csv", "xlsx"),
    "file_import_write_modes": ("append", "truncate_insert"),
    "file_compress_actions": ("compress", "extract"),
    "file_compress_formats": ("zip", "gzip"),
    "http_methods": ("GET", "POST", "PUT", "PATCH", "DELETE"),
    "http_sensor_methods": ("GET", "HEAD", "POST"),
    "http_sensor_check_modes": ("status_only", "json_path_equals", "regex"),
    "body_sources": ("text", "file"),
    "sftp_directions": ("put", "get"),
    "python_modes": ("inline", "file"),
    "wait_modes": ("duration", "relative_schedule", "target_time"),
    "sql_branch_modes": ("boolean", "node_id"),
    "sql_check_modes": ("truthy", "row_exists"),
    "short_circuit_modes": ("xcom", "template", "sql"),
    "short_circuit_comparators": (
        "truthy",
        "equals",
        "not_equals",
        "gt",
        "gte",
        "lt",
        "lte",
        "contains",
        "non_empty",
    ),
    "sql_fetch_modes": ("none", "scalar", "first_row"),
    "sql_sensor_conditions": ("truthy", "row_exists"),
    "external_match_modes": ("aligned_schedule", "latest_within_window", "exact_run_id"),
    "external_sensor_states": (
        "queued",
        "running",
        "rescheduled",
        "success",
        "failed",
        "cancelled",
    ),
    "trigger_on_conflicts": ("fail", "wait"),
}


def _text(name: str, label: str, *, required: bool = False, templateable: bool = True) -> ParamSpec:
    return ParamSpec(
        name=name,
        label=label,
        type="text",
        required=required,
        default="",
        templateable=templateable,
    )


def _string(
    name: str,
    label: str,
    *,
    default: str | None = "",
    required: bool = False,
    templateable: bool = True,
    description: str = "",
) -> ParamSpec:
    return ParamSpec(
        name=name,
        label=label,
        type="string",
        required=required,
        default=default,
        templateable=templateable,
        description=description,
    )


def _number(name: str, label: str, default: float | int | None, *, required: bool = False) -> ParamSpec:
    return ParamSpec(name=name, label=label, type="number", required=required, default=default)


def _boolean(name: str, label: str, default: bool | None) -> ParamSpec:
    return ParamSpec(name=name, label=label, type="boolean", default=default)


def _select(
    name: str,
    label: str,
    enum: str,
    default: object | None,
    *,
    required: bool = False,
) -> ParamSpec:
    return ParamSpec(
        name=name,
        label=label,
        type="select",
        required=required,
        default=default,
        options=CONTRACT_ENUMS[enum],
    )


def _connection(name: str, label: str, kind: str) -> ParamSpec:
    return ParamSpec(
        name=name,
        label=label,
        type="connection",
        required=True,
        default="",
        connection_kind=kind,
    )


BUILTIN_PARAMS: dict[str, tuple[ParamSpec, ...]] = {
    "bash": (
        ParamSpec(name="command", label="Command", type="text", required=True, default="", templateable=True),
    ),
    "python": (
        _select("mode", "Mode", "python_modes", "inline"),
        _text("code", "Code"),
        _string("script", "Script", default=None),
        _boolean("keep_working_directory", "Keep working directory", None),
    ),
    "python_branch": (
        _select("mode", "Mode", "python_modes", "inline"),
        _text("code", "Code"),
        _string("script", "Script", default=None),
        _boolean("keep_working_directory", "Keep working directory", None),
    ),
    "python_sensor": (
        _text("code", "Code"),
        _number("poke_interval_seconds", "Poke interval seconds", 30),
        _boolean("soft_fail", "Soft fail", False),
    ),
    "ssh": (
        _connection("host", "Host", "host"),
        _text("command", "Command"),
    ),
    "sql_execute": (
        _connection("data_source", "Data source", "data_source"),
        _text("sql", "SQL"),
        _select("fetch_mode", "Fetch mode", "sql_fetch_modes", "none"),
        _boolean("allow_multi_statement", "Allow multiple statements", False),
        _boolean("autocommit", "Autocommit", False),
    ),
    "sql_check": (
        _connection("data_source", "Data source", "data_source"),
        _text("sql", "SQL"),
        _select("check_mode", "Check mode", "sql_check_modes", "truthy"),
    ),
    "sql_branch": (
        _connection("data_source", "Data source", "data_source"),
        _text("sql", "SQL"),
        _select("mode", "Mode", "sql_branch_modes", "boolean"),
    ),
    "sql_export": (
        _connection("data_source", "Data source", "data_source"),
        _select("format", "Format", "export_formats", "csv"),
        _text("sql", "SQL"),
        _select("encoding", "Encoding", "csv_encodings", "utf-8-sig"),
        _string("filename", "Filename", default=None),
        _boolean("allow_download", "Allow download", True),
    ),
    "file_import": (
        _connection("data_source", "Data source", "data_source"),
        _string("source_path", "Source path", required=True),
        _select("file_format", "File format", "file_import_formats", "auto"),
        _string("sheet_name", "Sheet name", default=None, templateable=False),
        _string("delimiter", "Delimiter", default=",", templateable=False),
        _string("encoding", "Encoding", default="utf-8", templateable=False),
        _string("target_table", "Target table", required=True, templateable=False),
        _select("write_mode", "Write mode", "file_import_write_modes", "append"),
        ParamSpec(
            name="column_mapping",
            label="Column mapping",
            type="text",
            required=False,
            default=None,
            templateable=False,
        ),
        _number("batch_size", "Batch size", 1000),
        _number("max_rows", "Max rows", 100000),
    ),
    "file_compress": (
        _select("action", "Action", "file_compress_actions", "compress"),
        _select("format", "Format", "file_compress_formats", "zip"),
        _string("source_paths", "Source paths", required=True),
        _string("output_path", "Output path", required=True),
        _boolean("overwrite", "Overwrite", True),
        _boolean("allow_download", "Allow download", True),
    ),
    "sql_sensor": (
        _connection("data_source", "Data source", "data_source"),
        _text("sql", "SQL"),
        _number("poke_interval_seconds", "Poke interval seconds", 30),
        _select("success_condition", "Success condition", "sql_sensor_conditions", "truthy"),
        _boolean("fail_on_empty", "Fail on empty", False),
        _boolean("soft_fail", "Soft fail", False),
    ),
    "http": (
        _connection("http_connection", "HTTP connection", "http_connection"),
        _select("method", "Method", "http_methods", "GET"),
        _string("path", "Path"),
        _select("body_source", "Body source", "body_sources", "text"),
        _text("body", "Body"),
        _string("body_file", "Body file", default=None),
        _string("expected_status", "Expected status", default="2xx"),
        _boolean("allow_download", "Allow download", True),
    ),
    "http_sensor": (
        _connection("http_connection", "HTTP connection", "http_connection"),
        _select("method", "Method", "http_sensor_methods", "GET"),
        _string("path", "Path"),
        _text("body", "Body"),
        _string("expected_status", "Expected status", default="200"),
        _select(
            "response_check_mode",
            "Response check mode",
            "http_sensor_check_modes",
            "status_only",
        ),
        _string("json_path", "JSON path", default="", templateable=False),
        _text("expected_value", "Expected value"),
        _text("pattern", "Pattern", templateable=False),
        _number("poke_interval_seconds", "Poke interval seconds", 30),
        _number("request_timeout_seconds", "Request timeout seconds", 15),
    ),
    "sftp": (
        _connection("host", "Host", "host"),
        _select("direction", "Direction", "sftp_directions", "put"),
        _string("local_path", "Local path"),
        _string("remote_path", "Remote path"),
        _boolean("allow_download", "Allow download", True),
    ),
    "sftp_sensor": (
        _connection("host", "Host", "host"),
        _string("remote_path", "Remote path"),
        _string("match_pattern", "Match pattern"),
    ),
    "timedelta": (
        _number("seconds", "Seconds", 1),
        _select("mode", "Mode", "wait_modes", None),
        _number("offset_seconds", "Offset seconds", None),
        _string("target_time", "Target time", default=None),
        _string("timezone", "Timezone", default=None),
    ),
    "branch": (
        _string("left_node", "Left node"),
        _string("left_field", "Left field"),
        _select("op", "Operator", "branch_ops", "=="),
        _string("right", "Right"),
        _select("right_kind", "Right kind", "right_kinds", "string"),
    ),
    "short_circuit": (
        _select("mode", "Mode", "short_circuit_modes", "xcom"),
        _string("upstream_node_id", "Upstream node", templateable=False),
        _string("key", "XCom key", templateable=False),
        _select("comparator", "Comparator", "short_circuit_comparators", "truthy"),
        _string("template", "Value template"),
        _string("value", "Compare value"),
        _connection("data_source", "Data source", "data_source"),
        _text("sql", "SQL"),
        _select("check_mode", "Check mode", "sql_check_modes", "truthy"),
    ),
    "empty": (),
    "external_task_sensor": (
        _string("external_dag_id", "External task"),
        _string("external_node_id", "External node"),
        _select("match_mode", "Match mode", "external_match_modes", "aligned_schedule"),
        _number("offset_seconds", "Offset seconds", 0),
        _number("tolerance_seconds", "Tolerance seconds", 300),
        _number("window_seconds", "Window seconds", 86400),
        _number("poke_interval_seconds", "Poke interval seconds", 30),
        _boolean("soft_fail", "Soft fail", False),
    ),
    "send_email": (
        _connection("smtp_connection", "SMTP connection", "smtp_connection"),
        _string("to", "To"),
        _string("cc", "Cc"),
        _string("bcc", "Bcc"),
        _string("subject", "Subject"),
        _text("body_html", "Body HTML"),
        _string("attachments", "Attachments"),
    ),
    "trigger_task": (
        _string("target_dag_id", "Target task"),
        _boolean("wait_for_completion", "Wait for completion", True),
        _number("poke_interval_seconds", "Poke interval seconds", 15),
        _select("on_conflict", "On conflict", "trigger_on_conflicts", "fail"),
        _boolean("propagate_failure", "Propagate failure", True),
    ),
}


def builtin_operator_ids() -> tuple[str, ...]:
    """The contract's ids in the same order as ``DagVersion.OPERATORS``."""
    return OPERATORS


def builtin_params(operator_id: str) -> tuple[ParamSpec, ...]:
    """The declared scalar params for one built-in operator."""
    return BUILTIN_PARAMS.get(operator_id, ())


def _param_dict(param: ParamSpec) -> dict[str, object]:
    payload = param.as_dict()
    # JSON has no tuples; make the snapshot stable for both test suites.
    payload["options"] = list(param.options)
    return payload


def contract_snapshot() -> dict[str, object]:
    """The JSON payload shared with the frontend fallback and both test suites."""
    operators: list[dict[str, object]] = []
    for operator_id in OPERATORS:
        label, category, description = BUILTIN_META[operator_id]
        operators.append(
            {
                "id": operator_id,
                "label": label,
                "category": category,
                "description": description,
                "kind": BUILTIN_KINDS.get(operator_id, "standard"),
                "params": [
                    _param_dict(param) for param in builtin_params(operator_id)
                ],
            }
        )
    return {
        "version": CONTRACT_VERSION,
        "operators": operators,
        "enums": {
            name: list(values) for name, values in CONTRACT_ENUMS.items()
        },
    }
