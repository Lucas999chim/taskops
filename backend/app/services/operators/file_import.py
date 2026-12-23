"""Import a CSV or XLSX run file into an existing database table.

The source file must resolve inside the run's shared file folder, or be one of
the run's pinned Run Input files. Every target identifier is checked against a
strict identifier pattern before it is quoted for the connection dialect.
Cell values are never interpolated into SQL: rows are sent through DB-API
``executemany`` parameter placeholders in one transaction, so a failure at any
point rolls back earlier batches and the optional clear of the target table.
"""

from __future__ import annotations

import codecs
import csv
import io
import json
import os
import re
import stat
import zipfile
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from xml.etree import ElementTree as ET

from app.config import get_settings
from app.database import get_session_factory
from app.models.run import Run
from app.services import credentials
from app.services.logs import append_log
from app.services.operators.binding import AttemptCtx, CheckEnv
from app.services.operators.log_text import (
    cancelled_message,
    exited_message,
    refused,
    running_message,
    started_message,
)
from app.services.operators.types import OperatorOutcome
from app.services.run_files import (
    RunFileError,
    existing_run_directory,
    resolve_run_file,
    run_directory,
)
from app.services.sql_driver import (
    SqlDriverError,
    apply_statement_timeout,
    insert_placeholders,
    quote_sql_identifier,
)
from app.services.xcom import XcomError, xcom_line

_OPERATOR = "file_import"
_FILE_FORMATS = ("auto", "csv", "xlsx")
_WRITE_MODES = ("append", "truncate_insert")
_TABLE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?\Z")
_COLUMN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*\Z")
_DRIVE = re.compile(r"^[A-Za-z]:")
_PINNED_INPUT = re.compile(r"^to-input-(\d+)-[0-9a-f]{16}\Z")

DEFAULT_BATCH_SIZE = 1000
MIN_BATCH_SIZE = 1
MAX_BATCH_SIZE = 10_000
DEFAULT_MAX_ROWS = 100_000
# Files arrive through SFTP, Run Input uploads, or upstream operators. Bound
# both the on-disk file and each decompressed XML member read from an XLSX.
MAX_FILE_BYTES = 64 * 1024 * 1024
MAX_XLSX_XML_BYTES = 128 * 1024 * 1024
MAX_XLSX_COLUMN = 16384  # Excel's XFD limit
# A CSV cell can legitimately span nearly the whole bounded file.
csv.field_size_limit(MAX_FILE_BYTES)


