"""Custom operator plugins: isolated manifest parsing and sandboxed execution.

A plugin is a Python file (or a package directory) under
``TASKOPS_PLUGINS_DIR``. It exposes a ``MANIFEST`` mapping and a callable
``run(params, ctx)`` (or ``execute``). Neither the manifest nor the entry point
is ever executed in the API process:

* ``read_manifest`` runs a short-lived, rlimited child interpreter and reads a
  single sentinel line. A broken plugin only becomes one entry in the scan
  error list.
* ``execute`` reuses the exact ``python`` operator sandbox: a new ``python -I``
  process, the parent-side ``ConnectionBroker``, ``LogMasker``, ``CancelWatch``,
  timeout, process group, and rlimits. The plugin can therefore call
  ``taskops.get_connection``, ``get_xcom``, ``push_xcom``, and ``get_context``.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

from app.config import get_settings
from app.database import get_session_factory
from app.services.cancel_watch import kill_process_group
from app.services.connection_refs import CONNECTION_KINDS
from app.services.credentials import (
    find_data_source,
    find_host,
    find_http_connection,
    find_smtp_connection,
)
from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv, ParamSpec
from app.services.operators.identity import OperatorIdentityError, operator_popen_kwargs
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    failed_message,
    refused,
    running_message,
    skipped_message,
    started_message,
)
from app.services.operators.process_group import (
    Budget,
    kept_env,
    rlimit_preexec,
)
from app.services.operators.python import run_python
from app.services.operators.python_script import (
    BranchOutputError,
    branch_output_from_log,
    injected_env,
    with_context_env,
)
from app.services.operators.sensor_common import (
    SensorConfigRejected,
    bounded_interval,
    first_round,
    poke_timeout,
    read_result,
    result_path,
    soft_fail_flag,
)
from app.services.operators.types import OperatorOutcome
from app.services.python_sdk.broker import taskops_sdk_root
from app.services.reschedule import remaining_timeout
from app.services.workdirs import OUTSIDE_WORKDIR, OutsideWorkdir, attempt_dir

MANIFEST_SENTINEL = "__TASKOPS_MANIFEST__"
PLUGIN_ID = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]{0,63}$")
PARAM_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
CONNECTION_KINDS = ("data_source", "host", "http_connection", "smtp_connection")
PARAM_TYPES = ("string", "text", "number", "boolean", "select", "connection")
PLUGIN_KINDS = ("standard", "branch", "sensor")

_PROBE = """\
import importlib.util, json, os, sys

path = sys.argv[1]
root = sys.argv[2]
sdk = sys.argv[3]
package = os.environ.get("TASKOPS_PLUGIN_PACKAGE", "")
sys.path.insert(0, root)
sys.path.insert(0, os.path.dirname(path))
# No broker is opened for a manifest probe, but the SDK itself is importable
# so a plugin author can keep ``from taskops import ...`` at module top level.
sys.path.insert(0, sdk)
if package:
    spec = importlib.util.spec_from_file_location(
        package, path, submodule_search_locations=[os.path.dirname(path)]
    )
