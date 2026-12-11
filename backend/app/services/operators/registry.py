"""Dynamic operator registry: the built-in operators plus custom plugins.

The built-in ``BINDINGS`` table stays the single source of truth for the
locked operators. ``OperatorRegistry`` layers plugins on top:

* plugin IDs may never collide with a built-in or with another plugin;
* every failure (bad syntax, invalid manifest, escape, duplicate) becomes one
  entry in ``errors`` and never stops the API or another plugin;
* the directory fingerprint (name + mtime) is checked on every catalog read
  and on every operator lookup, so editing or deleting a file is picked up
  without a restart.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import partial
from pathlib import Path

from app.config import get_settings
from app.services.operators.binding import Operator, ParamSpec, PluginSeat
from app.services.operators.plugin_runner import (
    ManifestError,
    PluginSpec,
    check as check_plugin,
    execute as execute_plugin,
    package_name,
    read_manifest,
    validate_manifest,
)
from app.services.xcom import ExpandSite

BUILTIN_META: dict[str, tuple[str, str, str]] = {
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
    "ssh": ("SSH Command", "Remote", "Run a command on a host over SSH."),
    "bash": ("Bash", "Command", "Run a shell command on the worker."),
    "python": ("Python", "Code", "Run inline or mounted Python."),
    "python_branch": ("Python Branch", "Code", "Run Python and select downstream nodes."),
    "python_sensor": (
        "Python Sensor",
        "Code",
        "Run a Python snippet once per wake until it returns true.",
    ),
    "timedelta": (
        "Wait",
        "Control",
        "Wait for a duration, after the schedule time, or until a specific time.",
    ),
    "branch": ("Branch", "Control", "Compare two values and pick true or false."),
    "empty": ("Empty", "Control", "Succeed immediately as a join or anchor."),
    "http": ("HTTP Request", "Network", "Call an HTTP connection."),
    "sftp": ("SFTP Transfer", "Network", "Transfer files over SFTP."),
    "sftp_sensor": ("SFTP Sensor", "Network", "Wait for a remote file to match."),
    "sql_sensor": (
        "SQL Sensor",
        "Database",
        "Poll a read-only query until it passes.",
    ),
    "external_task_sensor": (
        "External Task Sensor",
        "Control",
        "Wait for another task's run or node to reach a state.",
    ),
    "send_email": ("Send Email", "Messaging", "Send an email through SMTP."),
}

BUILTIN_CONNECTION_PARAMS: dict[str, tuple[tuple[str, str], ...]] = {
    "sql_execute": (("data_source", "data_source"),),
    "sql_check": (("data_source", "data_source"),),
    "sql_branch": (("data_source", "data_source"),),
    "sql_export": (("data_source", "data_source"),),
    "sql_sensor": (("data_source", "data_source"),),
    "ssh": (("host", "host"),),
    "sftp": (("host", "host"),),
    "sftp_sensor": (("host", "host"),),
    "http": (("http_connection", "http_connection"),),
    "send_email": (("smtp_connection", "smtp_connection"),),
}

# Sensors keep their operator category (Code, Database, Network, Control) and
# add this marker so the palette and inspector can label the wait contract.
BUILTIN_KINDS: dict[str, str] = {
    "python_sensor": "sensor",
    "sftp_sensor": "sensor",
    "sql_sensor": "sensor",
    "external_task_sensor": "sensor",
}

_UNSET = object()
MAX_PLUGIN_SOURCE_BYTES = 512 * 1024


class PluginNotFound(LookupError):
    """The requested id is not one of the currently loaded plugins."""


class PluginSourceError(RuntimeError):
    """The plugin file exists but cannot be served read-only."""


@dataclass(frozen=True)
class LoadedPlugin:
    manifest: dict[str, object]
    operator: Operator
    params: tuple[ParamSpec, ...]
    path: Path
    file: str
    package: str | None


def _plugins_dir() -> Path | None:
    raw = get_settings().taskops_plugins_dir.strip()
    return Path(raw).expanduser() if raw else None


def _fingerprint(directory: Path | None) -> object:
    if directory is None:
        return ("unset",)
    try:
        if not directory.is_dir():
            return (str(directory), "missing")
        parts: list[object] = [("__dir__", directory.stat().st_mtime_ns)]
        for child in sorted(directory.iterdir(), key=lambda item: item.name):
            # A leading underscore marks a helper (``_shared``), not a plugin,
            # but edits under it still change what a plugin imports. Its mtime
            # must therefore take part in the directory fingerprint. Only
            # dot-entries are skipped.
            if child.name.startswith(".") or child.name == "__pycache__":
                continue
            try:
                info = child.stat()
            except OSError:
                parts.append((child.name, -1, -1))
                continue
            parts.append((child.name, info.st_mtime_ns, info.st_size))
            if child.is_dir():
                try:
                    for nested in sorted(child.rglob("*.py")):
                        if "__pycache__" in nested.parts:
                            continue
                        relative = nested.relative_to(directory)
                        nested_info = nested.stat()
                        parts.append(
                            (str(relative), nested_info.st_mtime_ns, nested_info.st_size)
                        )
                except OSError:
                    parts.append((child.name, "unreadable"))
        return (str(directory), tuple(parts))
    except OSError:
        return (str(directory), "error")


class OperatorRegistry:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._builtins: dict[str, Operator] | None = None
        self._plugins: dict[str, LoadedPlugin] = {}
        self._errors: list[dict[str, str]] = []
        self._fingerprint: object = _UNSET
        self._directory: str | None = None
        self._last_scan_at: str | None = None

    # -- built-ins ---------------------------------------------------------

    def set_builtins(self, bindings: dict[str, Operator]) -> None:
        with self._lock:
            self._builtins = dict(bindings)

    def _builtin_bindings(self) -> dict[str, Operator]:
        with self._lock:
            if self._builtins is None:
                # Imported lazily so the registry can be imported first without
                # a cycle. By the time a lookup runs, catalog is fully loaded.
                from app.services.operators.catalog import BINDINGS

                self._builtins = dict(BINDINGS)
            return self._builtins

    # -- scanning ----------------------------------------------------------

    def reset(self) -> None:
        with self._lock:
            self._plugins = {}
            self._errors = []
            self._fingerprint = _UNSET
            self._directory = None
            self._last_scan_at = None

    def ensure_fresh(self) -> None:
        with self._lock:
            directory = _plugins_dir()
            fingerprint = _fingerprint(directory)
            if fingerprint != self._fingerprint:
                self._scan_locked(directory)

    def scan(self, *, force: bool = False) -> None:
        with self._lock:
            if force or _fingerprint(_plugins_dir()) != self._fingerprint:
                self._scan_locked(_plugins_dir())

    def _scan_locked(self, directory: Path | None) -> None:
        plugins: dict[str, LoadedPlugin] = {}
        errors: list[dict[str, str]] = []
        self._directory = str(directory) if directory is not None else None
        if directory is not None and directory.is_dir():
            for file_label, path, root, package in _candidates(directory, errors):
                try:
                    raw = read_manifest(path, root, package)
                    plugin_id, manifest, params = validate_manifest(raw)
                except ManifestError as exc:
                    errors.append({"file": file_label, "error": exc.reason})
                    continue
                except Exception as exc:  # a probe failure is one error entry
                    errors.append({"file": file_label, "error": _safe_error(exc)})
                    continue
                if plugin_id in self._builtin_bindings():
                    errors.append(
                        {
                            "file": file_label,
                            "error": f"operator id '{plugin_id}' conflicts with a built-in operator",
                        }
                    )
                    continue
                if plugin_id in plugins:
                    errors.append(
                        {
                            "file": file_label,
                            "error": f"duplicate operator id '{plugin_id}'",
                        }
                    )
                    continue
                plugins[plugin_id] = _build_plugin(
                    plugin_id, manifest, params, path, root, package, file_label
                )
        self._plugins = plugins
        self._errors = errors
        self._fingerprint = _fingerprint(directory)
        self._last_scan_at = datetime.now(timezone.utc).isoformat()

    # -- lookup ------------------------------------------------------------

    def get(self, operator: object) -> Operator | None:
        if not isinstance(operator, str):
            return None
        # Built-ins are fixed, so a built-in node never pays for a directory
        # fingerprint on the hot execution path.
        with self._lock:
            binding = self._builtin_bindings().get(operator)
            if binding is not None:
                return binding
        self.ensure_fresh()
        with self._lock:
            plugin = self._plugins.get(operator)
            return plugin.operator if plugin is not None else None

    def is_branch(self, operator: object) -> bool:
        """True for a plugin whose manifest selects downstream nodes."""
        if not isinstance(operator, str):
            return False
        self.ensure_fresh()
        with self._lock:
            plugin = self._plugins.get(operator)
            return plugin is not None and plugin.manifest.get("kind") == "branch"

    def connection_params(self, operator: object) -> tuple[ParamSpec, ...]:
        if not isinstance(operator, str):
            return ()
        with self._lock:
            if self._builtin_bindings().get(operator) is not None:
                return ()
        self.ensure_fresh()
        with self._lock:
            plugin = self._plugins.get(operator)
            if plugin is None:
                return ()
            return tuple(param for param in plugin.params if param.type == "connection")

    # -- public status -----------------------------------------------------

    def catalog(self) -> dict[str, object]:
        self.ensure_fresh()
        with self._lock:
            return {
                "operators": self._metadata_locked(),
                "plugins_dir": self._directory,
                "directory": self._directory,
                "last_scan_at": self._last_scan_at,
                "errors": list(self._errors),
            }

    def admin_status(self) -> dict[str, object]:
        self.ensure_fresh()
        with self._lock:
            loaded = [
                _plugin_payload(plugin)
                for _plugin_id, plugin in sorted(self._plugins.items())
            ]
            return {
                "plugins_dir": self._directory,
                "directory": self._directory,
                "directory_status": _directory_status(self._directory),
                "last_scan_at": self._last_scan_at,
                "loaded": loaded,
                "plugins": loaded,
                "errors": list(self._errors),
            }

    def plugin_source(self, plugin_id: str) -> dict[str, object]:
        """Read one loaded plugin file, confined to the configured root.

        The id is looked up in the loaded map, never joined into a path, and
        the resolved file must still sit under the resolved plugins directory.
        A symlink that escapes the root is rejected even when an earlier scan
        cached it, so the endpoint is safe on its own.
        """
        self.ensure_fresh()
        with self._lock:
            plugin = self._plugins.get(plugin_id)
            if plugin is None:
                raise PluginNotFound(plugin_id)
            directory = _plugins_dir()
            if directory is None:
                raise PluginSourceError("plugins directory is not configured")
            try:
                root = directory.resolve(strict=True)
                path = plugin.path.resolve(strict=True)
            except OSError as exc:
                raise PluginSourceError("plugin file is not readable") from exc
            if not path.is_relative_to(root) or not path.is_file():
                raise PluginSourceError("plugin file escapes the plugins directory")
            try:
                size = path.stat().st_size
            except OSError as exc:
                raise PluginSourceError("plugin file is not readable") from exc
            if size > MAX_PLUGIN_SOURCE_BYTES:
                raise PluginSourceError("plugin file is too large to display")
            try:
                content = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError) as exc:
                raise PluginSourceError("plugin file is not valid UTF-8 text") from exc
            return {
                "id": plugin_id,
                "file": plugin.file,
                "path": str(path.relative_to(root)),
                "content": content,
                "bytes": len(content.encode("utf-8")),
                "modified_at": _modified_at(plugin),
            }

    def _metadata_locked(self) -> list[dict[str, object]]:
        items: list[dict[str, object]] = []
        builtins = self._builtin_bindings()
        for operator_id, binding in builtins.items():
            label, category, description = BUILTIN_META.get(
                operator_id, (operator_id, "Builtin", "")
            )
            items.append(
                {
                    "id": operator_id,
                    "label": label,
                    "category": category,
                    "description": description,
                    "icon": "",
                    "kind": BUILTIN_KINDS.get(operator_id, "standard"),
                    "builtin": True,
                    "params": [
                        param.as_dict() for param in _builtin_params(binding)
                    ],
                }
            )
        for _plugin_id, plugin in sorted(self._plugins.items()):
            manifest = plugin.manifest
            items.append(
                {
                    "id": manifest["id"],
                    "label": manifest["label"],
                    "category": manifest["category"],
                    "description": manifest["description"],
                    "icon": manifest["icon"],
                    "kind": manifest["kind"],
                    "builtin": False,
                    "params": [param.as_dict() for param in plugin.params],
                }
            )
        return items


def _build_plugin(
    plugin_id: str,
    manifest: dict[str, object],
    params: tuple[ParamSpec, ...],
    path: Path,
    root: Path,
    package: str | None,
    file_label: str,
) -> LoadedPlugin:
    spec = PluginSpec(
        operator_id=plugin_id,
        path=path,
        root=root,
        package=package,
        kind=str(manifest["kind"]),
        params=params,
    )
    expand = tuple(
        ExpandSite((param.name,), "plain") for param in params if param.templateable
    )
    seat = PluginSeat(params) if any(param.type == "connection" for param in params) else None
    operator = Operator(
        id=plugin_id,
        expand=expand,
        seat=seat,
        check=partial(check_plugin, spec),
        run=partial(execute_plugin, spec),
    )
    return LoadedPlugin(
        manifest=manifest,
        operator=operator,
        params=params,
        path=path,
        file=file_label,
        package=package,
    )


def _candidates(
    directory: Path, errors: list[dict[str, str]]
) -> list[tuple[str, Path, Path, str | None]]:
    """Top-level plugin files and packages, with symlink escape checks.

    A name starting with ``_`` or ``.`` is never a plugin. ``_shared`` and the
    like stay importable because the plugins root is placed on ``sys.path``.
    """
    try:
        root = directory.resolve(strict=True)
    except OSError:
        errors.append({"file": str(directory), "error": "plugins directory is missing"})
        return []
    found: list[tuple[str, Path, Path, str | None]] = []
    try:
        children = sorted(directory.iterdir(), key=lambda item: item.name)
    except OSError as exc:
        errors.append({"file": str(directory), "error": _safe_error(exc)})
        return []
    for child in children:
        if child.name.startswith("_") or child.name.startswith("."):
            continue
        try:
            resolved = child.resolve(strict=True)
        except OSError:
            errors.append({"file": child.name, "error": "plugin path cannot be resolved"})
            continue
        if not resolved.is_relative_to(root):
            errors.append(
                {"file": child.name, "error": "plugin path escapes the plugins directory"}
            )
            continue
        if resolved.is_dir():
            init = resolved / "__init__.py"
            try:
                init_resolved = init.resolve(strict=True)
            except OSError:
                continue
            if not init_resolved.is_relative_to(root):
                errors.append(
                    {
                        "file": child.name,
                        "error": "plugin package escapes the plugins directory",
                    }
                )
                continue
            found.append(
                (
                    f"{child.name}/__init__.py",
                    init_resolved,
                    root,
                    package_name(resolved),
                )
            )
        elif resolved.is_file() and resolved.suffix == ".py":
            found.append((child.name, resolved, root, None))
    return found


def _builtin_params(binding: Operator) -> tuple[ParamSpec, ...]:
    params: list[ParamSpec] = []
    seen: set[str] = set()
    for site in binding.expand:
        name = site.path[0]
        if name == "*" or name in seen:
            continue
        seen.add(name)
        params.append(
            ParamSpec(
                name=name,
                label=name.replace("_", " ").title(),
                type="text" if site.quote in ("sql", "code") else "string",
                templateable=True,
            )
        )
    for name, kind in BUILTIN_CONNECTION_PARAMS.get(binding.id, ()):
        if name in seen:
            continue
        seen.add(name)
        params.append(
            ParamSpec(
                name=name,
                label=name.replace("_", " ").title(),
                type="connection",
                required=True,
                connection_kind=kind,
            )
        )
    return tuple(params)


def _plugin_payload(plugin: LoadedPlugin) -> dict[str, object]:
    manifest = plugin.manifest
    return {
        "id": manifest["id"],
        "label": manifest["label"],
        "category": manifest["category"],
        "description": manifest["description"],
        "icon": manifest["icon"],
        "kind": manifest["kind"],
        "file": plugin.file,
        "path": str(plugin.path),
        "modified_at": _modified_at(plugin),
        "params": [param.as_dict() for param in plugin.params],
    }


def _directory_status(directory: str | None) -> str:
    """Classify the configured plugins root for the admin page."""
    if directory is None:
        return "unset"
    try:
        return "ready" if Path(directory).is_dir() else "missing"
    except OSError:
        return "missing"


def _modified_at(plugin: LoadedPlugin) -> str | None:
    """Newest ``.py`` mtime that belongs to one plugin.

    A package plugin's entry point is ``__init__.py``, but its behaviour also
    lives in sibling modules. The admin page should show when the whole
    package last changed, so scan every module in the package directory.
    """
    paths = [plugin.path]
    if plugin.package is not None:
        try:
            paths = [
                item
                for item in plugin.path.parent.rglob("*.py")
                if "__pycache__" not in item.parts
            ]
        except OSError:
            paths = [plugin.path]
    newest: float | None = None
    for path in paths:
        try:
            modified = path.stat().st_mtime
        except OSError:
            continue
        if newest is None or modified > newest:
            newest = modified
    if newest is None:
        return None
    return datetime.fromtimestamp(newest, tz=timezone.utc).isoformat()


def _safe_error(exc: BaseException) -> str:
    text = " ".join(str(exc).split())
    return text[:240] if text else type(exc).__name__


registry = OperatorRegistry()