class FileImportRejected(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


class _Cancelled(Exception):
    pass


@dataclass(frozen=True)
class FileImportRequest:
    data_source: str
    source_path: str
    file_format: Literal["auto", "csv", "xlsx"]
    sheet_name: str | None
    delimiter: str
    encoding: str
    target_table: str
    write_mode: Literal["append", "truncate_insert"]
    column_mapping: tuple[tuple[str, str], ...] | None
    batch_size: int
    max_rows: int


@dataclass(frozen=True)
class ResolvedFormat:
    kind: Literal["csv", "xlsx"]


@dataclass
class _OpenedSource:
    width: int
    indices: tuple[int, ...]
    columns: tuple[str, ...]
    raw_rows: Iterator[list[object]]
    strict_width: bool = True
    rows_read: int = 0

    def project(self, raw: list[object]) -> tuple[object, ...]:
        self.rows_read += 1
        if len(raw) != self.width and (self.strict_width or len(raw) > self.width):
            raise FileImportRejected(f"row {self.rows_read + 1} has wrong column count")
        padded = list(raw) + [None] * (self.width - len(raw))
        return tuple(_cell_or_none(padded[index]) for index in self.indices)


def parse_import(config: Mapping[str, object]) -> FileImportRequest:
    source = _source_ref(config.get("data_source"))
    source_path = _required_path(config.get("source_path"))
    file_format = _choice(config.get("file_format"), _FILE_FORMATS, "auto", "file_format")
    sheet_name = _sheet_name(config.get("sheet_name"))
    delimiter = _delimiter(config.get("delimiter"))
    encoding = _encoding(config.get("encoding"))
    target_table = _target_table(config.get("target_table"))
    write_mode = _choice(config.get("write_mode"), _WRITE_MODES, "append", "write_mode")
    column_mapping = _column_mapping(config.get("column_mapping"))
    batch_size = _bounded_int(
        config.get("batch_size"),
        "batch_size",
        default=DEFAULT_BATCH_SIZE,
        minimum=MIN_BATCH_SIZE,
        maximum=MAX_BATCH_SIZE,
        clamp=True,
    )
    max_rows = _bounded_int(
        config.get("max_rows"),
        "max_rows",
        default=DEFAULT_MAX_ROWS,
        minimum=0,
        maximum=None,
        clamp=False,
    )
    return FileImportRequest(
        data_source=source,
        source_path=source_path,
        file_format=file_format,  # type: ignore[arg-type]
        sheet_name=sheet_name,
        delimiter=delimiter,
        encoding=encoding,
        target_table=target_table,
        write_mode=write_mode,  # type: ignore[arg-type]
        column_mapping=column_mapping,
        batch_size=batch_size,
        max_rows=max_rows,
    )


def execute(ctx: AttemptCtx) -> OperatorOutcome:
    try:
        request = parse_import(ctx.config)
    except FileImportRejected as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    try:
        source_path = resolve_source_path(ctx.dag_id, ctx.run_id, request.source_path)
    except RunFileError as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    except FileImportRejected as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    try:
        kind = _format_of(request.file_format, source_path)
        _preflight_file(source_path)
        _preflight_xcom(request)
    except FileImportRejected as exc:
        return refused(ctx.log_path, _OPERATOR, exc.reason)
    try:
        with get_session_factory()() as session:
            connection = credentials.open_sql_connection(session, request.data_source)
    except credentials.DataSourceNotFound:
        return refused(ctx.log_path, _OPERATOR, "data source not found")
    except SqlDriverError as exc:
        return refused(ctx.log_path, _OPERATOR, str(exc))
    except credentials.CredentialError:
        return refused(ctx.log_path, _OPERATOR, "credential decrypt failed")

    append_log(ctx.log_path, started_message(_OPERATOR), level="INFO")
    ctx.cancel.bind_sql(connection)
    shown_source = _shown_source(ctx.visible, request.source_path)
    preview = bool(ctx.preview)
    settled = False
    try:
        if preview:
            _prepare_preview_transaction(connection)
        with _open_source(source_path, request, kind) as opened:
            imported = _import_rows(connection, request, opened, ctx)
        _check_cancel(ctx)
        if preview:
            # A debug / try-run preview validates the full load (types,
            # constraints, batch SQL) in this transaction, then rolls every
            # clear and insert back before returning. Never commit here.
            connection.rollback()
            settled = True
        else:
            connection.commit()
            settled = True
    except _Cancelled:
        append_log(ctx.log_path, cancelled_message(_OPERATOR), level="WARN")
        return OperatorOutcome("cancelled", "cancelled")
    except FileImportRejected as exc:
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=False)
    except Exception as exc:
        if ctx.cancel.cancelled:
            append_log(ctx.log_path, cancelled_message(_OPERATOR), level="WARN")
            return OperatorOutcome("cancelled", "cancelled")
        reason = _failure_reason(exc)
        is_timeout = _is_timeout(exc, reason)
        if is_timeout:
            reason = "timeout"
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, reason), level="ERROR")
        return OperatorOutcome("failed", reason, retryable=not is_timeout)
    finally:
        if not settled:
            _rollback(connection)
        _close(connection)

    if preview:
        append_log(
            ctx.log_path,
            f"preview only: validated {imported} {_rows_noun(imported)}; "
            "rolled back, no rows persisted",
            level="INFO",
        )
    try:
        line = xcom_line(_xcom_payload(request, imported))
    except XcomError as exc:
        append_log(ctx.log_path, exited_message(_OPERATOR, 1, exc.reason), level="ERROR")
        return OperatorOutcome("failed", exc.reason, retryable=False)
    append_log(ctx.log_path, line, level="INFO")
    if preview:
        detail = (
            f"preview only; validated {imported} {_rows_noun(imported)} -> "
            f"{request.target_table}"
        )
        outcome_message = f"preview only: validated {imported} {_rows_noun(imported)}"
    else:
        detail = (
            f"{shown_source} -> {request.target_table}: "
            f"imported {imported} {_rows_noun(imported)}"
        )
        outcome_message = "completed"
    append_log(ctx.log_path, exited_message(_OPERATOR, 0, detail), level="INFO")
    return OperatorOutcome("success", outcome_message)