else:
    spec = importlib.util.spec_from_file_location("taskops_manifest_probe", path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
manifest = getattr(module, "MANIFEST", None)
print("\\n%s" + json.dumps(manifest, ensure_ascii=False, default=str))
""" % MANIFEST_SENTINEL

# The plugin entry point is loaded after the shared bootstrap has already put
# the taskops SDK on sys.path and published the broker file descriptor. Only
# the plugin path, its import root, and the rendered parameter JSON travel in
# the environment; no credential ever does.
_ENTRY = """\
import importlib.util, json, os, sys

path = os.environ["TASKOPS_PLUGIN_FILE"]
root = os.environ["TASKOPS_PLUGIN_ROOT"]
package = os.environ.get("TASKOPS_PLUGIN_PACKAGE", "")
sys.path.insert(0, root)
sys.path.insert(0, os.path.dirname(path))
if package:
    spec = importlib.util.spec_from_file_location(
        package, path, submodule_search_locations=[os.path.dirname(path)]
    )
else:
    spec = importlib.util.spec_from_file_location("taskops_plugin_entry", path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

import taskops

_KIND = __KIND__

class _Context:
    def __init__(self, data, params):
        self._data = data
        self.params = params

    def __getattr__(self, name):
        try:
            return self._data[name]
        except KeyError:
            raise AttributeError(name) from None

    def get_context(self):
        return dict(self._data)

    def get_xcom(self, *args, **kwargs):
        return taskops.get_xcom(*args, **kwargs)

    def push_xcom(self, *args, **kwargs):
        return taskops.push_xcom(*args, **kwargs)

    def get_connection(self, *args, **kwargs):
        return taskops.get_connection(*args, **kwargs)

params = json.loads(os.environ.get("TASKOPS_PLUGIN_PARAMS", "{}"))
context = _Context(taskops.get_context(), params)

if _KIND == "sensor":
    entry = getattr(module, "poke", None)
    result_path = os.environ["TASKOPS_SENSOR_RESULT"]
    if not callable(entry):
        with open(result_path, "w", encoding="utf-8") as handle:
            json.dump({"error": "missing poke"}, handle)
        raise RuntimeError("sensor plugin does not define poke(context)")
    result = entry(context)
    with open(result_path, "w", encoding="utf-8") as handle:
        json.dump(
            {"ready": bool(result), "result_type": type(result).__name__},
            handle,
            ensure_ascii=False,
        )
else:
    entry = getattr(module, "run", None)
    if not callable(entry):
        entry = getattr(module, "execute", None)
    if not callable(entry):
        raise RuntimeError("plugin does not define run(params, ctx)")
    result = entry(params, context)
    if _KIND == "branch" and result is not None:
        print("\\nBRANCH " + json.dumps(result, ensure_ascii=False, default=str))
"""


class ManifestError(Exception):
    """A plugin manifest is missing or invalid. The message is safe to show."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class PluginSpec:
    operator_id: str
    path: Path
    root: Path
    package: str | None
    kind: str
    params: tuple[ParamSpec, ...]


def package_name(directory: Path) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_]", "_", directory.name)
    if not cleaned or cleaned[0].isdigit():
        cleaned = f"plugin_{cleaned}"
    return f"taskops_plugin_{cleaned}"


def read_manifest(path: Path, root: Path, package: str | None) -> object:
    """Parse ``MANIFEST`` in a separate interpreter with a short deadline.

    The child gets the same operator rlimits and dropped account as a task
    node, so a manifest that loops, allocates, or prints cannot take the API
    down. Only the last sentinel line is read back.
    """
    timeout = float(get_settings().plugin_manifest_timeout_seconds)
    env = kept_env({"TASKOPS_PLUGIN_PACKAGE": package or ""})
    try:
        process = subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-c",
                _PROBE,
                str(path),
                str(root),
                taskops_sdk_root(),
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=str(root),
            env=env,
            start_new_session=True,
            preexec_fn=rlimit_preexec(Budget.start(timeout)),
            **operator_popen_kwargs(),
        )
    except (OSError, OperatorIdentityError) as exc:
        raise ManifestError(_short(str(exc) or "manifest probe failed to start")) from None
    try:
        stdout, stderr = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        kill_process_group(process.pid)
        try:
            process.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            pass
        raise ManifestError("manifest probe timed out") from None
    for line in reversed(stdout.decode("utf-8", "replace").splitlines()):
        if not line.startswith(MANIFEST_SENTINEL):
            continue
        try:
            return json.loads(line[len(MANIFEST_SENTINEL) :])
        except json.JSONDecodeError:
            raise ManifestError("manifest is not valid JSON") from None
    detail = _last_line(stderr.decode("utf-8", "replace"))
    if process.returncode:
        raise ManifestError(detail or f"manifest probe exited {process.returncode}")
    raise ManifestError(detail or "manifest is missing")


def validate_manifest(raw: object) -> tuple[str, dict[str, object], tuple[ParamSpec, ...]]:
    """Validate the public manifest shape and normalise parameter defaults."""
    if not isinstance(raw, dict):
        raise ManifestError("MANIFEST must be a mapping")
    plugin_id = raw.get("id")
    if not isinstance(plugin_id, str) or PLUGIN_ID.fullmatch(plugin_id.strip()) is None:
        raise ManifestError("MANIFEST id must match [A-Za-z_][A-Za-z0-9_-]{0,63}")
    plugin_id = plugin_id.strip()
    label = raw.get("label")
    if label is None:
        label = plugin_id
    if not isinstance(label, str) or not label.strip():
        raise ManifestError("MANIFEST label must be a non-empty string")
    category = raw.get("category", "Custom")
    if not isinstance(category, str) or not category.strip():
        raise ManifestError("MANIFEST category must be a non-empty string")
    description = raw.get("description", "")
    if not isinstance(description, str):
        raise ManifestError("MANIFEST description must be a string")
    icon = raw.get("icon", "")
    if not isinstance(icon, str):
        raise ManifestError("MANIFEST icon must be a string")
    kind = raw.get("kind", "standard")
    if kind not in PLUGIN_KINDS:
        raise ManifestError("MANIFEST kind must be standard, branch, or sensor")
    params = _params(raw.get("params", []))
    manifest = {
        "id": plugin_id,
        "label": label.strip(),
        "category": category.strip(),
        "description": description,
        "icon": icon,
        "kind": kind,
        "params": [param.as_dict() for param in params],
    }
    return plugin_id, manifest, params


