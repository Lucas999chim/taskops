from __future__ import annotations

import gzip
import io
import json
import stat
import uuid
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest
from app.services.logs import log_message
from app.services.operators.binding import AttemptCtx
from app.services.operators.file_compress import (
    FileCompressRejected,
    _extract_zip_members,
    _plan_zip,
    check,
    execute,
    parse_request,
)
from app.services.run_files import list_run_artifacts, run_directory
from app.services.xcom import parse_xcom_typed
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


class _Watch:
    def __init__(self, cancelled: bool = False) -> None:
        self.cancelled = cancelled

    def bind_sql(self, connection: object) -> None:
        return None


def _suffix() -> str:
    return uuid.uuid4().hex[:10]


def _ctx(
    tmp_path: Path,
    config: dict,
    *,
    dag_id: int = 7,
    run_id: int = 11,
    attempt_id: int = 3,
    cancelled: bool = False,
) -> AttemptCtx:
    root = run_directory(dag_id, run_id)
    return AttemptCtx(
        operator="file_compress",
        run_id=run_id,
        dag_id=dag_id,
        attempt_id=attempt_id,
        node_id="compress",
        config=config,
        visible=config,
        log_path=tmp_path / f"attempt-{attempt_id}.log",
        cancel=_Watch(cancelled),  # type: ignore[arg-type]
        timeout_seconds=30,
        run_dir=root,
        parents=set(),
        typed={},
        outgoing=(),
    )


def _run_dir(ctx: AttemptCtx) -> Path:
    return run_directory(ctx.dag_id, ctx.run_id)


def _seed(root: Path, relative: str, data: bytes) -> Path:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def _messages(ctx: AttemptCtx) -> list[str]:
    if not ctx.log_path.is_file():
        return []
    return [log_message(line) for line in ctx.log_path.read_text(encoding="utf-8").splitlines()]


def _xcom(ctx: AttemptCtx) -> dict[str, object]:
    return parse_xcom_typed(ctx.log_path.read_text(encoding="utf-8"))


def _partials(root: Path) -> list[Path]:
    return [path for path in root.rglob("*") if path.name.endswith(".partial") or path.name.startswith(".filecompress-")]