def check(config: dict, env: CheckEnv) -> str | None:
    try:
        request = parse_import(config)
    except FileImportRejected as exc:
        return f"{_OPERATOR}: {exc.reason}"
    try:
        with get_session_factory()() as session:
            credentials.resolve_data_source(session, request.data_source)
    except credentials.DataSourceNotFound:
        return f"{_OPERATOR}: data source not found"
    except SqlDriverError as exc:
        return f"{_OPERATOR}: {exc}"
    except credentials.CredentialError:
        return f"{_OPERATOR}: credential decrypt failed"
    if not _is_dynamic(request.source_path):
        try:
            _check_static_source(request, env.run_id)
        except FileImportRejected as exc:
            return f"{_OPERATOR}: {exc.reason}"
    return None


def resolve_source_path(
    dag_id: int,
    run_id: int,
    source_path: str,
    *,
    create_run_dir: bool = True,
) -> Path:
    """Resolve a source path inside the run folder or a pinned Run Input folder.

    Relative paths use ``resolve_run_file`` exactly like SFTP and HTTP. An
    absolute path is accepted only when it names a file inside this run's
    shared folder or inside one of this run's ``to-input-<run_id>-<token>``
    folders created by Run Input file binding.
    """
    if (
        not isinstance(source_path, str)
        or source_path == ""
        or "\x00" in source_path
        or "\\" in source_path
        or _DRIVE.match(source_path)
    ):
        raise RunFileError("path escapes the run directory")
    if not source_path.startswith("/"):
        root = (
            run_directory(dag_id, run_id)
            if create_run_dir
            else existing_run_directory(dag_id, run_id)
        )
        if root is None:
            raise RunFileError("file is missing")
        return resolve_run_file(root, source_path, must_exist=True)
    if any(part in {"", ".", ".."} for part in source_path.split("/")[1:]):
        raise RunFileError("path escapes the run directory")
    candidate = Path(source_path)
    root = (
        run_directory(dag_id, run_id)
        if create_run_dir
        else existing_run_directory(dag_id, run_id)
    )
    if root is not None and candidate.is_relative_to(root) and candidate != root:
        return resolve_run_file(
            root, str(candidate.relative_to(root)), must_exist=True
        )
    pinned = _resolve_pinned_input(run_id, candidate)
    if pinned is not None:
        return pinned
    raise RunFileError("path escapes the run directory")


def _resolve_pinned_input(run_id: int, candidate: Path) -> Path | None:
    """Return the real file below this run's pinned input dir, or None if outside.

    The pinned token directories are created as 0700 siblings of ``files`` by
    ``run_inputs._input_root``. Every path component below the matched root is
    checked with lstat so no symlink can escape it.
    """
    workdir = Path(os.path.realpath(get_settings().operator_workdir_path()))
    if not workdir.is_dir():
        return None
    for entry in workdir.iterdir():
        match = _PINNED_INPUT.fullmatch(entry.name)
        if match is None or int(match.group(1)) != run_id:
            continue
        try:
            if entry.is_symlink() or not entry.is_dir():
                continue
        except OSError:
            continue
        root = Path(os.path.realpath(entry))
        if root.parent != workdir or root == workdir:
            continue
        if not candidate.is_relative_to(root) or candidate == root:
            continue
        relative = candidate.relative_to(root)
        current = root
        info: os.stat_result | None = None
        for part in relative.parts:
            if part in {"", ".", ".."}:
                raise RunFileError("path escapes the run directory")
            current = current / part
            try:
                info = os.lstat(current)
            except FileNotFoundError:
                raise RunFileError("file is missing") from None
            except OSError:
                raise RunFileError("file is missing") from None
            if stat.S_ISLNK(info.st_mode):
                raise RunFileError("path escapes the run directory")
        if info is None or not stat.S_ISREG(info.st_mode):
            raise RunFileError("path is not a file")
        return current
    return None


def _open_source(
    path: Path, request: FileImportRequest, kind: ResolvedFormat
) -> "contextmanager[_OpenedSource]":
    if kind.kind == "csv":
        return _open_csv(path, request)
    return _open_xlsx(path, request)


