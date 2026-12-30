from __future__ import annotations

import base64
import hashlib
import json
import math
import os
import re
import shutil
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from secrets import token_hex
from typing import Literal, Never
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.database import get_session_factory
from app.errors import ErrorCode, FieldError, InputSchemaInvalid, InputsRejected, StartNodeTryRun
from app.models.dag import Dag
from app.models.run import Run
from app.models.run_input_file import RunInputFile
from app.services.graph import start_node_id
from app.services.logs import redacting
from app.services.secrets import (
    CredentialError,
    decrypt_bytes,
    decrypt_secret,
    encrypt_bytes,
    encrypt_secret,
)
from app.services.xcom import BoundInput, TemplateError, TemplateScope
from app.services.variables import referenced_variable_keys, resolve_centralized_variable

InputType = Literal["string", "select", "number", "boolean", "file", "string[]", "number[]"]
INPUT_TYPES: tuple[InputType, ...] = (
    "string",
    "select",
    "number",
    "boolean",
    "file",
    "string[]",
    "number[]",
)

_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*\Z")
MAX_NAME = 64
MAX_FIELDS = 50
MAX_VARIABLES = 100
MAX_STRING = 4096
MAX_ITEMS = 100
MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_TOTAL_FILE_BYTES = 10 * 1024 * 1024
_FILE_NAME_LIMIT = 255
MACRO_DEFAULT_TIMEZONE = "Asia/Macau"


@dataclass(frozen=True)
class FileUpload:
    name: str
    data: bytes


InputValue = str | int | float | bool | tuple[str, ...] | tuple[int | float, ...] | FileUpload


@dataclass(frozen=True)
class InputField:
    name: str
    type: InputType
    required: bool
    sensitive: bool
    default: InputValue | None
    # Only a ``select`` field uses these allowed values.
    options: tuple[str, ...] = ()


@dataclass(frozen=True)
class TaskVariable:
    name: str
    value: str
    description: str | None = None


@dataclass(frozen=True)
class AcceptedValues:
    fields: tuple[InputField, ...]
    values: Mapping[str, InputValue | None]


def parse_fields(raw: object, *, where: str) -> list[InputField]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise InputSchemaInvalid(where, "inputs must be a list")
    if len(raw) > MAX_FIELDS:
        raise InputSchemaInvalid(where, "too many inputs")
    fields: list[InputField] = []
    seen: set[str] = set()
    for item in raw:
        fields.append(_parse_field(item, where=where, seen=seen))
    return fields


def parse_variables(raw: object) -> list[TaskVariable]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise InputSchemaInvalid("variables", "variables must be a list")
    if len(raw) > MAX_VARIABLES:
        raise InputSchemaInvalid("variables", "too many variables")
    variables: list[TaskVariable] = []
    seen: set[str] = set()
    for item in raw:
        variables.append(_parse_variable(item, seen=seen))
    return variables


def input_schema_error(definition: object) -> str | None:
    if not isinstance(definition, dict):
        return None
    nodes = definition.get("nodes")
    if isinstance(nodes, list):
        for node in nodes:
            if not isinstance(node, dict):
                continue
            node_id = node.get("id")
            where = node_id if isinstance(node_id, str) and node_id else "node"
            try:
                parse_fields(node.get("inputs"), where=where)
            except InputSchemaInvalid as exc:
                return str(exc)
    try:
        parse_variables(definition.get("variables"))
    except InputSchemaInvalid as exc:
        return str(exc)
    return None


def run_fields(definition: object, *, try_node_id: str | None) -> list[InputField]:
    nodes = definition.get("nodes") if isinstance(definition, dict) else None
    if not isinstance(nodes, list):
        nodes = []
    if try_node_id is not None:
        for node in nodes:
            if isinstance(node, dict) and node.get("id") == try_node_id:
                return parse_fields(node.get("inputs"), where=try_node_id)
        raise InputSchemaInvalid(try_node_id, "node not found")
    start = start_node_id(definition)
    if start is None:
        return []
    for node in nodes:
        if isinstance(node, dict) and node.get("id") == start:
            return parse_fields(node.get("inputs"), where=start)
    return []


