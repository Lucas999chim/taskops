"""Run inputs and task variables.

The only module that knows input schemas, input values, and their storage.
A schema is ``node["inputs"]`` on any node. Start's list is the task schema.
An operator node's list is that node's Try schema. Variables are
``definition["variables"]``. ``Run.inputs`` is the pin, written once when the
run is queued. Nothing outside this module decodes an entry.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Literal, Never

from sqlalchemy.orm import Session

from app.errors import ErrorCode, FieldError, InputSchemaInvalid, InputsRejected, StartNodeTryRun
from app.models.run import Run
from app.models.run_input_file import RunInputFile
from app.services.graph import start_node_id
from app.services.secrets import encrypt_bytes, encrypt_secret

InputType = Literal["string", "number", "boolean", "file", "string[]", "number[]"]
INPUT_TYPES: tuple[InputType, ...] = (
    "string",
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


@dataclass(frozen=True)
class FileUpload:
    """A decoded file value. Exists only between validation and pinning."""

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


@dataclass(frozen=True)
class TaskVariable:
    name: str
    value: str


@dataclass(frozen=True)
class AcceptedValues:
    """One value per schema field, in schema order. None means left empty."""

    fields: tuple[InputField, ...]
    values: Mapping[str, InputValue | None]


def parse_fields(raw: object, *, where: str) -> list[InputField]:
    """Parse one node's ``inputs`` list. Missing or None is an empty list."""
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
    """Parse ``definition["variables"]``. Missing or None is an empty list."""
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
    """First schema problem, or None. Publish and debug snapshots call this."""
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
    """The whole schema for one run. Try uses that node. Otherwise Start, or []."""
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
    """Collect every field error. Any error means nothing is accepted.

    ``submitted`` None is an empty object. A missing key or null takes the
    default, otherwise empty. ``false`` is a value. ``""`` and ``[]`` are empty.
    """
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
    if "default" in item and item["default"] is not None:
        if sensitive:
            raise InputSchemaInvalid(where, "sensitive inputs cannot have a default")
        if field_type == "file":
            raise InputSchemaInvalid(where, "file inputs cannot have a default")
        default = _check_value(
            InputField(name, field_type, required, sensitive, None),
            item["default"],
        )
        if isinstance(default, FieldError):
            raise InputSchemaInvalid(where, default.message)
    else:
        default = None
    return InputField(name, field_type, required, sensitive, default)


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
    return TaskVariable(name, value)


def _flag(item: dict, key: str, where: str) -> bool:
    if key not in item or item[key] is None:
        return False
    if not isinstance(item[key], bool):
        raise InputSchemaInvalid(where, f"{key} must be true or false")
    return item[key]


def _as_input_type(raw: str) -> InputType:
    match raw:
        case "string" | "number" | "boolean" | "file" | "string[]" | "number[]":
            return raw
        case _:
            raise InputSchemaInvalid("input", "type is invalid")


def _check_value(field: InputField, raw: object) -> InputValue | FieldError:
    match field.type:
        case "string":
            if not isinstance(raw, str):
                return _error("type", field.name, field.type)
            if len(raw) > MAX_STRING:
                return _error("too_long", field.name, field.type)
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
    """Ready-to-store pin. ``accept_inputs`` is the only constructor."""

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
        """Store the pin on insert. A later update of ``runs.inputs`` is aborted.

        File rows need the run id, so this flushes the run when it is new.
        The inputs column is set before that flush. The SQLite trigger rejects
        an update of the column after the insert.
        """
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
    """Validate one run's whole schema and encrypt sensitive values. Nothing is written."""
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
    """GET /dags/{id}/input-schema. Field definitions only. No submitted value."""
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
    """Run detail inputs. A sensitive entry has no value and no ciphertext."""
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
    return body


def _jsonable(value: object) -> object:
    if isinstance(value, tuple):
        return [_jsonable(item) for item in value]
    return value


def _type_message(name: str, type_: InputType | None) -> str:
    match type_:
        case "string":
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