@contextmanager
def _open_csv(path: Path, request: FileImportRequest) -> Iterator[_OpenedSource]:
    try:
        codec = codecs.lookup(request.encoding).name
    except (LookupError, ValueError):
        raise FileImportRejected("encoding is invalid") from None
    if not _is_text_encoding(request.encoding):
        raise FileImportRejected("encoding is invalid")
    # CSV exported by SQL Export defaults to UTF-8 with BOM. Reading through
    # utf-8-sig for a plain utf-8 request makes that round-trip seamless while
    # leaving all other encodings under the caller's control.
    read_encoding = "utf-8-sig" if codec == "utf-8" else request.encoding
    try:
        handle = path.open("r", encoding=read_encoding, newline="")
    except LookupError:
        raise FileImportRejected("encoding is invalid") from None
    except ValueError:
        raise FileImportRejected("file could not be decoded") from None
    except OSError:
        raise FileImportRejected("file could not be read") from None
    try:
        reader = csv.reader(handle, delimiter=request.delimiter, strict=True)
        try:
            header = next(reader, None)
        except csv.Error as exc:
            raise FileImportRejected(_csv_error_reason(exc)) from None
        except (UnicodeError, LookupError):
            raise FileImportRejected("file could not be decoded") from None
        except ValueError:
            raise FileImportRejected("file could not be decoded") from None
        if header is None:
            raise FileImportRejected("file is empty")
        columns, indices = _columns(header, request.column_mapping)

        def rows() -> Iterator[list[object]]:
            try:
                for raw in reader:
                    if raw == []:
                        continue
                    yield list(raw)
            except UnicodeError:
                raise FileImportRejected("file could not be decoded") from None
            except (LookupError, ValueError):
                raise FileImportRejected("file could not be decoded") from None
            except csv.Error as exc:
                raise FileImportRejected(_csv_error_reason(exc)) from None

        yield _OpenedSource(
            width=len(header),
            indices=indices,
            columns=columns,
            raw_rows=rows(),
        )
    finally:
        handle.close()


def _csv_error_reason(exc: csv.Error) -> str:
    if "field larger than field limit" in str(exc).lower():
        return "CSV cell exceeds the maximum field size"
    return "file is not valid CSV"


def _is_text_encoding(name: str) -> bool:
    try:
        info = codecs.lookup(name)
    except (LookupError, ValueError):
        return False
    flag = getattr(info, "_is_text_encoding", None)
    if flag is not None:
        return bool(flag)
    try:
        "".encode(name)
    except (LookupError, ValueError):
        return False
    return True


@contextmanager
def _open_xlsx(path: Path, request: FileImportRequest) -> Iterator[_OpenedSource]:
    try:
        archive = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError):
        raise FileImportRejected("file is not a valid XLSX") from None
    try:
        try:
            rows = _xlsx_rows(archive, request.sheet_name)
            first = next(rows, None)
        except FileImportRejected:
            raise
        except (KeyError, zipfile.BadZipFile, ET.ParseError, OSError, ValueError):
            raise FileImportRejected("file is not a valid XLSX") from None
        if first is None:
            raise FileImportRejected("file is empty")
        header = _xlsx_header(first)
        columns, indices = _columns(header, request.column_mapping)
        yield _OpenedSource(
            width=len(header),
            indices=indices,
            columns=columns,
            raw_rows=rows,
            strict_width=False,
        )
    finally:
        archive.close()


def _xlsx_rows(
    archive: zipfile.ZipFile, sheet_name: str | None
) -> Iterator[list[object]]:
    workbook = _read_xml(archive, "xl/workbook.xml")
    root = ET.fromstring(workbook)
    rels = _workbook_relationships(archive)
    sheets: list[tuple[str, str]] = []
    for sheet in (item for item in root.iter() if _local(item.tag) == "sheet"):
        name = sheet.get("name")
        rel_id = sheet.get("id")
        if rel_id is None:
            rel_id = next(
                (value for key, value in sheet.attrib.items() if key.endswith("}id")),
                None,
            )
        if name is None or rel_id is None:
            raise FileImportRejected("file is not a valid XLSX")
        target = rels.get(rel_id)
        if target is None:
            raise FileImportRejected("file is not a valid XLSX")
        sheets.append((name, target))
    if not sheets:
        raise FileImportRejected("file is not a valid XLSX")
    chosen: tuple[str, str] | None = None
    if sheet_name is None:
        chosen = sheets[0]
    else:
        chosen = next((item for item in sheets if item[0] == sheet_name), None)
        if chosen is None:
            raise FileImportRejected("sheet not found")
    shared = _shared_strings(archive)
    member = chosen[1]
    sheet_xml = _read_xml(archive, member)
    _reject_xml_doctype(sheet_xml)
    values = _iter_sheet_rows(sheet_xml, shared)
    return values