def _contains_template(value: object) -> bool:
    """Return True when a string or nested container holds template syntax."""
    if isinstance(value, str):
        return "{{" in value or "}}" in value
    if isinstance(value, dict):
        return any(
            _contains_template(key) or _contains_template(item)
            for key, item in value.items()
        )
    if isinstance(value, (list, tuple)):
        return any(_contains_template(item) for item in value)
    return False


def _params(raw: object) -> tuple[ParamSpec, ...]:
    if raw is None:
        return ()
    if not isinstance(raw, list):
        raise ManifestError("MANIFEST params must be a list")
    seen: set[str] = set()
    params: list[ParamSpec] = []
    for item in raw:
        if not isinstance(item, dict):
            raise ManifestError("each param must be a mapping")
        name = item.get("name")
        if not isinstance(name, str) or PARAM_NAME.fullmatch(name.strip()) is None:
            raise ManifestError("param name must match [A-Za-z_][A-Za-z0-9_]{0,63}")
        name = name.strip()
        if name in seen:
            raise ManifestError(f"duplicate param name: {name}")
        seen.add(name)
        label = item.get("label", name)
        if not isinstance(label, str) or not label.strip():
            raise ManifestError(f"param {name} label must be a non-empty string")
        param_type = item.get("type", "string")
        if param_type not in PARAM_TYPES:
            raise ManifestError(f"param {name} type must be one of {', '.join(PARAM_TYPES)}")
        required = item.get("required", False)
        if not isinstance(required, bool):
            raise ManifestError(f"param {name} required must be a boolean")
        options = item.get("options", [])
        if not isinstance(options, list):
            raise ManifestError(f"param {name} options must be a list")
        connection_kind = item.get("connection_kind")
        if param_type == "connection" and connection_kind not in (None, ""):
            if connection_kind not in CONNECTION_KINDS:
                raise ManifestError(
                    f"param {name} connection_kind must be one of "
                    f"{', '.join(CONNECTION_KINDS)}"
                )
        elif param_type != "connection":
            connection_kind = None
        templateable = item.get("templateable")
        if templateable is None:
            templateable = param_type in ("string", "text")
        if not isinstance(templateable, bool):
            raise ManifestError(f"param {name} templateable must be a boolean")
        # A connection reference must stay a fixed name or id. If it were
        # rendered through templates, an editor could hide a foreign-team id
        # inside {{ var.* }} / {{ input.* }} and bypass the static scope check.
        if param_type == "connection" and templateable:
            raise ManifestError(f"param {name} type connection cannot be templateable")
        default = item.get("default")
        if param_type == "connection":
            if _contains_template(default):
                raise ManifestError(
                    f"param {name} connection default cannot contain a template"
                )
            if default is not None and (
                isinstance(default, bool) or not isinstance(default, (str, int))
            ):
                raise ManifestError(
                    f"param {name} connection default must be a connection name or id"
                )
        description = item.get("description", "")
        if not isinstance(description, str):
            raise ManifestError(f"param {name} description must be a string")
        params.append(
            ParamSpec(
                name=name,
                label=label.strip(),
                type=param_type,
                required=required,
                default=default,
                options=tuple(options),
                connection_kind=connection_kind or None,
                templateable=templateable,
                description=description,
            )
        )
    return tuple(params)