def validate_inputs(
    fields: Sequence[InputField],
    submitted: object,
) -> AcceptedValues | list[FieldError]:
    if submitted is None:
        submitted = {}
    if not isinstance(submitted, dict):
        return [_error("not_an_object", None, None)]
    errors: list[FieldError] = []
    values: dict[str, InputValue | None] = {}
    known = {field.name for field in fields}
    for field in fields:
        if field.name not in submitted or submitted[field.name] is None:
            chosen: InputValue | None = field.default
        else:
            checked = _check_value(field, submitted[field.name])
            if isinstance(checked, FieldError):
                errors.append(checked)
                continue
            chosen = checked
        if _is_empty(chosen):
            if field.required:
                errors.append(_error("required", field.name, field.type))
            values[field.name] = None
            continue
        values[field.name] = chosen
    for key in submitted:
        if key not in known:
            label = key if isinstance(key, str) else None
            errors.append(_error("unknown", label, None))
    _reject_total_file_bytes(fields, values, errors)
    if errors:
        return errors
    return AcceptedValues(fields=tuple(fields), values=values)


def _parse_field(item: object, *, where: str, seen: set[str]) -> InputField:
    if not isinstance(item, dict):
        raise InputSchemaInvalid(where, "input must be an object")
    name = item.get("name")
    if not isinstance(name, str) or name == "":
        raise InputSchemaInvalid(where, "name is required")
    if _NAME.fullmatch(name) is None or len(name) > MAX_NAME:
        raise InputSchemaInvalid(where, "name is invalid")
    if name in seen:
        raise InputSchemaInvalid(where, "name is already used")
    seen.add(name)
    raw_type = item.get("type")
    if not isinstance(raw_type, str) or raw_type not in INPUT_TYPES:
        raise InputSchemaInvalid(where, "type is invalid")
    field_type = _as_input_type(raw_type)
    required = _flag(item, "required", where)
    sensitive = _flag(item, "sensitive", where)
    options: tuple[str, ...] = ()
    if field_type == "select":
        options = _select_options(item.get("options"), where)
    if "default" in item and item["default"] is not None:
        if sensitive:
            raise InputSchemaInvalid(where, "sensitive inputs cannot have a default")
        if field_type == "file":
            raise InputSchemaInvalid(where, "file inputs cannot have a default")
        default = _check_value(
            InputField(name, field_type, required, sensitive, None, options),
            item["default"],
        )
        if isinstance(default, FieldError):
            raise InputSchemaInvalid(where, default.message)
    else:
        default = None
    return InputField(name, field_type, required, sensitive, default, options)


def _select_options(raw: object, where: str) -> tuple[str, ...]:
    """A select needs at least one distinct, non-empty option."""
    if not isinstance(raw, list) or not raw:
        raise InputSchemaInvalid(where, "select options are required")
    if len(raw) > MAX_ITEMS:
        raise InputSchemaInvalid(where, "select has too many options")
    options: list[str] = []
    for item in raw:
        if not isinstance(item, str) or item.strip() == "":
            raise InputSchemaInvalid(where, "select options must be text")
        if len(item) > MAX_STRING:
            raise InputSchemaInvalid(where, "select option is too long")
        if item in options:
            raise InputSchemaInvalid(where, "select options are already used")
        options.append(item)
    return tuple(options)


def _parse_variable(item: object, *, seen: set[str]) -> TaskVariable:
    if not isinstance(item, dict):
        raise InputSchemaInvalid("variables", "variable must be an object")
    name = item.get("name")
    if not isinstance(name, str) or name == "":
        raise InputSchemaInvalid("variables", "name is required")
    if _NAME.fullmatch(name) is None or len(name) > MAX_NAME:
        raise InputSchemaInvalid("variables", "name is invalid")
    if name in seen:
        raise InputSchemaInvalid("variables", "name is already used")
    seen.add(name)
    value = item.get("value")
    if not isinstance(value, str):
        raise InputSchemaInvalid("variables", "value must be text")
    if len(value) > MAX_STRING:
        raise InputSchemaInvalid("variables", "value is too long")
    description = item.get("description")
    if description is not None:
        if not isinstance(description, str):
            raise InputSchemaInvalid("variables", "description must be text")
        if len(description) > MAX_STRING:
            raise InputSchemaInvalid("variables", "description is too long")
        description = description.strip() or None
    return TaskVariable(name, value, description)


def _flag(item: dict, key: str, where: str) -> bool:
    if key not in item or item[key] is None:
        return False
    if not isinstance(item[key], bool):
        raise InputSchemaInvalid(where, f"{key} must be true or false")
    return item[key]