def _workbook_relationships(archive: zipfile.ZipFile) -> dict[str, str]:
    rels: dict[str, str] = {}
    try:
        raw = _read_xml(archive, "xl/_rels/workbook.xml.rels")
    except FileImportRejected:
        return rels
    root = ET.fromstring(raw)
    for rel in _children(root, "Relationship"):
        rel_id = rel.get("Id")
        target = rel.get("Target")
        mode = rel.get("TargetMode")
        if not rel_id or not target or (mode and mode.lower() == "external"):
            continue
        if target.startswith("/"):
            member = target.lstrip("/")
        else:
            member = _normalize_zip_member("xl", target)
        if member is not None:
            rels[rel_id] = member
    return rels


def _normalize_zip_member(base: str, target: str) -> str | None:
    parts: list[str] = []
    for part in f"{base}/{target}".split("/"):
        if part in {"", "."}:
            continue
        if part == "..":
            if not parts:
                return None
            parts.pop()
        else:
            parts.append(part)
    joined = "/".join(parts)
    if not joined or joined.startswith("../"):
        return None
    return joined


def _shared_strings(archive: zipfile.ZipFile) -> tuple[str, ...]:
    if "xl/sharedStrings.xml" not in archive.namelist():
        return ()
    raw = _read_xml(archive, "xl/sharedStrings.xml")
    _reject_xml_doctype(raw)
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        raise FileImportRejected("file is not a valid XLSX") from None
    values: list[str] = []
    for si in _children(root, "si"):
        texts = [
            node.text or ""
            for node in si.iter()
            if _local(node.tag) == "t"
        ]
        values.append("".join(texts))
    return tuple(values)


def _iter_sheet_rows(data: bytes, shared: tuple[str, ...]) -> Iterator[list[object]]:
    stream = io.BytesIO(data)
    root: ET.Element | None = None
    try:
        context = ET.iterparse(stream, events=("start", "end"))
        for event, elem in context:
            if root is None:
                root = elem
                continue
            if event != "end" or _local(elem.tag) != "row":
                continue
            cells: list[object] = []
            max_col = 0
            for cell in elem:
                if _local(cell.tag) != "c":
                    continue
                ref = cell.get("r")
                col = _cell_column(ref) if ref else max_col + 1
                if col < 1 or col > MAX_XLSX_COLUMN:
                    raise FileImportRejected("file is not a valid XLSX")
                if col > max_col:
                    cells.extend([None] * (col - max_col - 1))
                    cells.append(_xlsx_cell_value(cell, shared))
                    max_col = col
                else:
                    cells[col - 1] = _xlsx_cell_value(cell, shared)
            elem.clear()
            if root is not None:
                root.clear()
            if cells:
                yield cells
    except (ET.ParseError, KeyError, ValueError):
        raise FileImportRejected("file is not a valid XLSX") from None


def _xlsx_cell_value(cell: ET.Element, shared: tuple[str, ...]) -> object:
    kind = cell.get("t")
    if kind == "inlineStr":
        texts = [
            node.text or ""
            for node in cell.iter()
            if _local(node.tag) == "t"
        ]
        text = "".join(texts)
        return text if text != "" else None
    value = next(
        (child.text or "" for child in cell if _local(child.tag) == "v"),
        None,
    )
    if value is None:
        if kind == "str":
            return None
        return None
    if kind == "s":
        try:
            index = int(value)
            return shared[index]
        except (ValueError, IndexError):
            raise FileImportRejected("file is not a valid XLSX") from None
    if kind == "b":
        return value.strip().lower() in {"1", "true"}
    if kind == "e":
        raise FileImportRejected("file is not a valid XLSX")
    if kind in {"str", "d"}:
        return value if value != "" else None
    if kind in {None, "n"}:
        text = value.strip()
        if text == "":
            return None
        if re.fullmatch(r"[+-]?\d+", text):
            try:
                return int(text)
            except ValueError:
                pass
        try:
            number = float(text)
        except ValueError:
            raise FileImportRejected("file is not a valid XLSX") from None
        if number != number or number in (float("inf"), float("-inf")):
            raise FileImportRejected("file is not a valid XLSX")
        return number
    raise FileImportRejected("file is not a valid XLSX")


def _xlsx_header(row: list[object]) -> list[str]:
    header: list[str] = []
    for value in row:
        if value is None:
            header.append("")
        elif isinstance(value, bool):
            header.append("true" if value else "false")
        elif isinstance(value, float) and value.is_integer():
            header.append(str(int(value)))
        else:
            header.append(str(value))
    return header


def _cell_column(ref: str) -> int:
    match = re.match(r"^([A-Za-z]+)", ref or "")
    if match is None:
        return 0
    col = 0
    for char in match.group(1).upper():
        col = col * 26 + (ord(char) - 64)
        if col > MAX_XLSX_COLUMN:
            return 0
    return col