def _zip_bytes(entries: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
    return buffer.getvalue()


def _symlink_zip_bytes(member: str, target: str) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        info = zipfile.ZipInfo(member)
        info.create_system = 3
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(info, target)
    return buffer.getvalue()


# ---------------------------------------------------------------------------
# Config parsing
# ---------------------------------------------------------------------------


def test_parse_request_defaults_and_source_splitting():
    request = parse_request({"source_paths": " exports/*.xlsx , reports/a.csv\nnotes.txt ", "output_path": "archives/all.zip"})
    assert request.action == "compress"
    assert request.format == "zip"
    assert request.overwrite is True
    assert request.source_paths == ("exports/*.xlsx", "reports/a.csv", "notes.txt")
    assert request.output_path == "archives/all.zip"
    assert request.output_is_dir_hint is False

    listed = parse_request(
        {
            "action": "compress",
            "format": "gzip",
            "source_paths": ["a.txt", "b\r\nc,d"],
            "output_path": "out.gz",
            "overwrite": False,
        }
    )
    assert listed.source_paths == ("a.txt", "b", "c", "d")
    assert listed.format == "gzip"
    assert listed.overwrite is False

    extract = parse_request(
        {"action": "extract", "format": "zip", "source_paths": "bundle.zip", "output_path": "unpacked/"}
    )
    assert extract.action == "extract"
    assert extract.output_path == "unpacked"
    assert extract.output_is_dir_hint is True


@pytest.mark.parametrize(
    ("config", "reason"),
    [
        ({"output_path": "out.zip"}, "source_paths is required"),
        ({"source_paths": " , \n ", "output_path": "out.zip"}, "source_paths is required"),
        ({"source_paths": 5, "output_path": "out.zip"}, "source_paths must be a list of relative paths"),
        ({"source_paths": ["a.txt", 3], "output_path": "out.zip"}, "source_paths must be a list of relative paths"),
        ({"source_paths": "a.txt"}, "output_path is required"),
        ({"source_paths": "a.txt", "output_path": " "}, "output_path is required"),
        ({"source_paths": "a.txt", "output_path": "out.zip/", "action": "compress"}, "output_path must name a file"),
        ({"source_paths": "a.txt", "output_path": "out.zip", "action": "zip"}, "action must be compress or extract"),
        ({"source_paths": "a.txt", "output_path": "out.zip", "format": "tar"}, "format must be zip or gzip"),
        ({"source_paths": "a.txt", "output_path": "out.zip", "overwrite": "yes"}, "overwrite must be true or false"),
        ({"source_paths": "../a.txt", "output_path": "out.zip"}, "source_paths escapes the run directory"),
        ({"source_paths": "/etc/passwd", "output_path": "out.zip"}, "source_paths escapes the run directory"),
        ({"source_paths": "a/../b.txt", "output_path": "out.zip"}, "source_paths escapes the run directory"),
        ({"source_paths": "a\\b.txt", "output_path": "out.zip"}, "source_paths escapes the run directory"),
        ({"source_paths": "C:/a.txt", "output_path": "out.zip"}, "source_paths escapes the run directory"),
        ({"source_paths": "a.txt", "output_path": "../out.zip"}, "output_path escapes the run directory"),
        ({"source_paths": "a.txt", "output_path": "/tmp/out.zip"}, "output_path escapes the run directory"),
        ({"source_paths": "a.txt", "output_path": "a/../out.zip"}, "output_path escapes the run directory"),
        ({"source_paths": "a.txt", "output_path": "a//out.zip"}, "output_path escapes the run directory"),
        ({"source_paths": "a.txt", "output_path": "a\\out.zip"}, "output_path escapes the run directory"),
        ({"source_paths": "a.txt", "output_path": "C:/out.zip"}, "output_path escapes the run directory"),
        (
            {"action": "extract", "source_paths": "a.zip, b.zip", "output_path": "out"},
            "extract requires exactly one archive in source_paths",
        ),
        (
            {"action": "extract", "source_paths": "*.zip", "output_path": "out"},
            "extract source_paths must name one archive without glob patterns",
        ),
        (
            {"action": "extract", "source_paths": ["a.zip", "b.zip"], "output_path": "out"},
            "extract requires exactly one archive in source_paths",
        ),
        (
            {"action": "extract", "source_paths": "a.zip", "output_path": "../out"},
            "output_path escapes the run directory",
        ),
        (
            {"action": "extract", "source_paths": "a.zip", "output_path": "/out"},
            "output_path escapes the run directory",
        ),
    ],
)
def test_parse_request_rejects_invalid_and_escaping_values(config, reason):
    with pytest.raises(FileCompressRejected) as caught:
        parse_request(config)
    assert reason in caught.value.reason


# ---------------------------------------------------------------------------
# Compress
# ---------------------------------------------------------------------------


def test_compress_zip_glob_preserves_relative_names_and_publishes_xcom(tmp_path):
    ctx = _ctx(tmp_path, {"action": "compress", "format": "zip", "source_paths": "exports/*.csv", "output_path": "archives/exports.zip"})
    root = _run_dir(ctx)
    _seed(root, "exports/day1.csv", b"id,name\n1,Ada\n")
    _seed(root, "exports/day2.csv", b"id,name\n2,Bo\n")
    _seed(root, "exports/readme.txt", b"ignored")
    _seed(root, "top.csv", b"top")

    outcome = execute(ctx)

    assert outcome.status == "success", outcome.message
    final = root / "archives/exports.zip"
    assert final.is_file()
    with zipfile.ZipFile(final) as archive:
        assert archive.namelist() == ["exports/day1.csv", "exports/day2.csv"]
        assert archive.read("exports/day1.csv") == b"id,name\n1,Ada\n"
        assert archive.read("exports/day2.csv") == b"id,name\n2,Bo\n"
        assert archive.testzip() is None
    values = _xcom(ctx)
    assert values["output_path"] == "archives/exports.zip"
    assert values["file_count"] == 2
    assert values["size_bytes"] == final.stat().st_size
    assert json.loads(values["files"]) == ["exports/day1.csv", "exports/day2.csv"]
    messages = _messages(ctx)
    assert "started file_compress" in messages
    assert any("exited with code 0" in message for message in messages)
    assert _partials(root) == []
    artifacts = list_run_artifacts(ctx.dag_id, ctx.run_id)
    by_path = {item["path"]: item for item in artifacts["artifacts"]}
    assert "archives/exports.zip" in by_path
    assert by_path["archives/exports.zip"]["content_type"] == "application/zip"


def test_compress_zip_recursive_glob_and_template_sites_render_strings_and_lists():
    from app.services.operators.catalog import expand_sites
    from app.services.xcom import TemplateScope, render_templates

    raw = {
        "source_paths": ["{{ xcom.export.output_path }}", "exports/**/*.csv"],
        "output_path": "archives/{{ xcom.export.name }}.zip",
    }
    rendered = render_templates(
        raw,
        sites=expand_sites("file_compress"),
        parents={"export"},
        xcom={"export": {"output_path": "exports/day1.csv", "name": "bundle"}},
        scope=TemplateScope(variables={}, inputs={}),
    )
    assert rendered == {
        "source_paths": ["exports/day1.csv", "exports/**/*.csv"],
        "output_path": "archives/bundle.zip",
    }
    assert render_templates(
        {"source_paths": "{{ xcom.export.output_path }}", "output_path": "out.zip"},
        sites=expand_sites("file_compress"),
        parents={"export"},
        xcom={"export": {"output_path": "exports/day1.csv"}},
        scope=TemplateScope(variables={}, inputs={}),
    )["source_paths"] == "exports/day1.csv"


def test_compress_zip_supports_recursive_glob_and_ignores_hidden_files(tmp_path):
    ctx = _ctx(tmp_path, {"source_paths": "exports/**/*.csv", "output_path": "all.zip"})
    root = _run_dir(ctx)
    _seed(root, "exports/a.csv", b"a")
    _seed(root, "exports/nested/b.csv", b"b")
    _seed(root, "exports/.hidden/secret.csv", b"hidden")
    _seed(root, "exports/readme.txt", b"ignored")
    outcome = execute(ctx)
    assert outcome.status == "success", outcome.message
    with zipfile.ZipFile(root / "all.zip") as archive:
        assert archive.namelist() == ["exports/a.csv", "exports/nested/b.csv"]


def test_compress_zip_accepts_list_and_multiple_patterns(tmp_path):
    config = {
        "source_paths": ["top.csv", "exports/*.csv"],
        "output_path": "bundle.zip",
    }
    ctx = _ctx(tmp_path, config)
    root = _run_dir(ctx)
    _seed(root, "top.csv", b"top")
    _seed(root, "exports/a.csv", b"a")
    _seed(root, "exports/b.csv", b"b")

    outcome = execute(ctx)

    assert outcome.status == "success", outcome.message
    with zipfile.ZipFile(root / "bundle.zip") as archive:
        assert archive.namelist() == ["top.csv", "exports/a.csv", "exports/b.csv"]
    values = _xcom(ctx)
    assert values["file_count"] == 3
    assert json.loads(values["files"]) == ["top.csv", "exports/a.csv", "exports/b.csv"]


def test_compress_zip_skips_output_archive_matching_glob(tmp_path):
    ctx = _ctx(tmp_path, {"source_paths": "*.txt", "output_path": "bundle.zip"})
    root = _run_dir(ctx)
    _seed(root, "a.txt", b"a")
    _seed(root, "b.txt", b"b")
    _seed(root, "bundle.zip", b"old archive")

    outcome = execute(ctx)

    assert outcome.status == "success", outcome.message
    with zipfile.ZipFile(root / "bundle.zip") as archive:
        assert archive.namelist() == ["a.txt", "b.txt"]


def test_compress_zip_overwrite_flag(tmp_path):
    root = run_directory(7, 11)
    _seed(root, "a.txt", b"new data")
    _seed(root, "archives/out.zip", b"old bytes")

    refused_ctx = _ctx(tmp_path, {"source_paths": "a.txt", "output_path": "archives/out.zip", "overwrite": False}, attempt_id=1)
    outcome = execute(refused_ctx)
    assert outcome.status == "failed"
    assert "output already exists" in outcome.message
    assert outcome.retryable is False
    assert (root / "archives/out.zip").read_bytes() == b"old bytes"
    assert _partials(root) == []

    allowed_ctx = _ctx(tmp_path, {"source_paths": "a.txt", "output_path": "archives/out.zip", "overwrite": True}, attempt_id=2)
    outcome = execute(allowed_ctx)
    assert outcome.status == "success", outcome.message
    with zipfile.ZipFile(root / "archives/out.zip") as archive:
        assert archive.read("a.txt") == b"new data"
    assert _partials(root) == []


def test_compress_rejects_missing_sources_and_self_overwrite(tmp_path):
    root = run_directory(7, 11)
    _seed(root, "data.txt", b"keep me")

    missing = _ctx(tmp_path, {"source_paths": "missing.txt", "output_path": "out.zip"}, attempt_id=1)
    outcome = execute(missing)
    assert outcome.status == "failed"
    assert "source file is missing: missing.txt" in outcome.message

    no_match = _ctx(tmp_path, {"source_paths": "exports/*.csv", "output_path": "out.zip"}, attempt_id=2)
    outcome = execute(no_match)
    assert outcome.status == "failed"
    assert "source_paths matched no files: exports/*.csv" in outcome.message

    same = _ctx(tmp_path, {"source_paths": "data.txt", "output_path": "data.txt"}, attempt_id=3)
    outcome = execute(same)
    assert outcome.status == "failed"
    assert "output_path cannot overwrite a source file" in outcome.message
    assert (root / "data.txt").read_bytes() == b"keep me"

    directory = _ctx(tmp_path, {"source_paths": "exports", "output_path": "out.zip"}, attempt_id=4)
    (root / "exports").mkdir()
    outcome = execute(directory)
    assert outcome.status == "failed"
    assert "source path is not a file: exports" in outcome.message


def test_compress_gzip_requires_exactly_one_source_file(tmp_path):
    root = run_directory(7, 11)
    payload = b"id,name\n1,Ada\n" * 200
    _seed(root, "data/report.csv", payload)
    _seed(root, "data/other.csv", b"other")

    ok = _ctx(tmp_path, {"format": "gzip", "source_paths": "data/report.csv", "output_path": "out/report.csv.gz"}, attempt_id=1)
    outcome = execute(ok)
    assert outcome.status == "success", outcome.message
    final = root / "out/report.csv.gz"
    raw = final.read_bytes()
    assert raw[:2] == b"\x1f\x8b"
    assert raw[4:8] == b"\x00\x00\x00\x00"  # deterministic mtime
    assert gzip.decompress(raw) == payload
    values = _xcom(ok)
    assert values["output_path"] == "out/report.csv.gz"
    assert values["file_count"] == 1
    assert values["size_bytes"] == len(raw)
    assert json.loads(values["files"]) == ["data/report.csv"]
    assert _partials(root) == []

    too_many = _ctx(tmp_path, {"format": "gzip", "source_paths": "data/*.csv", "output_path": "out/many.gz"}, attempt_id=2)
    outcome = execute(too_many)
    assert outcome.status == "failed"
    assert "gzip compression requires exactly one source file (matched 2)" in outcome.message
    assert not (root / "out/many.gz").exists()

    zero = _ctx(tmp_path, {"format": "gzip", "source_paths": "missing/*.csv", "output_path": "out/none.gz"}, attempt_id=3)
    outcome = execute(zero)
    assert outcome.status == "failed"
    assert "source_paths matched no files" in outcome.message

    exists_ctx = _ctx(tmp_path, {"format": "gzip", "source_paths": "data/report.csv", "output_path": "out/report.csv.gz", "overwrite": False}, attempt_id=4)
    outcome = execute(exists_ctx)
    assert outcome.status == "failed"
    assert "output already exists" in outcome.message


# ---------------------------------------------------------------------------
# Extract
# ---------------------------------------------------------------------------


def test_extract_zip_unpacks_nested_files_and_publishes_xcom(tmp_path):
    root = run_directory(7, 11)
    archive_bytes = _zip_bytes(
        {
            "reports/a.txt": b"alpha",
            "reports/sub/b.txt": b"beta",
            "top.txt": b"top",
        }
    )
    _seed(root, "archives/bundle.zip", archive_bytes)
    ctx = _ctx(tmp_path, {"action": "extract", "format": "zip", "source_paths": "archives/bundle.zip", "output_path": "unpacked/"})
    outcome = execute(ctx)
    assert outcome.status == "success", outcome.message
    assert (root / "unpacked/reports/a.txt").read_bytes() == b"alpha"
    assert (root / "unpacked/reports/sub/b.txt").read_bytes() == b"beta"
    assert (root / "unpacked/top.txt").read_bytes() == b"top"
    values = _xcom(ctx)
    assert values["output_path"] == "unpacked"
    assert values["file_count"] == 3
    assert values["size_bytes"] == 5 + 4 + 3
    assert json.loads(values["files"]) == [
        "unpacked/reports/a.txt",
        "unpacked/reports/sub/b.txt",
        "unpacked/top.txt",
    ]
    assert _partials(root) == []

    refused_ctx = _ctx(tmp_path, {"action": "extract", "format": "zip", "source_paths": "archives/bundle.zip", "output_path": "unpacked", "overwrite": False}, attempt_id=2)
    outcome = execute(refused_ctx)
    assert outcome.status == "failed"
    assert "output already exists: unpacked/reports/a.txt" in outcome.message

    _seed(root, "unpacked/top.txt", b"old")
    overwrite_ctx = _ctx(tmp_path, {"action": "extract", "format": "zip", "source_paths": "archives/bundle.zip", "output_path": "unpacked", "overwrite": True}, attempt_id=3)
    outcome = execute(overwrite_ctx)
    assert outcome.status == "success", outcome.message
    assert (root / "unpacked/top.txt").read_bytes() == b"top"
    assert _partials(root) == []


def test_extract_zip_with_directories_empty_archive_and_file_destination(tmp_path):
    root = run_directory(7, 11)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("empty-dir/", b"")
        archive.writestr("nested/dir/file.txt", b"value")
    _seed(root, "bundle.zip", buffer.getvalue())
    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "bundle.zip", "output_path": "out"}, attempt_id=1)
    outcome = execute(ctx)
    assert outcome.status == "success", outcome.message
    assert (root / "out/empty-dir").is_dir()
    assert (root / "out/nested/dir/file.txt").read_bytes() == b"value"
    assert _xcom(ctx)["file_count"] == 1

    _seed(root, "empty.zip", _zip_bytes({}))
    empty_ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "empty.zip", "output_path": "empty-out"}, attempt_id=2)
    outcome = execute(empty_ctx)
    assert outcome.status == "success", outcome.message
    assert (root / "empty-out").is_dir()
    assert _xcom(empty_ctx)["file_count"] == 0
    assert json.loads(_xcom(empty_ctx)["files"]) == []

    _seed(root, "blocker", b"file")
    blocked_ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "bundle.zip", "output_path": "blocker"}, attempt_id=3)
    outcome = execute(blocked_ctx)
    assert outcome.status == "failed"
    assert "extract destination is not a directory" in outcome.message