def _as_input_type(raw: str) -> InputType:
    match raw:
        case "string" | "select" | "number" | "boolean" | "file" | "string[]" | "number[]":
            return raw
        case _:
            raise InputSchemaInvalid("input", "type is invalid")


def _check_value(field: InputField, raw: object) -> InputValue | FieldError:
    match field.type:
        case "string" | "select":
            if not isinstance(raw, str):
                return _error("type", field.name, field.type)
            if len(raw) > MAX_STRING:
                return _error("too_long", field.name, field.type)
            if field.type == "select" and raw not in field.options:
                return _error("type", field.name, field.type)
            return raw
        case "number":
            number = _number(raw)
            if number is None:
                return _error("type", field.name, field.type)
            return number
        case "boolean":
            if not isinstance(raw, bool):
                return _error("type", field.name, field.type)
            return raw
        case "string[]":
            return _string_list(field, raw)
        case "number[]":
            return _number_list(field, raw)
        case "file":
            return _file(field, raw)
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


def _string_list(field: InputField, raw: object) -> tuple[str, ...] | FieldError:
    if not isinstance(raw, list):
        return _error("type", field.name, field.type)
    if len(raw) > MAX_ITEMS:
        return _error("too_many_items", field.name, field.type)
    items: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            return _error("type", field.name, field.type)
        if len(item) > MAX_STRING:
            return _error("too_long", field.name, field.type)
        items.append(item)
    return tuple(items)


def _number_list(field: InputField, raw: object) -> tuple[int | float, ...] | FieldError:
    if not isinstance(raw, list):
        return _error("type", field.name, field.type)
    if len(raw) > MAX_ITEMS:
        return _error("too_many_items", field.name, field.type)
    items: list[int | float] = []
    for item in raw:
        number = _number(item)
        if number is None:
            return _error("type", field.name, field.type)
        items.append(number)
    return tuple(items)


def _file(field: InputField, raw: object) -> FileUpload | FieldError:
    if not isinstance(raw, dict):
        return _error("type", field.name, field.type)
    name = raw.get("name")
    content = raw.get("content_base64")
    if not isinstance(name, str) or not isinstance(content, str):
        return _error("bad_file", field.name, field.type)
    leaf = _basename(name)
    if leaf is None:
        return _error("bad_file", field.name, field.type)
    try:
        data = base64.b64decode(content, validate=True)
    except (ValueError, TypeError):
        return _error("bad_file", field.name, field.type)
    if len(data) > MAX_FILE_BYTES:
        return _error("too_large", field.name, field.type)
    return FileUpload(name=leaf, data=data)


def _basename(name: str) -> str | None:
    if "\x00" in name:
        return None
    leaf = name.replace("\\", "/").rsplit("/", 1)[-1]
    if leaf in {"", ".", ".."} or len(leaf) > _FILE_NAME_LIMIT:
        return None
    if any(ord(char) < 32 for char in leaf):
        return None
    return leaf


def _number(raw: object) -> int | float | None:
    if isinstance(raw, bool) or not isinstance(raw, int | float):
        return None
    if isinstance(raw, float) and not math.isfinite(raw):
        return None
    return raw


def _is_empty(value: InputValue | None) -> bool:
    if value is None:
        return True
    if isinstance(value, str):
        return value == ""
    if isinstance(value, tuple) and len(value) == 0:
        return True
    return False


def _reject_total_file_bytes(
    fields: Sequence[InputField],
    values: Mapping[str, InputValue | None],
    errors: list[FieldError],
) -> None:
    total = 0
    over = False
    for field in fields:
        if field.type != "file":
            continue
        value = values.get(field.name)
        if not isinstance(value, FileUpload):
            continue
        total += len(value.data)
        if total > MAX_TOTAL_FILE_BYTES:
            over = True
        if over:
            errors.append(_error("too_large", field.name, field.type))


def _error(code: ErrorCode, field: str | None, type_: InputType | None) -> FieldError:
    return FieldError(field=field, code=code, message=_field_message(code, field, type_))


def _field_message(code: ErrorCode, field: str | None, type_: InputType | None) -> str:
    name = field or "input"
    match code:
        case "not_an_object":
            return "Inputs must be an object"
        case "unknown":
            return f"{name} is not an input of this run"
        case "required":
            return f"{name} is required"
        case "type":
            return _type_message(name, type_)
        case "too_long":
            return f"{name} is too long"
        case "too_many_items":
            return f"{name} has too many items"
        case "too_large":
            return f"{name} is too large"
        case "bad_file":
            return f"{name} must be a file"
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