def _read_xml(archive: zipfile.ZipFile, member: str) -> bytes:
    try:
        info = archive.getinfo(member)
    except KeyError:
        raise FileImportRejected("file is not a valid XLSX") from None
    if info.file_size > MAX_XLSX_XML_BYTES:
        raise FileImportRejected("file is too large")
    try:
        with archive.open(info) as handle:
            data = handle.read(MAX_XLSX_XML_BYTES + 1)
    except (zipfile.BadZipFile, OSError):
        raise FileImportRejected("file is not a valid XLSX") from None
    if len(data) > MAX_XLSX_XML_BYTES:
        raise FileImportRejected("file is too large")
    _reject_xml_doctype(data)
    return data


def _reject_xml_doctype(data: bytes) -> None:
    head = data[:4096].upper()
    if b"<!DOCTYPE" in head or b"<!ENTITY" in head:
        raise FileImportRejected("file is not a valid XLSX")


def _children(element: ET.Element, name: str) -> Iterator[ET.Element]:
    for child in element:
        if _local(child.tag) == name:
            yield child


def _local(tag: object) -> str:
    if not isinstance(tag, str):
        return ""
    return tag.rsplit("}", 1)[-1]


def _columns(
    header: list[str], mapping: tuple[tuple[str, str], ...] | None
) -> tuple[tuple[str, ...], tuple[int, ...]]:
    if not header:
        raise FileImportRejected("header row is empty")
    cleaned = list(header)
    cleaned[0] = cleaned[0].lstrip("\ufeff")
    if any(not isinstance(value, str) or value.strip() == "" for value in cleaned):
        raise FileImportRejected("header row has an empty column")
    folded = [value.casefold() for value in cleaned]
    if len(set(folded)) != len(folded):
        raise FileImportRejected("header row has duplicate column names")
    if mapping is None:
        columns = tuple(cleaned)
        for column in columns:
            _check_column(column)
        return columns, tuple(range(len(cleaned)))
    positions = {name: index for index, name in enumerate(cleaned)}
    columns: list[str] = []
    indices: list[int] = []
    seen: set[str] = set()
    for source, target in mapping:
        if source not in positions:
            raise FileImportRejected(f"column_mapping header not found: {_safe_label(source)}")
        _check_column(target)
        folded_target = target.casefold()
        if folded_target in seen:
            raise FileImportRejected(f"column_mapping has duplicate column: {target}")
        seen.add(folded_target)
        columns.append(target)
        indices.append(positions[source])
    return tuple(columns), tuple(indices)


def _check_column(value: str) -> None:
    if _COLUMN.fullmatch(value) is None:
        raise FileImportRejected(f"column name is invalid: {_safe_label(value)}")


def _source_ref(value: object) -> str:
    if (
        isinstance(value, bool)
        or not isinstance(value, (str, int))
        or str(value).strip() == ""
    ):
        raise FileImportRejected("data_source is required")
    return str(value)


def _required_path(value: object) -> str:
    if not isinstance(value, str) or value.strip() == "" or "\x00" in value:
        raise FileImportRejected("source_path is required")
    return value


def _choice(
    value: object,
    allowed: tuple[str, ...],
    default: str,
    name: str,
) -> str:
    if value is None:
        return default
    if not isinstance(value, str) or value not in allowed:
        raise FileImportRejected(f"{name} must be " + _option_list(allowed))
    return value


def _option_list(values: tuple[str, ...]) -> str:
    if len(values) == 1:
        return values[0]
    if len(values) == 2:
        return f"{values[0]} or {values[1]}"
    return ", ".join(values[:-1]) + f", or {values[-1]}"


def _sheet_name(value: object) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise FileImportRejected("sheet_name is invalid")
    if value.strip() == "":
        return None
    if "\x00" in value:
        raise FileImportRejected("sheet_name is invalid")
    return value


def _delimiter(value: object) -> str:
    if value is None:
        return ","
    if (
        not isinstance(value, str)
        or len(value) != 1
        or value in {"\r", "\n", "\x00"}
    ):
        raise FileImportRejected("delimiter must be one character")
    return value


def _encoding(value: object) -> str:
    if value is None:
        return "utf-8"
    if not isinstance(value, str) or value.strip() == "" or "\x00" in value:
        raise FileImportRejected("encoding is invalid")
    if not _is_text_encoding(value):
        raise FileImportRejected("encoding is invalid")
    return value