def declared_connection_params(raw: object) -> tuple[ParamSpec, ...]:
    """Connection parameters a raw manifest declares, even when invalid.

    A manifest that fails validation is never executable, but its declared
    connection parameter names still count as reference keys. That keeps
    save/publish and execution admission able to reject a definition hiding a
    template or foreign reference behind an invalid plugin id.
    """
    if not isinstance(raw, dict):
        return ()
    items = raw.get("params")
    if not isinstance(items, list):
        return ()
    found: list[ParamSpec] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        name = item.get("name")
        if not isinstance(name, str) or PARAM_NAME.fullmatch(name.strip()) is None:
            continue
        name = name.strip()
        if name in seen or item.get("type", "string") != "connection":
            continue
        seen.add(name)
        kind = item.get("connection_kind")
        if kind not in CONNECTION_KINDS:
            kind = None
        found.append(
            ParamSpec(
                name=name,
                label=name,
                type="connection",
                connection_kind=kind,
            )
        )
    return tuple(found)


def resolve_plugin_file(spec: PluginSpec) -> Path:
    """Re-check the plugin path at execution time.

    The scan already rejected a symlink that escaped the root. A file replaced
    by a symlink after the scan is rejected again here, before the interpreter
    starts.
    """
    try:
        root = spec.root.resolve(strict=True)
        resolved = spec.path.resolve(strict=True)
    except (OSError, RuntimeError):
        raise ManifestError("plugin file is missing") from None
    if not resolved.is_relative_to(root):
        raise ManifestError("plugin path escapes the plugins directory")
    if not resolved.is_file() or resolved.suffix != ".py":
        raise ManifestError("plugin file is missing")
    return resolved