def test_extract_gzip_to_file_and_directory(tmp_path):
    root = run_directory(7, 11)
    payload = b"id,name\n1,Ada\n"
    _seed(root, "in/data.csv.gz", gzip.compress(payload))

    file_ctx = _ctx(tmp_path, {"action": "extract", "format": "gzip", "source_paths": "in/data.csv.gz", "output_path": "out/data.csv"}, attempt_id=1)
    outcome = execute(file_ctx)
    assert outcome.status == "success", outcome.message
    assert (root / "out/data.csv").read_bytes() == payload
    values = _xcom(file_ctx)
    assert values["output_path"] == "out/data.csv"
    assert values["file_count"] == 1
    assert values["size_bytes"] == len(payload)
    assert json.loads(values["files"]) == ["out/data.csv"]
    assert _partials(root) == []

    dir_ctx = _ctx(tmp_path, {"action": "extract", "format": "gzip", "source_paths": "in/data.csv.gz", "output_path": "unpacked/"}, attempt_id=2)
    outcome = execute(dir_ctx)
    assert outcome.status == "success", outcome.message
    assert (root / "unpacked/data.csv").read_bytes() == payload
    assert _xcom(dir_ctx)["output_path"] == "unpacked/data.csv"

    (root / "existing").mkdir()
    existing_ctx = _ctx(tmp_path, {"action": "extract", "format": "gzip", "source_paths": "in/data.csv.gz", "output_path": "existing"}, attempt_id=3)
    outcome = execute(existing_ctx)
    assert outcome.status == "success", outcome.message
    assert (root / "existing/data.csv").read_bytes() == payload

    refused_ctx = _ctx(tmp_path, {"action": "extract", "format": "gzip", "source_paths": "in/data.csv.gz", "output_path": "out/data.csv", "overwrite": False}, attempt_id=4)
    outcome = execute(refused_ctx)
    assert outcome.status == "failed"
    assert "output already exists: out/data.csv" in outcome.message

    same_ctx = _ctx(tmp_path, {"action": "extract", "format": "gzip", "source_paths": "in/data.csv.gz", "output_path": "in/data.csv.gz"}, attempt_id=5)
    outcome = execute(same_ctx)
    assert outcome.status == "failed"
    assert "output_path cannot overwrite the source archive" in outcome.message
    assert gzip.decompress((root / "in/data.csv.gz").read_bytes()) == payload

    _seed(root, "in/not-gzip.gz", b"plain text, not gzip")
    invalid_ctx = _ctx(tmp_path, {"action": "extract", "format": "gzip", "source_paths": "in/not-gzip.gz", "output_path": "out/bad.csv"}, attempt_id=6)
    outcome = execute(invalid_ctx)
    assert outcome.status == "failed"
    assert "file is not a valid GZIP archive" in outcome.message
    assert not (root / "out/bad.csv").exists()
    assert _partials(root) == []