def _target_table(value: object) -> str:
    if not isinstance(value, str) or value.strip() == "":
        raise FileImportRejected("target_table is required")
    if _TABLE.fullmatch(value) is None:
        raise FileImportRejected("target_table must be a valid SQL identifier")
    return value


def _column_mapping(value: object) -> tuple[tuple[str, str], ...] | None:
    if value is None or (isinstance(value, str) and value.strip() == ""):
        return None
    parsed: object = value
    if isinstance(value, str):
        def no_duplicates(pairs: list[tuple[str, object]]) -> dict[str, object]:
            result: dict[str, object] = {}
            for key, item in pairs:
                if key in result:
                    raise FileImportRejected("column_mapping has duplicate keys")
                result[key] = item
            return result

        try:
            parsed = json.loads(value, object_pairs_hook=no_duplicates)
        except FileImportRejected:
            raise
        except (json.JSONDecodeError, ValueError):
            raise FileImportRejected("column_mapping must be a JSON object") from None
    if not isinstance(parsed, dict):
        raise FileImportRejected("column_mapping must be a JSON object")
    if not parsed:
        return None
    pairs: list[tuple[str, str]] = []
    seen_targets: set[str] = set()
    for source, target in parsed.items():
        if not isinstance(source, str) or source.strip() == "" or "\x00" in source:
            raise FileImportRejected("column_mapping header is invalid")
        if not isinstance(target, str):
            raise FileImportRejected("column_mapping column name is invalid")
        _check_column(target)
        folded = target.casefold()
        if folded in seen_targets:
            raise FileImportRejected(f"column_mapping has duplicate column: {target}")
        seen_targets.add(folded)
        pairs.append((source, target))
    return tuple(pairs)


def _bounded_int(
    value: object,
    name: str,
    *,
    default: int,
    minimum: int,
    maximum: int | None,
    clamp: bool,
) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int):
        raise FileImportRejected(f"{name} must be an integer")
    if clamp:
        if maximum is not None:
            return max(minimum, min(maximum, value))
        return max(minimum, value)
    if value < minimum:
        raise FileImportRejected(f"{name} must be at least {minimum}")
    if maximum is not None and value > maximum:
        raise FileImportRejected(f"{name} must be at most {maximum}")
    return value


def _format_of(
    configured: Literal["auto", "csv", "xlsx"], path: Path
) -> ResolvedFormat:
    if configured != "auto":
        return ResolvedFormat(configured)
    suffix = path.suffix.lower()
    if suffix == ".csv":
        return ResolvedFormat("csv")
    if suffix == ".xlsx":
        return ResolvedFormat("xlsx")
    raise FileImportRejected("file_format cannot be inferred from source_path")


def _preflight_file(path: Path) -> None:
    try:
        info = path.stat()
    except OSError:
        raise FileImportRejected("file could not be read") from None
    if not stat.S_ISREG(info.st_mode):
        raise FileImportRejected("path is not a file")
    if info.st_size > MAX_FILE_BYTES:
        raise FileImportRejected("file is too large")


def _xcom_payload(request: FileImportRequest, rows: int) -> dict[str, object]:
    return {
        "rows_imported": rows,
        "target_table": request.target_table,
        "source_path": request.source_path,
    }


def _preflight_xcom(request: FileImportRequest) -> None:
    try:
        xcom_line(_xcom_payload(request, 0))
    except XcomError as exc:
        raise FileImportRejected(exc.reason) from None


def _import_rows(
    connection: object,
    request: FileImportRequest,
    opened: _OpenedSource,
    ctx: AttemptCtx,
) -> int:
    shown_source = _shown_source(ctx.visible, request.source_path)
    prefix = "preview only: " if ctx.preview else ""
    append_log(
        ctx.log_path,
        running_message(
            _OPERATOR,
            f"{prefix}{shown_source} -> {request.target_table} ({request.write_mode})",
        ),
        level="INFO",
    )
    cursor = connection.cursor()
    try:
        if not apply_statement_timeout(connection, cursor, ctx.timeout_seconds):
            if ctx.timeout_seconds is not None:
                append_log(
                    ctx.log_path,
                    f"{_OPERATOR} continued without a statement timeout",
                    level="WARN",
                )
        _check_cancel(ctx)
        table_sql = quote_sql_identifier(connection, request.target_table, qualified=True)
        column_sql = ", ".join(
            quote_sql_identifier(connection, column) for column in opened.columns
        )
        placeholders = insert_placeholders(connection, len(opened.columns))
        insert_sql = f"INSERT INTO {table_sql} ({column_sql}) VALUES ({placeholders})"
        if request.write_mode == "truncate_insert":
            _check_cancel(ctx)
            cursor.execute(f"DELETE FROM {table_sql}")
        batch: list[tuple[object, ...]] = []
        imported = 0
        for raw in opened.raw_rows:
            _check_cancel(ctx)
            if imported >= request.max_rows:
                raise FileImportRejected(
                    f"row count exceeds max_rows ({request.max_rows})"
                )
            batch.append(opened.project(raw))
            imported += 1
            if len(batch) >= request.batch_size:
                _check_cancel(ctx)
                cursor.executemany(insert_sql, batch)
                batch.clear()
        if batch:
            _check_cancel(ctx)
            cursor.executemany(insert_sql, batch)
        return imported
    finally:
        try:
            cursor.close()
        except Exception:
            pass