_PIN = object()


@dataclass(frozen=True)
class PinnedInputs:
    entries: Mapping[str, dict]
    files: Mapping[str, bytes]
    _token: object

    def __post_init__(self) -> None:
        if self._token is not _PIN:
            raise TypeError("PinnedInputs comes from accept_inputs")

    @property
    def names(self) -> list[str]:
        return list(self.entries)

    def attach(self, session: Session, run: Run) -> None:
        run.inputs = dict(self.entries)
        if run.id is None:
            session.add(run)
            session.flush()
        for field, data in self.files.items():
            session.add(RunInputFile(run_id=run.id, field=field, data=data))


def accept_inputs(
    definition: object,
    submitted: object,
    *,
    try_node_id: str | None,
) -> PinnedInputs:
    fields = run_fields(definition, try_node_id=try_node_id)
    result = validate_inputs(fields, submitted)
    if isinstance(result, list):
        raise InputsRejected(result)
    return _encode(result)


def schema_payload(
    dag_id: int,
    version_id: int,
    definition: object,
    *,
    node_id: str | None,
) -> dict:
    start = start_node_id(definition)
    if node_id is not None:
        if start is not None and node_id == start:
            raise StartNodeTryRun(node_id)
        fields = run_fields(definition, try_node_id=node_id)
        reported: str | None = node_id
    else:
        fields = run_fields(definition, try_node_id=None)
        reported = start
    return {
        "dag_id": dag_id,
        "dag_version_id": version_id,
        "node_id": reported,
        "fields": [_field_payload(field) for field in fields],
        "file_encoding": "base64",
        "limits": {
            "max_string_length": MAX_STRING,
            "max_items": MAX_ITEMS,
            "max_file_bytes": MAX_FILE_BYTES,
            "max_total_file_bytes": MAX_TOTAL_FILE_BYTES,
        },
    }


def inputs_payload(pin: object) -> list[dict]:
    if not isinstance(pin, dict):
        return []
    rows: list[dict] = []
    for name, raw in pin.items():
        if not isinstance(name, str):
            continue
        rows.append(_public_entry(name, _parse_entry(raw)))
    return rows


@dataclass(frozen=True)
class PlainEntry:
    type: InputType
    value: object | None


@dataclass(frozen=True)
class SecretEntry:
    type: InputType
    ciphertext: str | None


@dataclass(frozen=True)
class FileEntry:
    sensitive: bool
    name: str | None
    name_ciphertext: str | None
    size: int | None
    sha256: str | None
    present: bool


PinEntry = PlainEntry | SecretEntry | FileEntry


def _encode(accepted: AcceptedValues) -> PinnedInputs:
    entries: dict[str, dict] = {}
    files: dict[str, bytes] = {}
    for field in accepted.fields:
        value = accepted.values[field.name]
        if field.type == "file":
            entries[field.name] = _file_entry(field, value, files)
            continue
        if field.sensitive:
            ciphertext = None
            if value is not None:
                ciphertext = encrypt_secret(
                    json.dumps(_jsonable(value), separators=(",", ":"))
                )
            entries[field.name] = {
                "type": field.type,
                "sensitive": True,
                "ciphertext": ciphertext,
            }
            continue
        entries[field.name] = {
            "type": field.type,
            "value": None if value is None else _jsonable(value),
        }
    return PinnedInputs(entries, files, _PIN)


def _file_entry(
    field: InputField,
    value: InputValue | None,
    files: dict[str, bytes],
) -> dict:
    if not isinstance(value, FileUpload):
        if field.sensitive:
            return {"type": "file", "sensitive": True, "file": None}
        return {"type": "file", "file": None}
    if field.sensitive:
        files[field.name] = encrypt_bytes(value.data)
        return {
            "type": "file",
            "sensitive": True,
            "file": {
                "size": len(value.data),
                "name_ciphertext": encrypt_secret(value.name),
            },
        }
    files[field.name] = value.data
    return {
        "type": "file",
        "file": {
            "name": value.name,
            "size": len(value.data),
            "sha256": hashlib.sha256(value.data).hexdigest(),
        },
    }