def test_extract_gzip_tgz_and_suffixless_names(tmp_path):
    root = run_directory(7, 11)
    _seed(root, "bundle.tgz", gzip.compress(b"tar-like"))
    _seed(root, "raw", gzip.compress(b"raw"))
    tgz_ctx = _ctx(tmp_path, {"action": "extract", "format": "gzip", "source_paths": "bundle.tgz", "output_path": "out/"}, attempt_id=1)
    assert execute(tgz_ctx).status == "success"
    assert (root / "out/bundle.tar").read_bytes() == b"tar-like"
    raw_ctx = _ctx(tmp_path, {"action": "extract", "format": "gzip", "source_paths": "raw", "output_path": "out2/"}, attempt_id=2)
    assert execute(raw_ctx).status == "success"
    assert (root / "out2/raw.out").read_bytes() == b"raw"


@pytest.mark.parametrize(
    "member",
    [
        "../../evil.txt",
        "/etc/evil.txt",
        "dir/../../evil.txt",
        "a/../b.txt",
        "..\\evil.txt",
        "C:/evil.txt",
        "a//b.txt",
        "./rel.txt",
        "a/./b.txt",
    ],
)
def test_extract_zip_rejects_zip_slip_members(tmp_path, member):
    root = run_directory(7, 11)
    _seed(root, "archives/evil.zip", _zip_bytes({member: b"owned"}))
    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "archives/evil.zip", "output_path": "unpacked"})
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "archive member escapes output directory" in outcome.message
    assert outcome.retryable is False
    assert not (root / "unpacked").exists()
    assert not (root.parent.parent / "evil.txt").exists()
    assert _partials(root) == []