def _check_cancel(ctx: AttemptCtx) -> None:
    if ctx.cancel.cancelled:
        raise _Cancelled()


def _prepare_preview_transaction(connection: object) -> None:
    """Make sure preview validation cannot auto-commit a clear or insert."""
    attr = getattr(connection, "autocommit", None)
    getter = getattr(connection, "get_autocommit", None)

    def state() -> bool | None:
        if callable(getter):
            try:
                return bool(getter())
            except Exception:
                return None
        if isinstance(attr, bool):
            return attr
        return None

    current = state()
    if current is not True:
        return
    try:
        if callable(attr):
            attr(False)
        else:
            setattr(connection, "autocommit", False)
    except Exception:
        raise FileImportRejected("preview requires a transactional connection") from None
    if state() is not False:
        raise FileImportRejected("preview requires a transactional connection")


def _rollback(connection: object) -> None:
    try:
        connection.rollback()
    except Exception:
        pass


def _close(connection: object) -> None:
    try:
        connection.close()
    except Exception:
        pass


def _failure_reason(exc: Exception) -> str:
    text = str(exc).strip()
    if not text:
        return "import failed"
    line = text.splitlines()[0].strip()
    return line[:240] if line else "import failed"


def _is_timeout(exc: Exception, reason: str) -> bool:
    if getattr(exc, "sqlstate", None) == "57014":
        return True
    if getattr(exc, "errno", None) == 3024:
        return True
    lowered = reason.lower()
    return lowered == "timeout" or "timeout" in lowered or "timed out" in lowered


def _shown_source(visible: Mapping[str, object], fallback: str) -> str:
    value = visible.get("source_path")
    return value if isinstance(value, str) and value.strip() else fallback


def _safe_label(value: str) -> str:
    text = " ".join(value.split())
    return text[:80] if len(text) > 80 else text


def _rows_noun(count: int) -> str:
    return "row" if count == 1 else "rows"


def _cell_or_none(value: object) -> object:
    return None if value == "" else value


def _is_dynamic(value: str) -> bool:
    return "{{" in value or "}}" in value


def _check_static_source(request: FileImportRequest, run_id: int | None) -> None:
    if not _is_dynamic(request.source_path):
        if request.file_format == "auto":
            suffix = Path(request.source_path).suffix.lower()
            if suffix not in {".csv", ".xlsx"}:
                raise FileImportRejected("file_format cannot be inferred from source_path")
    if run_id is None:
        _validate_static_path_shape(request.source_path)
        return
    with get_session_factory()() as session:
        run = session.get(Run, run_id)
        dag_id = run.dag_id if run is not None else None
    if dag_id is None:
        _validate_static_path_shape(request.source_path)
        return
    try:
        resolved = resolve_source_path(
            dag_id, run_id, request.source_path, create_run_dir=False
        )
    except RunFileError as exc:
        raise FileImportRejected(exc.reason) from None
    _format_of(request.file_format, resolved)
    _preflight_file(resolved)


def _validate_static_path_shape(source_path: str) -> None:
    if "\x00" in source_path or "\\" in source_path or _DRIVE.match(source_path):
        raise FileImportRejected("path escapes the run directory")
    if source_path.startswith("/"):
        if any(part in {"", ".", ".."} for part in source_path.split("/")[1:]):
            raise FileImportRejected("path escapes the run directory")
        return
    parts = source_path.split("/")
    if source_path == "" or any(part in {"", ".", ".."} for part in parts):
        raise FileImportRejected("path escapes the run directory")