def _parse_entry(raw: object) -> PinEntry:
    if not isinstance(raw, dict):
        return SecretEntry("string", None)
    type_name = raw.get("type")
    if not isinstance(type_name, str) or type_name not in INPUT_TYPES:
        return SecretEntry("string", None)
    field_type = _as_input_type(type_name)
    if field_type == "file":
        return _parse_file_entry(raw)
    if raw.get("sensitive") is True:
        ciphertext = raw.get("ciphertext")
        return SecretEntry(field_type, ciphertext if isinstance(ciphertext, str) else None)
    return PlainEntry(field_type, raw.get("value"))


def _parse_file_entry(raw: dict) -> FileEntry:
    sensitive = raw.get("sensitive") is True
    file = raw.get("file")
    if not isinstance(file, dict):
        return FileEntry(sensitive, None, None, None, None, False)
    size = file.get("size")
    present = isinstance(size, int) and not isinstance(size, bool)
    name = file.get("name") if isinstance(file.get("name"), str) else None
    name_ciphertext = file.get("name_ciphertext") if isinstance(file.get("name_ciphertext"), str) else None
    digest = file.get("sha256") if isinstance(file.get("sha256"), str) else None
    if sensitive:
        name = None
    return FileEntry(
        sensitive,
        name,
        name_ciphertext,
        size if present else None,
        None if sensitive else digest,
        present,
    )


def _public_entry(name: str, entry: PinEntry) -> dict:
    match entry:
        case PlainEntry(type=type_, value=value):
            return {
                "name": name,
                "type": type_,
                "sensitive": False,
                "value": _jsonable(value) if value is not None else None,
            }
        case SecretEntry(type=type_):
            return {"name": name, "type": type_, "sensitive": True}
        case FileEntry(sensitive=sensitive, name=filename, size=size, present=present):
            if not present:
                file = None
            elif sensitive:
                file = {"size": size}
            else:
                file = {"name": filename, "size": size}
            return {"name": name, "type": "file", "sensitive": sensitive, "file": file}
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


def _field_payload(field: InputField) -> dict:
    body: dict[str, object] = {
        "name": field.name,
        "type": field.type,
        "required": field.required,
        "sensitive": field.sensitive,
    }
    if field.default is not None:
        body["default"] = _jsonable(field.default)
    if field.type == "select":
        body["options"] = list(field.options)
    return body


def _jsonable(value: object) -> object:
    if isinstance(value, tuple):
        return [_jsonable(item) for item in value]
    return value


def task_local_variables(definition: object) -> dict[str, str]:
    """Task-local ``definition.variables`` as a name -> value mapping."""
    if not isinstance(definition, dict):
        return {}
    return {item.name: item.value for item in parse_variables(definition.get("variables"))}


@contextmanager
def open_scope(run_id: int, definition: object, *, dry_run: bool) -> Iterator[TemplateScope]:
    variables = task_local_variables(definition)
    centralized, secret_variables, centralized_secrets = _centralized_variables(
        run_id,
        definition,
        local_names=set(variables),
        dry_run=dry_run,
    )
    variables.update(centralized)
    macros = _run_macros(run_id)
    root: Path | None = None
    try:
        inputs, secrets, root = _bind_inputs(run_id, dry_run=dry_run, root=root)
        scope = TemplateScope(
            variables,
            inputs,
            frozenset(secret_variables),
            macros=macros,
        )
        if dry_run:
            yield scope
            return
        with redacting([*secrets, *centralized_secrets]):
            yield scope
    finally:
        if root is not None:
            shutil.rmtree(root, ignore_errors=True)


def _utc(value: datetime | None) -> datetime | None:
    """Naive run timestamps are stored in UTC; keep aware values in UTC too."""
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def macro_timezone(dag: Dag | None) -> tuple[ZoneInfo, str]:
    """Resolve the task's schedule timezone, defaulting to Asia/Macau."""
    raw = dag.schedule_timezone if dag is not None else None
    if isinstance(raw, str) and raw.strip():
        name = raw.strip()
        try:
            zone = ZoneInfo(name)
        except (ZoneInfoNotFoundError, ValueError):
            pass
        else:
            return zone, zone.key
    zone = ZoneInfo(MACRO_DEFAULT_TIMEZONE)
    return zone, zone.key