def test_extract_zip_rejects_symlink_encrypted_duplicate_and_conflicting_members(tmp_path):
    root = run_directory(7, 11)

    _seed(root, "symlink.zip", _symlink_zip_bytes("link", "/etc/passwd"))
    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "symlink.zip", "output_path": "out-symlink"}, attempt_id=1)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "symlink entry" in outcome.message

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("secret.txt", b"data")
    raw = bytearray(buffer.getvalue())
    local = raw.find(b"PK\x03\x04")
    central = raw.find(b"PK\x01\x02")
    assert local >= 0 and central >= 0
    raw[local + 6] |= 0x01
    raw[central + 8] |= 0x01
    _seed(root, "encrypted.zip", bytes(raw))
    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "encrypted.zip", "output_path": "out-enc"}, attempt_id=2)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "encrypted" in outcome.message

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("same.txt", b"one")
        archive.writestr("same.txt", b"two")
    _seed(root, "duplicate.zip", buffer.getvalue())
    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "duplicate.zip", "output_path": "out-dup"}, attempt_id=3)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "duplicate member" in outcome.message

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("entry", b"file")
        archive.writestr("entry/nested.txt", b"nested")
    _seed(root, "conflict.zip", buffer.getvalue())
    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "conflict.zip", "output_path": "out-conflict"}, attempt_id=4)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "conflicts with another entry" in outcome.message

    _seed(root, "not-a-zip.zip", b"not a zip file")
    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "not-a-zip.zip", "output_path": "out-invalid"}, attempt_id=5)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "file is not a valid ZIP archive" in outcome.message
    assert not (root / "out-symlink").exists()
    assert not (root / "out-enc").exists()
    assert not (root / "out-dup").exists()
    assert not (root / "out-conflict").exists()
    assert _partials(root) == []


def test_extract_zip_bomb_size_cap_and_file_count_cap(tmp_path, monkeypatch):
    root = run_directory(7, 11)
    _seed(root, "bomb.zip", _zip_bytes({"big.txt": b"A" * 4096}))
    monkeypatch.setenv("OPERATOR_MAX_ARCHIVE_BYTES", "1024")
    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "bomb.zip", "output_path": "out"}, attempt_id=1)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "maximum uncompressed size of 1024 bytes" in outcome.message
    assert not (root / "out").exists()
    assert _partials(root) == []

    _seed(root, "spread.zip", _zip_bytes({"a.txt": b"a" * 400, "b.txt": b"b" * 400, "c.txt": b"c" * 400}))
    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "spread.zip", "output_path": "out2"}, attempt_id=2)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "maximum uncompressed size of 1024 bytes" in outcome.message
    assert not (root / "out2").exists()
    assert _partials(root) == []

    monkeypatch.delenv("OPERATOR_MAX_ARCHIVE_BYTES")
    monkeypatch.setenv("OPERATOR_MAX_ARCHIVE_FILES", "3")
    _seed(root, "many.zip", _zip_bytes({"1.txt": b"1", "2.txt": b"2", "3.txt": b"3", "4.txt": b"4"}))
    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "many.zip", "output_path": "out3"}, attempt_id=3)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "maximum file count of 3" in outcome.message
    assert not (root / "out3").exists()
    assert _partials(root) == []

    _seed(root, "bomb.csv.gz", gzip.compress(b"B" * 4096))
    monkeypatch.setenv("OPERATOR_MAX_ARCHIVE_BYTES", "1024")
    ctx = _ctx(tmp_path, {"action": "extract", "format": "gzip", "source_paths": "bomb.csv.gz", "output_path": "out4/bomb.csv"}, attempt_id=4)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "maximum uncompressed size of 1024 bytes" in outcome.message
    assert not (root / "out4/bomb.csv").exists()
    assert _partials(root) == []


def test_extract_streaming_cap_enforced_when_declared_size_lies(tmp_path, monkeypatch):
    monkeypatch.setenv("OPERATOR_MAX_ARCHIVE_BYTES", "1024")

    class FakeInfo:
        filename = "lie.txt"
        flag_bits = 0
        external_attr = 0
        file_size = 10

    class FakeArchive:
        def infolist(self):
            return [FakeInfo()]

        def open(self, info, mode):
            del info, mode
            return io.BytesIO(b"x" * 5000)

    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "lie.zip", "output_path": "out"})
    files, _dirs = _plan_zip(FakeArchive(), 1024, 10)  # type: ignore[arg-type]
    stage = tmp_path / "stage"
    stage.mkdir()
    with pytest.raises(FileCompressRejected, match="maximum uncompressed size of 1024 bytes"):
        _extract_zip_members(FakeArchive(), files, stage, 1024, ctx)  # type: ignore[arg-type]
    assert (stage / "file-0").stat().st_size <= 1024


# ---------------------------------------------------------------------------
# Symlink and traversal guards at the run directory boundary
# ---------------------------------------------------------------------------