def execute(spec: PluginSpec, ctx: AttemptCtx) -> OperatorOutcome:
    try:
        path = resolve_plugin_file(spec)
    except ManifestError:
        return refused(
            ctx.log_path,
            spec.operator_id,
            f"operator plugin '{spec.operator_id}' not found",
        )
    params = {
        param.name: ctx.config.get(param.name, param.default)
        for param in spec.params
    }
    try:
        payload = json.dumps(params, ensure_ascii=False, default=str)
    except (TypeError, ValueError):
        append_log(
            ctx.log_path,
            failed_message(spec.operator_id, "plugin parameters are not JSON"),
            level="ERROR",
        )
        return OperatorOutcome("failed", "plugin parameters are not JSON", retryable=False)
    keep = ctx.config.get("keep_working_directory") is True
    # Same injected environment the ``python`` operator gives its child:
    # direct-parent XCom JSON and the direct downstream ids. Without this,
    # ``taskops.get_xcom`` silently returns its default inside a plugin.
    injected = injected_env(
        parents=ctx.parents,
        typed=ctx.typed,
        downstream=ctx.downstream,
    )
    extra_env = {
        **injected,
        "TASKOPS_PLUGIN_FILE": str(path),
        "TASKOPS_PLUGIN_ROOT": str(spec.root),
        "TASKOPS_PLUGIN_PACKAGE": spec.package or "",
        "TASKOPS_PLUGIN_PARAMS": payload,
    }
    source = _ENTRY.replace("__KIND__", repr(spec.kind))
    if spec.kind == "sensor":
        return _execute_sensor(spec, ctx, source, extra_env, keep)
    try:
        with attempt_dir(ctx.dag_id, ctx.attempt_id, ctx.node_id, keep=keep) as cwd:
            ran = run_python(
                source=source,
                log_path=ctx.log_path,
                cancel=ctx.cancel,
                timeout_seconds=ctx.timeout_seconds,
                cwd=cwd,
                extra_env=with_context_env(
                    extra_env,
                    run_id=ctx.run_id,
                    dag_id=ctx.dag_id,
                    attempt_id=ctx.attempt_id,
                    node_id=ctx.node_id,
                    mode="plugin",
                    workdir=cwd,
                    run_dir=str(ctx.run_dir),
                    attempt=ctx.attempt,
                    retry_index=ctx.retry_index,
                    macros=ctx.macros,
                ),
                operator=spec.operator_id,
                run_dir=ctx.run_dir,
                allowed_connection_team_ids=ctx.allowed_connection_team_ids,
                local_variables=ctx.local_variables,
            )
    except OutsideWorkdir:
        append_log(ctx.log_path, OUTSIDE_WORKDIR, level="ERROR")
        return OperatorOutcome("failed", OUTSIDE_WORKDIR)
    if ran.status != "success" or spec.kind != "branch":
        return ran
    try:
        selection = branch_output_from_log(ctx.log_path, tuple(ctx.downstream))
    except BranchOutputError as exc:
        append_log(ctx.log_path, failed_message(spec.operator_id, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=False)
    chosen = list(selection.node_ids)
    append_log(
        ctx.log_path,
        f"branch selected {json.dumps(chosen, ensure_ascii=False)}",
        level="INFO",
    )
    return OperatorOutcome(
        "success",
        "selected " + (",".join(chosen) if chosen else "none"),
        selected_downstream=tuple(chosen),
    )


def _execute_sensor(
    spec: PluginSpec,
    ctx: AttemptCtx,
    source: str,
    extra_env: dict[str, str],
    keep: bool,
) -> OperatorOutcome:
    """Run a ``kind: sensor`` plugin with the built-in sensor contract."""
    try:
        interval = bounded_interval(ctx.config.get("poke_interval_seconds"))
        soft_fail = soft_fail_flag(ctx.config.get("soft_fail"))
    except SensorConfigRejected as exc:
        return refused(ctx.log_path, spec.operator_id, exc.reason)
    first = first_round(ctx.sensor_state)
    if first:
        append_log(ctx.log_path, started_message(spec.operator_id), level="INFO")
        append_log(
            ctx.log_path,
            running_message(spec.operator_id, "poke(context)"),
            level="INFO",
        )
    if ctx.node_mode or ctx.preview:
        return _poke_sensor_once(
            spec, ctx, source, extra_env, keep, interval, soft_fail
        )
    started = ctx.first_started_at or datetime.now(timezone.utc)
    while True:
        if ctx.cancel.cancelled:
            append_log(ctx.log_path, cancelled_message(spec.operator_id), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")
        remaining = remaining_timeout(
            started,
            ctx.timeout_seconds,
            now=datetime.now(timezone.utc),
        )
        if remaining is not None and remaining <= 0:
            return _sensor_timeout(spec, ctx, soft_fail)
        outcome = _poke_sensor_once(
            spec, ctx, source, extra_env, keep, interval, soft_fail
        )
        if outcome.status != "reschedule":
            return outcome
        wait_for = interval
        if remaining is not None:
            wait_for = min(wait_for, remaining)
        if ctx.cancel.wait(max(0.0, wait_for)):
            append_log(ctx.log_path, cancelled_message(spec.operator_id), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")


def _poke_sensor_once(
    spec: PluginSpec,
    ctx: AttemptCtx,
    source: str,
    extra_env: dict[str, str],
    keep: bool,
    interval: float,
    soft_fail: bool,
) -> OperatorOutcome:
    timeout = poke_timeout(ctx)
    if timeout is not None and timeout <= 0:
        return _sensor_timeout(spec, ctx, soft_fail)
    payload: dict | None = None
    try:
        with attempt_dir(ctx.dag_id, ctx.attempt_id, ctx.node_id, keep=keep) as cwd:
            target = result_path(cwd)
            target.unlink(missing_ok=True)
            try:
                ran = run_python(
                    source=source,
                    log_path=ctx.log_path,
                    cancel=ctx.cancel,
                    timeout_seconds=timeout,
                    cwd=cwd,
                    extra_env=with_context_env(
                        {
                            **extra_env,
                            "TASKOPS_SENSOR_RESULT": str(target),
                        },
                        run_id=ctx.run_id,
                        dag_id=ctx.dag_id,
                        attempt_id=ctx.attempt_id,
                        node_id=ctx.node_id,
                        mode="plugin_sensor",
                        workdir=cwd,
                        run_dir=str(ctx.run_dir),
                        attempt=ctx.attempt,
                        retry_index=ctx.retry_index,
                        macros=ctx.macros,
                    ),
                    operator=spec.operator_id,
                    run_dir=ctx.run_dir,
                    announce=False,
                    allowed_connection_team_ids=ctx.allowed_connection_team_ids,
                    local_variables=ctx.local_variables,
                )
                payload = read_result(target)
            finally:
                target.unlink(missing_ok=True)
    except OutsideWorkdir:
        append_log(ctx.log_path, OUTSIDE_WORKDIR, level="ERROR")
        return OperatorOutcome("failed", OUTSIDE_WORKDIR)
    if ran.status == "cancelled":
        append_log(ctx.log_path, cancelled_message(spec.operator_id), level="WARN")
        return ran
    if ran.status == "skipped":
        return ran
    if ran.status == "failed":
        if ran.message == "timeout":
            return _sensor_timeout(spec, ctx, soft_fail)
        if isinstance(payload, dict) and payload.get("error") == "missing poke":
            append_log(
                ctx.log_path,
                failed_message(spec.operator_id, "sensor plugin must define poke(context)"),
                level="ERROR",
            )
            return OperatorOutcome(
                "failed", "sensor plugin must define poke(context)", retryable=False
            )
        append_log(
            ctx.log_path,
            failed_message(spec.operator_id, "sensor poke raised an exception"),
            level="ERROR",
        )
        return ran
    marker = payload
    if marker is None:
        append_log(
            ctx.log_path,
            failed_message(spec.operator_id, "sensor poke did not report a result"),
            level="ERROR",
        )
        return OperatorOutcome(
            "failed", "sensor poke did not report a result", retryable=False
        )
    if marker.get("ready") is not True:
        summary = "condition not met yet"
        return OperatorOutcome(
            "reschedule",
            summary,
            wake_at=datetime.now(timezone.utc) + timedelta(seconds=interval),
            sensor_state={},
            summary=summary,
            soft_fail=soft_fail,
            retryable=False,
        )
    append_log(
        ctx.log_path,
        exited_message(spec.operator_id, 0, "condition met"),
        level="INFO",
    )
    return OperatorOutcome("success", "completed")


def _sensor_timeout(
    spec: PluginSpec, ctx: AttemptCtx, soft_fail: bool
) -> OperatorOutcome:
    if soft_fail:
        append_log(ctx.log_path, skipped_message("timeout; soft_fail"), level="INFO")
        return OperatorOutcome("skipped", "timeout", retryable=False)
    append_log(
        ctx.log_path,
        failed_message(spec.operator_id, "timeout; deadline reached"),
        level="ERROR",
    )
    return OperatorOutcome("failed", "timeout", retryable=False)


def check(spec: PluginSpec, config: dict, _env: CheckEnv) -> str | None:
    for param in spec.params:
        value = config.get(param.name, param.default)
        if _empty(value):
            if param.required:
                return f"{spec.operator_id}: {param.name} is required"
            continue
        if param.type in ("string", "text"):
            if not isinstance(value, str):
                return f"{spec.operator_id}: {param.name} must be text"
        elif param.type == "number":
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                return f"{spec.operator_id}: {param.name} must be a number"
        elif param.type == "boolean":
            if not isinstance(value, bool):
                return f"{spec.operator_id}: {param.name} must be a boolean"
        elif param.type == "select":
            if param.options and value not in param.options:
                return f"{spec.operator_id}: {param.name} is not one of the allowed options"
        elif param.type == "connection":
            if isinstance(value, bool) or not isinstance(value, (str, int)):
                return f"{spec.operator_id}: {param.name} must name a connection"
            if not _connection_exists(value, param.connection_kind):
                kind = _CONNECTION_LABELS.get(param.connection_kind, "connection")
                return f"{spec.operator_id}: {param.name} {kind} not found"
    if spec.kind == "sensor":
        try:
            bounded_interval(config.get("poke_interval_seconds"))
            soft_fail_flag(config.get("soft_fail"))
        except SensorConfigRejected as exc:
            return f"{spec.operator_id}: {exc.reason}"
    return None


_CONNECTION_FINDERS = {
    "data_source": find_data_source,
    "host": find_host,
    "http_connection": find_http_connection,
    "smtp_connection": find_smtp_connection,
}

_CONNECTION_LABELS = {
    "data_source": "data source",
    "host": "host",
    "http_connection": "http connection",
    "smtp_connection": "smtp connection",
}


def _connection_exists(ref: str | int, kind: str | None) -> bool:
    """Resolve a plugin connection parameter against the saved connections.

    ``kind`` comes from the manifest's ``connection_kind``. Without it, the
    parameter may name any of the four connection tables, matching the runtime
    resolver used for a plugin seat.
    """
    kinds = (kind,) if kind else CONNECTION_KINDS
    with get_session_factory()() as session:
        for candidate in kinds:
            finder = _CONNECTION_FINDERS.get(candidate)
            if finder is not None and finder(session, ref) is not None:
                return True
    return False


def _empty(value: object) -> bool:
    return value is None or value == "" or value == []


def _short(text: str, limit: int = 240) -> str:
    line = " ".join(text.split())
    return line[:limit]


def _last_line(text: str) -> str:
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    return _short(lines[-1]) if lines else ""