def run_trigger_type(run: Run) -> str:
    if bool(run.dry_run):
        return "dry_run"
    if bool(run.debug):
        return "debug"
    if bool(run.scheduled):
        return "scheduled"
    return "manual"


def run_macro_values(
    run: Run | None,
    dag: Dag | None,
    *,
    now: datetime | None = None,
) -> dict[str, str]:
    """Built-in date and run context macros anchored to the run timestamp.

    ``run.scheduled_for`` wins when present so Clear re-runs keep the original
    business date even on a later day; manual, debug, and dry runs fall back to
    ``run.created_at``. Stored naive timestamps are UTC. The resolved zone is
    the task's ``schedule_timezone`` when it is a valid IANA zone, otherwise
    ``Asia/Macau``.
    """
    zone, zone_name = macro_timezone(dag)
    anchor = (
        _utc(run.scheduled_for if run is not None else None)
        or _utc(run.created_at if run is not None else None)
        or _utc(now)
        or datetime.now(timezone.utc)
    )
    logical_dt = anchor.astimezone(zone).replace(microsecond=0)
    logical_day = logical_dt.date()
    yesterday = logical_day - timedelta(days=1)
    tomorrow = logical_day + timedelta(days=1)
    ts = logical_dt.isoformat()
    run_id = run.id if run is not None else None
    dag_id = run.dag_id if run is not None else (dag.id if dag is not None else None)
    dag_name = dag.name if dag is not None and dag.name is not None else ""
    return {
        "ds": logical_day.isoformat(),
        "ds_nodash": logical_day.strftime("%Y%m%d"),
        "yesterday_ds": yesterday.isoformat(),
        "yesterday_ds_nodash": yesterday.strftime("%Y%m%d"),
        "tomorrow_ds": tomorrow.isoformat(),
        "tomorrow_ds_nodash": tomorrow.strftime("%Y%m%d"),
        "ts": ts,
        "ts_nodash": logical_dt.strftime("%Y%m%dT%H%M%S"),
        "run.id": "" if run_id is None else str(run_id),
        "run.dag_id": "" if dag_id is None else str(dag_id),
        "run.dag_name": dag_name,
        "run.trigger_type": run_trigger_type(run) if run is not None else "manual",
        "run.logical_date": ts,
        "run.timezone": zone_name,
    }


def _run_macros(run_id: int) -> dict[str, str]:
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        dag = session.get(Dag, run.dag_id) if run is not None else None
    return run_macro_values(run, dag)


def _centralized_variables(
    run_id: int,
    definition: object,
    *,
    local_names: set[str],
    dry_run: bool,
) -> tuple[dict[str, str], set[str], list[str]]:
    """Resolve referenced central Variables in the run's live team scope.

    Task-local variables win before this lookup (their names are skipped).
    Secrets are decrypted only for a real run; dry-run only needs to know the
    key resolves, so its value stays empty and never touches the Fernet key.
    """
    keys = referenced_variable_keys(definition) - local_names
    if not keys:
        return {}, set(), []
    # Imported here so the connection scope module keeps no dependency on
    # input binding at import time.
    from app.services.connection_scope import run_connection_team_ids

    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        team_ids = run_connection_team_ids(
            session,
            triggered_by=run.triggered_by if run is not None else None,
            scheduled=bool(run.scheduled) if run is not None else False,
            run=run,
        )
        values: dict[str, str] = {}
        secret_keys: set[str] = set()
        secret_values: list[str] = []
        for key in sorted(keys):
            resolved = resolve_centralized_variable(
                session, key, team_ids=team_ids, decrypt=not dry_run
            )
            if resolved is None:
                continue
            values[key] = resolved.value
            if resolved.is_secret:
                secret_keys.add(key)
                if not dry_run and resolved.value:
                    secret_values.append(resolved.value)
    return values, secret_keys, secret_values


def _bind_inputs(
    run_id: int,
    *,
    dry_run: bool,
    root: Path | None,
) -> tuple[dict[str, BoundInput], list[str], Path | None]:
    pin, files = _read_pin(run_id, with_files=not dry_run)
    inputs: dict[str, BoundInput] = {}
    secrets: list[str] = []
    for name, raw in pin.items():
        if not isinstance(name, str):
            continue
        entry = _parse_entry(raw)
        bound, root = _bind_entry(name, entry, files, dry_run=dry_run, run_id=run_id, root=root)
        inputs[name] = bound
        if not dry_run:
            secrets.extend(_log_secrets(bound))
    return inputs, secrets, root