def test_symlink_escapes_are_rejected_for_sources_outputs_and_destinations(tmp_path):
    root = run_directory(7, 11)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_bytes(b"secret")
    (outside / "out.zip").write_bytes(b"outside zip")
    (root / "link.txt").symlink_to(outside / "secret.txt")
    (root / "linkdir").symlink_to(outside)
    _seed(root, "real.txt", b"real")
    _seed(root, "archives/ok.zip", _zip_bytes({"a.txt": b"a"}))

    ctx = _ctx(tmp_path, {"source_paths": "link.txt", "output_path": "out.zip"}, attempt_id=1)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "source_paths escapes the run directory" in outcome.message

    ctx = _ctx(tmp_path, {"source_paths": "linkdir/secret.txt", "output_path": "out.zip"}, attempt_id=2)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "source_paths escapes the run directory" in outcome.message

    ctx = _ctx(tmp_path, {"source_paths": "linkdir/*.txt", "output_path": "out.zip"}, attempt_id=3)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "source_paths escapes the run directory" in outcome.message

    ctx = _ctx(tmp_path, {"source_paths": "real.txt", "output_path": "linkdir/out.zip"}, attempt_id=4)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "output_path escapes the run directory" in outcome.message
    assert (outside / "out.zip").read_bytes() == b"outside zip"

    ctx = _ctx(tmp_path, {"source_paths": "real.txt", "output_path": "link.txt"}, attempt_id=5)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "output_path escapes the run directory" in outcome.message
    assert (outside / "secret.txt").read_bytes() == b"secret"

    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "archives/ok.zip", "output_path": "linkdir/unpacked"}, attempt_id=6)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "output_path escapes the run directory" in outcome.message
    assert not (outside / "unpacked").exists()

    _seed(root, "targets/out/a.txt", b"placeholder")
    (root / "targets/out/a.txt").unlink()
    (root / "targets/out/a.txt").symlink_to(outside / "secret.txt")
    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "archives/ok.zip", "output_path": "targets/out"}, attempt_id=7)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "output_path escapes the run directory" in outcome.message
    assert (outside / "secret.txt").read_bytes() == b"secret"

    _seed(root, "targets/out2/keep.txt", b"keep")
    (root / "targets/out2/linkdir").symlink_to(outside)
    _seed(root, "nested.zip", _zip_bytes({"linkdir/evil.txt": b"owned"}))
    ctx = _ctx(tmp_path, {"action": "extract", "source_paths": "nested.zip", "output_path": "targets/out2"}, attempt_id=8)
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "output_path escapes the run directory" in outcome.message
    assert not (outside / "evil.txt").exists()
    assert _partials(root) == []


def test_cancelled_operation_cleans_partial_files(tmp_path):
    root = run_directory(7, 11)
    _seed(root, "a.txt", b"a" * 2048)
    ctx = _ctx(tmp_path, {"source_paths": "a.txt", "output_path": "out.zip"}, cancelled=True)
    outcome = execute(ctx)
    assert outcome.status == "cancelled"
    assert not (root / "out.zip").exists()
    assert _partials(root) == []


def test_check_rejects_static_traversal_without_database():
    env = SimpleNamespace(run_id=None)
    assert (
        check({"source_paths": "a.txt", "output_path": "../out.zip"}, env)  # type: ignore[arg-type]
        == "file_compress: output_path escapes the run directory"
    )
    assert check({"source_paths": "a.txt", "output_path": "out.zip"}, env) is None  # type: ignore[arg-type]
    assert (
        check(
            {"source_paths": "{{ xcom.x.output_path }}", "output_path": "{{ xcom.x.out }}"},
            env,  # type: ignore[arg-type]
        )
        is None
    )


# ---------------------------------------------------------------------------
# API / worker integration
# ---------------------------------------------------------------------------


def _node(node_id: str, operator: str, config: dict, *, pass_output: bool = False) -> dict:
    return {
        "id": node_id,
        "display_name": node_id,
        "operator": operator,
        "config": config,
        "pass_output_to_downstream": pass_output,
    }


def _publish_pipeline(client, nodes: list[dict], edges: list[dict]) -> int:
    created = client.post("/dags", json={"name": f"file-compress-{_suffix()}", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(
        f"/dags/{dag_id}/versions",
        json={"definition": {"nodes": nodes, "edges": edges}},
    )
    assert version.status_code == 201, version.text
    return dag_id


def _run_pipeline(client, dag_id: int) -> dict:
    queued = client.post(f"/dags/{dag_id}/trigger", json={})
    assert queued.status_code == 201, queued.text
    run_id = int(queued.json()["id"])
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}")
    assert body.status_code == 200, body.text
    return body.json()


def _attempt(body: dict, node_id: str) -> dict:
    return next(row for row in body["attempts"] if row["node_id"] == node_id)


def _xcom_values(client, run_id: int, attempt_id: int) -> dict:
    response = client.get(f"/runs/{run_id}/xcom")
    assert response.status_code == 200, response.text
    match = next(row for row in response.json()["attempts"] if row["attempt_id"] == attempt_id)
    assert match["xcom"]["status"] == "ok", match["xcom"]
    return match["xcom"]["values"]


def _log_text(client, run_id: int, attempt_id: int) -> str:
    response = client.get(f"/runs/{run_id}/attempts/{attempt_id}/log")
    assert response.status_code == 200, response.text
    return response.json()["content"]


def test_sql_export_to_file_compress_pipeline_and_artifact_download(client, pg_target):
    suffix = _suffix()
    table = f"fc_src_{suffix}"
    pg_target.execute(f"CREATE TABLE {table}(id INTEGER, name TEXT)")
    pg_target.execute(f"INSERT INTO {table}(id, name) VALUES (1, 'Ada'), (2, 'O''Brien')")
    created = client.post(
        "/data-sources",
        json={
            "name": f"warehouse-{suffix}",
            "jdbc_url": pg_target.jdbc_url,
            "driver": "postgresql",
            "username": pg_target.username,
            "password": pg_target.password,
        },
    )
    assert created.status_code == 201, created.text
    source = created.json()

    nodes = [
        _node("start", "start", {}),
        _node(
            "export",
            "sql_export",
            {
                "data_source": source["id"],
                "format": "csv",
                "sql": f"SELECT id, name FROM {table} ORDER BY id",
                "filename_prefix": "orders-",
            },
            pass_output=True,
        ),
        _node(
            "pack",
            "file_compress",
            {
                "action": "compress",
                "format": "zip",
                "source_paths": "{{ xcom.export.output_path }}",
                "output_path": "archives/orders.zip",
            },
            pass_output=True,
        ),
        _node(
            "unpack",
            "file_compress",
            {
                "action": "extract",
                "format": "zip",
                "source_paths": "{{ xcom.pack.output_path }}",
                "output_path": "unpacked/",
            },
            pass_output=True,
        ),
    ]
    edges = [
        {"source": "start", "target": "export"},
        {"source": "export", "target": "pack"},
        {"source": "pack", "target": "unpack"},
    ]
    dag_id = _publish_pipeline(client, nodes, edges)
    body = _run_pipeline(client, dag_id)
    assert body["status"] == "success", body
    run_id = int(body["id"])
    export_attempt = _attempt(body, "export")
    pack_attempt = _attempt(body, "pack")
    unpack_attempt = _attempt(body, "unpack")
    assert pack_attempt["status"] == "success"
    assert unpack_attempt["status"] == "success"

    export_values = _xcom_values(client, run_id, export_attempt["id"])
    pack_values = _xcom_values(client, run_id, pack_attempt["id"])
    unpack_values = _xcom_values(client, run_id, unpack_attempt["id"])
    assert pack_values["output_path"] == "archives/orders.zip"
    assert pack_values["file_count"] == 1
    assert isinstance(pack_values["size_bytes"], int) and pack_values["size_bytes"] > 0
    assert json.loads(pack_values["files"]) == [export_values["output_path"]]
    assert unpack_values["output_path"] == "unpacked"
    assert unpack_values["file_count"] == 1
    assert json.loads(unpack_values["files"]) == [f"unpacked/{export_values['output_path']}"]
    assert unpack_values["size_bytes"] == export_values["byte_size"]
    log = _log_text(client, run_id, pack_attempt["id"])
    assert "XCOM " in log
    assert "file_compress exited with code 0" in log

    listing = client.get(f"/runs/{run_id}/artifacts")
    assert listing.status_code == 200, listing.text
    paths = {item["path"] for item in listing.json()["artifacts"]}
    assert "archives/orders.zip" in paths
    assert f"unpacked/{export_values['output_path']}" in paths
    assert not any(path.endswith(".partial") or "/." in f"/{path}" for path in paths)

    download = client.get(f"/runs/{run_id}/artifacts/archives/orders.zip")
    assert download.status_code == 200, download.text
    assert download.headers["content-type"].startswith("application/zip")
    assert download.headers["content-disposition"] == 'attachment; filename="orders.zip"'
    archive = zipfile.ZipFile(io.BytesIO(download.content))
    assert archive.namelist() == [export_values["output_path"]]
    csv_text = archive.read(export_values["output_path"]).decode("utf-8-sig")
    assert "Ada" in csv_text and "O'Brien" in csv_text


def test_gzip_extract_feeds_downstream_file_import(client, pg_target, tmp_path):
    suffix = _suffix()
    target_table = f"fc_import_{suffix}"
    pg_target.execute(f"CREATE TABLE {target_table}(id INTEGER, name TEXT)")
    created = client.post(
        "/data-sources",
        json={
            "name": f"warehouse-import-{suffix}",
            "jdbc_url": pg_target.jdbc_url,
            "driver": "postgresql",
            "username": pg_target.username,
            "password": pg_target.password,
        },
    )
    assert created.status_code == 201, created.text
    source = created.json()
    csv_body = "id,name\n1,Ada\n2,Bo\n"
    prepare = _node(
        "prepare",
        "python",
        {
            "code": (
                "import gzip, os\n"
                "from pathlib import Path\n"
                "root = Path(os.environ['TASKOPS_RUN_DIR'])\n"
                "(root / 'exports').mkdir(parents=True, exist_ok=True)\n"
                "(root / 'exports' / 'a.csv').write_bytes(b'id,name\\n1,Ada\\n2,Bo\\n')\n"
                "(root / 'exports' / 'b.csv').write_bytes(b'id,name\\n3,Cy\\n')\n"
                "(root / 'in').mkdir(exist_ok=True)\n"
                "(root / 'in' / 'seed.csv.gz').write_bytes(gzip.compress(b'id,name\\n1,Ada\\n2,Bo\\n'))\n"
            )
        },
    )
    nodes = [
        _node("start", "start", {}),
        prepare,
        _node(
            "gz",
            "file_compress",
            {
                "action": "compress",
                "format": "gzip",
                "source_paths": "exports/a.csv",
                "output_path": "archives/a.csv.gz",
            },
            pass_output=True,
        ),
        _node(
            "gunzip",
            "file_compress",
            {
                "action": "extract",
                "format": "gzip",
                "source_paths": "in/seed.csv.gz",
                "output_path": "restored/seed.csv",
            },
            pass_output=True,
        ),
        _node(
            "import",
            "file_import",
            {
                "data_source": source["id"],
                "source_path": "{{ xcom.gunzip.output_path }}",
                "file_format": "auto",
                "target_table": target_table,
                "write_mode": "append",
            },
            pass_output=True,
        ),
    ]
    edges = [
        {"source": "start", "target": "prepare"},
        {"source": "prepare", "target": "gz"},
        {"source": "gz", "target": "gunzip"},
        {"source": "gunzip", "target": "import"},
    ]
    dag_id = _publish_pipeline(client, nodes, edges)
    body = _run_pipeline(client, dag_id)
    assert body["status"] == "success", body
    run_id = int(body["id"])
    assert pg_target.fetchone(f"SELECT count(*) FROM {target_table}") == (2,)

    gz_attempt = _attempt(body, "gz")
    gunzip_attempt = _attempt(body, "gunzip")
    gz_values = _xcom_values(client, run_id, gz_attempt["id"])
    gunzip_values = _xcom_values(client, run_id, gunzip_attempt["id"])
    assert gz_values["output_path"] == "archives/a.csv.gz"
    assert gz_values["file_count"] == 1
    assert json.loads(gz_values["files"]) == ["exports/a.csv"]
    assert gunzip_values["output_path"] == "restored/seed.csv"
    assert gunzip_values["file_count"] == 1
    assert json.loads(gunzip_values["files"]) == ["restored/seed.csv"]

    download = client.get(f"/runs/{run_id}/artifacts/archives/a.csv.gz")
    assert download.status_code == 200, download.text
    assert download.headers["content-type"].startswith("application/gzip")
    assert gzip.decompress(download.content) == csv_body.encode()
    restored = client.get(f"/runs/{run_id}/artifacts/restored/seed.csv")
    assert restored.status_code == 200
    assert restored.content == csv_body.encode()


def test_api_failed_attempt_reports_zip_slip_error_without_artifact(client):
    nodes = [
        _node("start", "start", {}),
        _node(
            "make",
            "python",
            {
                "code": (
                    "import io, os, zipfile\n"
                    "from pathlib import Path\n"
                    "root = Path(os.environ['TASKOPS_RUN_DIR'])\n"
                    "buf = io.BytesIO()\n"
                    "with zipfile.ZipFile(buf, 'w') as archive:\n"
                    "    archive.writestr('../../evil.txt', b'owned')\n"
                    "(root / 'evil.zip').write_bytes(buf.getvalue())\n"
                )
            },
        ),
        _node(
            "unpack",
            "file_compress",
            {"action": "extract", "source_paths": "evil.zip", "output_path": "unpacked"},
        ),
    ]
    edges = [
        {"source": "start", "target": "make"},
        {"source": "make", "target": "unpack"},
    ]
    dag_id = _publish_pipeline(client, nodes, edges)
    body = _run_pipeline(client, dag_id)
    assert body["status"] == "failed"
    attempt = _attempt(body, "unpack")
    assert attempt["status"] == "failed"
    log = _log_text(client, int(body["id"]), attempt["id"])
    assert "archive member escapes output directory" in log
    listing = client.get(f"/runs/{body['id']}/artifacts").json()["artifacts"]
    assert all(item["path"] != "unpacked" for item in listing)
    assert all(not item["path"].endswith("evil.txt") for item in listing)


def test_dry_run_checks_static_file_compress_paths_without_writing(client):
    dag_id = _publish_pipeline(
        client,
        [
            _node(
                "pack",
                "file_compress",
                {"source_paths": "missing/*.csv", "output_path": "out.zip"},
            )
        ],
        [],
    )
    response = client.post(f"/dags/{dag_id}/dry-run", json={})
    assert response.status_code == 201, response.text
    run_id = int(response.json()["id"])
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    attempt = _attempt(body, "pack")
    log = _log_text(client, run_id, attempt["id"])
    assert "source_paths matched no files" in log

    bad_dag = _publish_pipeline(
        client,
        [_node("pack", "file_compress", {"source_paths": "../etc/passwd", "output_path": "out.zip"})],
        [],
    )
    bad_response = client.post(f"/dags/{bad_dag}/dry-run", json={})
    assert bad_response.status_code == 201, bad_response.text
    bad_run = int(bad_response.json()["id"])
    bad_body = client.get(f"/runs/{bad_run}").json()
    assert bad_body["status"] == "failed"
    bad_log = _log_text(client, bad_run, _attempt(bad_body, "pack")["id"])
    assert "source_paths escapes the run directory" in bad_log


def _patch_central_uncompressed_size(raw: bytes, size: int) -> bytes:
    data = bytearray(raw)
    signature = b"PK\x01\x02"
    start = data.find(signature)
    while start >= 0:
        if data[start + 46 : start + 46 + len(b"lie.txt")] == b"lie.txt":
            data[start + 24 : start + 28] = size.to_bytes(4, "little")
            return bytes(data)
        start = data.find(signature, start + 4)
    raise AssertionError("central directory entry not found")


def test_extract_zip_aborts_when_member_exceeds_declared_size(tmp_path):
    root = run_directory(7, 11)
    payload = _zip_bytes({"lie.txt": b"A" * 1000})
    lying = _patch_central_uncompressed_size(payload, 10)
    _seed(root, "lie.zip", lying)
    ctx = _ctx(
        tmp_path,
        {"action": "extract", "source_paths": "lie.zip", "output_path": "out"},
        attempt_id=1,
    )
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "exceeds its declared size" in outcome.message
    assert not (root / "out").exists()
    assert _partials(root) == []

    stage = tmp_path / "stage"
    stage.mkdir()
    _seed(root, "lie2.zip", lying)
    with zipfile.ZipFile(root / "lie2.zip") as archive:
        files, _dirs = _plan_zip(archive, 500 * 1024 * 1024, 10)
        with pytest.raises(FileCompressRejected, match="exceeds its declared size"):
            _extract_zip_members(
                archive,
                files,
                stage,
                500 * 1024 * 1024,
                ctx,  # type: ignore[arg-type]
            )


def test_extract_gzip_failure_removes_newly_created_parent_dirs(tmp_path):
    root = run_directory(7, 11)
    _seed(root, "bad.gz", gzip.compress(b"payload")[:12])
    ctx = _ctx(
        tmp_path,
        {
            "action": "extract",
            "format": "gzip",
            "source_paths": "bad.gz",
            "output_path": "fresh/nested/bad.csv",
        },
        attempt_id=1,
    )
    outcome = execute(ctx)
    assert outcome.status == "failed"
    assert "not a valid GZIP archive" in outcome.message
    assert not (root / "fresh").exists()
    assert _partials(root) == []

    _seed(root, "keep/existing.txt", b"keep")
    _seed(root, "bad2.gz", gzip.compress(b"payload")[:12])
    ctx2 = _ctx(
        tmp_path,
        {
            "action": "extract",
            "format": "gzip",
            "source_paths": "bad2.gz",
            "output_path": "keep/fresh/nested/out.csv",
        },
        attempt_id=2,
    )
    outcome2 = execute(ctx2)
    assert outcome2.status == "failed"
    assert (root / "keep/existing.txt").read_bytes() == b"keep"
    assert not (root / "keep/fresh").exists()
    assert _partials(root) == []