def _read_pin(run_id: int, *, with_files: bool) -> tuple[dict, dict[str, bytes]]:
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        pin = dict(run.inputs) if run is not None and isinstance(run.inputs, dict) else {}
        stored: dict[str, bytes] = {}
        if with_files and run is not None:
            rows = session.scalars(select(RunInputFile).where(RunInputFile.run_id == run_id)).all()
            stored = {row.field: bytes(row.data) for row in rows}
    return pin, stored


def _bind_entry(
    name: str,
    entry: PinEntry,
    files: Mapping[str, bytes],
    *,
    dry_run: bool,
    run_id: int,
    root: Path | None,
) -> tuple[BoundInput, Path | None]:
    match entry:
        case PlainEntry(type=type_, value=value):
            if dry_run:
                return BoundInput(type_, None, False, True, False), root
            return _plain_bound(type_, value, sensitive=False), root
        case SecretEntry(type=type_, ciphertext=ciphertext):
            if dry_run or ciphertext is None:
                return BoundInput(type_, None, True, True, False), root
            try:
                decoded = json.loads(decrypt_secret(ciphertext))
            except json.JSONDecodeError as exc:
                raise CredentialError("credential decrypt failed") from exc
            return _plain_bound(type_, decoded, sensitive=True), root
        case FileEntry(sensitive=sensitive, name=filename, present=present):
            if dry_run or not present:
                return BoundInput("file", None, sensitive, True, False), root
            data = files.get(name)
            if data is None:
                raise TemplateError(f"input missing: {name}")
            if sensitive:
                data = decrypt_bytes(data)
                leaf = "input"
            else:
                leaf = _safe_leaf(filename or "input")
            root = _input_root(run_id) if root is None else root
            path = _write_input_file(root, name, leaf, data)
            return BoundInput("file", str(path), sensitive, False, False), root
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


def _plain_bound(type_: InputType, value: object, *, sensitive: bool) -> BoundInput:
    empty = value is None or value == "" or value == [] or value == ()
    return BoundInput(type_, None if empty else value, sensitive, empty, False)


def _log_secrets(bound: BoundInput) -> list[str]:
    if not bound.sensitive or bound.empty:
        return []
    match bound.type:
        case "string" | "select":
            if isinstance(bound.value, str):
                return _keep_secret(bound.value)
            return []
        case "string[]":
            if not isinstance(bound.value, list | tuple):
                return []
            kept: list[str] = []
            for item in bound.value:
                if isinstance(item, str):
                    kept.extend(_keep_secret(item))
            return kept
        case "number" | "boolean" | "file" | "number[]":
            return []
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)


def _keep_secret(value: str) -> list[str]:
    if value == "" or value in {"true", "false"} or _NUMBER_TEXT.fullmatch(value):
        return []
    return [value]


_NUMBER_TEXT = re.compile(r"-?(?:0|[1-9]\d*)(?:\.\d+)?\Z")


def _input_root(run_id: int) -> Path:
    parent = get_settings().operator_workdir_path()
    parent.mkdir(parents=True, exist_ok=True)
    path = parent / f"to-input-{run_id}-{token_hex(8)}"
    path.mkdir(mode=0o700)
    path.chmod(0o700)
    return path


def _write_input_file(root: Path, field: str, leaf: str, data: bytes) -> Path:
    folder = root / field
    folder.mkdir(mode=0o700)
    folder.chmod(0o700)
    path = folder / leaf
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)
    path.chmod(0o600)
    return path


def _safe_leaf(name: str) -> str:
    leaf = name.replace("\\", "/").rsplit("/", 1)[-1]
    if leaf in {"", ".", ".."} or "\x00" in leaf or any(ord(char) < 32 for char in leaf):
        return "input"
    return leaf


def _type_message(name: str, type_: InputType | None) -> str:
    match type_:
        case "string" | "select":
            return f"{name} must be text"
        case "number":
            return f"{name} must be a number"
        case "boolean":
            return f"{name} must be true or false"
        case "file":
            return f"{name} must be a file"
        case "string[]":
            return f"{name} must be a list of text"
        case "number[]":
            return f"{name} must be a list of numbers"
        case None:
            return f"{name} must be text"
        case _ as unreachable:
            _never: Never = unreachable
            raise AssertionError(_never)
