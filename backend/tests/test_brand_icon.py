"""Admin custom brand icon: validation, public serving, reset, RBAC and audit."""

from __future__ import annotations

import base64
import hashlib
import inspect
import io
import json
import struct
import zlib
from datetime import datetime, timezone
from pathlib import Path

import pytest
from PIL import Image, PngImagePlugin

from app.api.admin_routes import update_brand_icon
from app.database import get_session_factory
from app.models.system_setting import SystemSetting
from app.services.brand_icon import (
    BRAND_ICON_KEY,
    MAX_BRAND_ICON_BYTES,
    MAX_BRAND_ICON_DIMENSION,
    MAX_BRAND_ICON_ICCP_INFLATE_BYTES,
    MAX_BRAND_ICON_PIXELS,
    MAX_BRAND_ICON_STORED_BYTES,
    _strip_png_iccp_chunks,
    brand_icon,
    icon_version,
    save_brand_icon,
)
from tests.rbac_helpers import create_local_user, login

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAHUlEQVR4nGNUTX79n4ECwESJ5lEDRg0YNWAwGQAALR4CkptD1kgAAAAASUVORK5CYII="
)
WEBP = base64.b64decode(
    "UklGRh4AAABXRUJQVlA4TBEAAAAvD8ADAAfQsZZ0vf+BiOh/AAA="
)
JPEG = base64.b64decode(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDlKKKK/WT48//Z"
)
ICO = base64.b64decode(
    "AAABAAEAEBAAAAAAIABWAAAAFgAAAIlQTkcNChoKAAAADUlIRFIAAAAQAAAAEAgGAAAAH/P/YQAAAB1JREFUeJxjVE1+/Z+BAsBEieZRA0YNGDVgMBkAAC0eApKbQ9ZIAAAAAElFTkSuQmCC"
)

FORMATS = [
    ("icon.png", PNG, "image/png"),
    ("icon.webp", WEBP, "image/webp"),
    ("icon.jpg", JPEG, "image/jpeg"),
    ("icon.ico", ICO, "image/vnd.microsoft.icon"),
]

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def _png_chunk(chunk_type: bytes, body: bytes) -> bytes:
    return (
        struct.pack(">I", len(body))
        + chunk_type
        + body
        + struct.pack(">I", zlib.crc32(chunk_type + body) & 0xFFFFFFFF)
    )


def _large_png_with_compressed_markers() -> bytes:
    """A valid 256x256 RGBA PNG whose stored-deflate IDAT contains marker runs."""
    width = height = 256
    row_pattern = (b"<%<script>" * ((width * 4) // 10 + 1))[: width * 4]
    raw_scanlines = b"".join(b"\x00" + row_pattern for _ in range(height))
    compressed = zlib.compress(raw_scanlines, level=0)
    assert b"<%" in compressed and b"<script" in compressed
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    data = (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )
    assert len(data) <= MAX_BRAND_ICON_BYTES
    return data


def _png_with_chunk(chunk_type: bytes, body: bytes) -> bytes:
    assert PNG.endswith(_png_chunk(b"IEND", b""))
    return PNG[:-12] + _png_chunk(chunk_type, body) + PNG[-12:]


def _itxt_body(text: bytes, *, compressed: bool) -> bytes:
    flag = b"\x01" if compressed else b"\x00"
    payload = zlib.compress(text) if compressed else text
    return b"Comment\x00" + flag + b"\x00\x00\x00" + payload


def _ztxt_body(text: bytes, *, suffix: bytes = b"") -> bytes:
    return b"Comment\x00\x00" + zlib.compress(text) + suffix


def _upload(client, data: bytes, filename: str = "icon.png", content_type: str = "image/png"):
    return client.put(
        "/admin/settings/brand-icon",
        files={"file": (filename, data, content_type)},
    )


def _public_request(client, method: str, path: str):
    saved = client.headers.pop("Authorization", None)
    try:
        return client.request(method, path)
    finally:
        if saved is not None:
            client.headers["Authorization"] = saved


def _png_at_exact_limit(total: int) -> bytes:
    payload_length = total - len(PNG) - 12
    chunk_type = b"raND"
    chunk_body = b"\x00" * payload_length
    chunk = (
        struct.pack(">I", payload_length)
        + chunk_type
        + chunk_body
        + struct.pack(">I", zlib.crc32(chunk_type + chunk_body) & 0xFFFFFFFF)
    )
    result = PNG[:-12] + chunk + PNG[-12:]
    assert len(result) == total
    return result


def _audits(client) -> list[dict]:
    response = client.get("/audits?limit=100")
    assert response.status_code == 200, response.text
    return response.json()["items"]


def test_update_brand_icon_is_sync_endpoint() -> None:
    assert inspect.iscoroutinefunction(update_brand_icon) is False


@pytest.mark.parametrize(("filename", "data", "declared_type"), FORMATS)
def test_upload_each_raster_format_serves_public_bytes_and_version(
    client, filename: str, data: bytes, declared_type: str
) -> None:
    uploaded = _upload(client, data, filename, declared_type)
    assert uploaded.status_code == 200, uploaded.text
    body = uploaded.json()
    served = _public_request(client, "GET", f"/system/brand-icon?v={body['version']}")
    assert served.status_code == 200, served.text
    expected_version = hashlib.sha256(served.content).hexdigest()[:12]
    expected_types = (
        {"image/x-icon"}
        if filename.endswith(".ico")
        else {"image/png", "image/webp"}
    )
    assert body["content_type"] in expected_types
    assert body == {
        "has_custom_icon": True,
        "version": expected_version,
        "content_type": body["content_type"],
        "updated_at": body["updated_at"],
    }
    if filename.endswith(".ico"):
        assert served.content == data
    else:
        with Image.open(io.BytesIO(served.content)) as img:
            assert img.width <= MAX_BRAND_ICON_DIMENSION
            assert img.height <= MAX_BRAND_ICON_DIMENSION
    assert datetime.fromisoformat(body["updated_at"]).utcoffset() == timezone.utc.utcoffset(
        None
    )
    assert body["updated_at"].endswith("+00:00")

    env = _public_request(client, "GET", "/system/env")
    assert env.status_code == 200, env.text
    assert env.json()["brand_icon_version"] == expected_version

    assert served.headers["content-type"].startswith(body["content_type"])
    assert served.headers["x-content-type-options"] == "nosniff"
    assert served.headers["cache-control"] == "public, max-age=300"

    head = _public_request(client, "HEAD", f"/system/brand-icon?v={expected_version}")
    assert head.status_code == 200, head.text
    assert head.content == b""
    assert head.headers["content-type"].startswith(body["content_type"])
    assert head.headers["x-content-type-options"] == "nosniff"
    assert head.headers["cache-control"] == "public, max-age=300"


def test_upload_persists_only_safe_metadata_and_audits_without_base64(client) -> None:
    uploaded = _upload(client, PNG)
    assert uploaded.status_code == 200, uploaded.text
    version = uploaded.json()["version"]
    stored_bytes = _public_request(client, "GET", f"/system/brand-icon?v={version}").content

    with get_session_factory()() as session:
        row = session.get(SystemSetting, BRAND_ICON_KEY)
        assert row is not None and isinstance(row.value, dict)
        assert set(row.value) == {
            "content_type",
            "data_base64",
            "version",
            "updated_at",
        }
        assert row.value["version"] == version
        assert base64.b64decode(row.value["data_base64"]) == stored_bytes
        assert brand_icon(session) is not None

    entry = next(row for row in _audits(client) if row["action"] == "brand_icon_updated")
    assert entry["resource_type"] == "system_setting"
    assert entry["resource_id"] == BRAND_ICON_KEY
    assert entry["detail"] == {
        "content_type": uploaded.json()["content_type"],
        "size_bytes": len(stored_bytes),
        "version": version,
    }
    serialized = json.dumps(entry)
    assert "data_base64" not in serialized
    assert base64.b64encode(stored_bytes).decode("ascii")[:24] not in serialized


def test_reset_restores_default_removes_row_and_audits(client) -> None:
    first = _upload(client, PNG)
    assert first.status_code == 200, first.text
    first_version = first.json()["version"]

    replacement = _upload(client, JPEG, "icon.jpeg", "image/jpeg")
    assert replacement.status_code == 200, replacement.text
    assert replacement.json()["version"] != first_version

    reset = client.delete("/admin/settings/brand-icon")
    assert reset.status_code == 200, reset.text
    assert reset.json() == {"has_custom_icon": False, "version": None}

    env = _public_request(client, "GET", "/system/env")
    assert env.status_code == 200, env.text
    assert env.json()["brand_icon_version"] is None
    assert _public_request(client, "GET", "/system/brand-icon").status_code == 404
    assert _public_request(client, "HEAD", "/system/brand-icon").status_code == 404

    with get_session_factory()() as session:
        assert session.get(SystemSetting, BRAND_ICON_KEY) is None

    entry = next(row for row in _audits(client) if row["action"] == "brand_icon_reset")
    assert entry["resource_id"] == BRAND_ICON_KEY
    assert entry["detail"] == {
        "previous_version": replacement.json()["version"],
    }

    # Resetting when already default stays idempotent and still removes cleanly.
    again = client.delete("/admin/settings/brand-icon")
    assert again.status_code == 200, again.text
    assert again.json() == {"has_custom_icon": False, "version": None}
    assert sum(row["action"] == "brand_icon_reset" for row in _audits(client)) == 2


@pytest.mark.parametrize(
    ("filename", "data", "declared_type"),
    [
        ("empty.png", b"", "image/png"),
        (
            "icon.svg",
            b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
            "image/svg+xml",
        ),
        ("icon.svg.png", b"<svg><circle /></svg>", "image/png"),
        (
            "icon.png",
            b"<!doctype html><html><script>alert(1)</script></html>",
            "image/png",
        ),
        ("icon.jpg", b"<html><body>not an image</body></html>", "image/jpeg"),
        ("icon.png", PNG[:8] + b"<svg onload=alert(1)>", "image/png"),
        ("icon.png", PNG[:8] + b"plain text payload", "image/png"),
        ("icon.jpg", JPEG[:3] + b"<html><script>alert(1)</script></html>", "image/jpeg"),
        ("icon.webp", b"RIFF\x10\x00\x00\x00WEBP<svg onload=alert(1)>", "image/webp"),
        ("icon.ico", b"\x00\x00\x01\x00<script>alert(1)</script>", "image/x-icon"),
        ("icon.gif", b"GIF89a" + b"\x00" * 32, "image/gif"),
        ("icon.bmp", b"BM" + b"\x00" * 32, "image/bmp"),
        ("icon.zip", b"PK\x03\x04" + b"\x00" * 32, "application/zip"),
    ],
)
def test_rejects_non_raster_and_markup_polyglots(
    client, filename: str, data: bytes, declared_type: str
) -> None:
    response = _upload(client, data, filename, declared_type)
    assert response.status_code in {400, 413, 422}, response.text
    assert response.status_code == 400, response.text
    assert _public_request(client, "GET", "/system/brand-icon").status_code == 404
    assert _public_request(client, "GET", "/system/env").json()["brand_icon_version"] is None


def test_rejects_oversized_upload_and_accepts_exact_limit(client) -> None:
    oversized = PNG[:8] + b"\x00" * (MAX_BRAND_ICON_BYTES + 1 - 8)
    rejected = _upload(client, oversized)
    assert rejected.status_code == 413, rejected.text
    assert "5 MB" in rejected.json()["detail"]
    assert _public_request(client, "GET", "/system/brand-icon").status_code == 404

    at_limit = _png_at_exact_limit(MAX_BRAND_ICON_BYTES)
    accepted = _upload(client, at_limit)
    assert accepted.status_code == 200, accepted.text
    served = _public_request(client, "GET", "/system/brand-icon")
    assert served.status_code == 200
    assert accepted.json()["version"] == icon_version(served.content)
    assert len(served.content) < 1024


def test_accepts_valid_large_rasters_with_marker_like_bytes_in_compressed_data(
    client,
) -> None:
    cases = [
        ("large.png", _large_png_with_compressed_markers(), "image/png"),
        (
            "large.jpg",
            (FIXTURES / "brand_icon_marker.jpg").read_bytes(),
            "image/jpeg",
        ),
        (
            "large.webp",
            (FIXTURES / "brand_icon_marker.webp").read_bytes(),
            "image/webp",
        ),
    ]
    for filename, data, content_type in cases:
        assert len(data) <= MAX_BRAND_ICON_BYTES
        assert b"<%" in data, filename
        uploaded = _upload(client, data, filename, content_type)
        assert uploaded.status_code == 200, (filename, uploaded.text)
        stored_type = uploaded.json()["content_type"]
        assert stored_type in {"image/png", "image/webp"}
        served = _public_request(client, "GET", "/system/brand-icon")
        assert served.status_code == 200, filename
        assert len(served.content) <= MAX_BRAND_ICON_STORED_BYTES
        assert served.headers["content-type"].startswith(stored_type)
        assert uploaded.json()["version"] == icon_version(served.content)

    # A stored-deflate PNG also exercises literal script-like runs in IDAT.
    assert b"<script" in cases[0][1]


@pytest.mark.parametrize(
    ("chunk_type", "body"),
    [
        (b"tEXt", b"Comment\x00<script>alert(1)</script>"),
        (b"iTXt", b"Comment\x00\x00\x00\x00\x00<script>alert(1)</script>"),
        (b"zTXt", b"Comment\x00\x00" + zlib.compress(b"<svg onload=alert(1)>")),
        (b"sCrI", b"<script>alert(1)</script>"),
    ],
)
def test_rejects_valid_png_with_script_metadata_chunks(
    client, chunk_type: bytes, body: bytes
) -> None:
    response = _upload(client, _png_with_chunk(chunk_type, body))
    assert response.status_code == 400, response.text
    assert _public_request(client, "GET", "/system/brand-icon").status_code == 404


@pytest.mark.parametrize(
    ("chunk_type", "body"),
    [
        (b"tEXt", b"Comment\x00<% out.print(1); %>"),
        (b"iTXt", _itxt_body(b"<% out.print(1); %>", compressed=False)),
        (b"iTXt", _itxt_body(b"<% out.print(1); %>", compressed=True)),
        (b"zTXt", _ztxt_body(b"<% out.print(1); %>")),
        (b"sCrI", b"<% out.print(1); %>"),
    ],
)
def test_rejects_jsp_marker_in_every_text_or_unknown_png_chunk(
    client, chunk_type: bytes, body: bytes
) -> None:
    response = _upload(client, _png_with_chunk(chunk_type, body))
    assert response.status_code == 400, response.text
    assert _public_request(client, "GET", "/system/brand-icon").status_code == 404


@pytest.mark.parametrize(
    ("chunk_type", "body"),
    [
        (b"eXIf", b"Exif\x00\x00<script>alert(1)</script>"),
        (b"iCCP", b"<script>\x00\x00" + zlib.compress(b"fake profile")),
        (b"iCCP", b"<% profile\x00\x00" + zlib.compress(b"fake profile")),
        (b"eXIf", b"<%"),
    ],
)
def test_rejects_markup_in_exif_and_iccp_png_chunks(
    client, chunk_type: bytes, body: bytes
) -> None:
    response = _upload(client, _png_with_chunk(chunk_type, body))
    assert response.status_code == 400, response.text
    assert _public_request(client, "GET", "/system/brand-icon").status_code == 404


@pytest.mark.parametrize(
    ("chunk_type", "body"),
    [
        (
            b"zTXt",
            _ztxt_body(b"safe text", suffix=b"<script>alert(1)</script>"),
        ),
        (
            b"iTXt",
            _itxt_body(b"safe text", compressed=True)
            + b"<script>alert(1)</script>",
        ),
        (b"zTXt", _ztxt_body(b"safe text", suffix=b"trailing bytes")),
        (
            b"iTXt",
            _itxt_body(b"safe text", compressed=True) + b"trailing bytes",
        ),
    ],
)
def test_rejects_trailing_bytes_after_compressed_png_text_streams(
    client, chunk_type: bytes, body: bytes
) -> None:
    response = _upload(client, _png_with_chunk(chunk_type, body))
    assert response.status_code == 400, response.text
    assert _public_request(client, "GET", "/system/brand-icon").status_code == 404


@pytest.mark.parametrize(
    ("chunk_type", "body"),
    [
        (b"zTXt", b"Comment\x00\x00not-a-zlib-stream"),
        (b"iTXt", b"Comment\x00\x01\x00\x00\x00not-a-zlib-stream"),
    ],
)
def test_rejects_malformed_compressed_png_text_chunks(
    client, chunk_type: bytes, body: bytes
) -> None:
    response = _upload(client, _png_with_chunk(chunk_type, body))
    assert response.status_code == 400, response.text
    assert _public_request(client, "GET", "/system/brand-icon").status_code == 404


def test_magic_bytes_win_over_generic_content_type_and_extension(client) -> None:
    uploaded = _upload(client, PNG, "upload.bin", "application/octet-stream")
    assert uploaded.status_code == 200, uploaded.text
    assert uploaded.json()["content_type"] == "image/png"
    served = _public_request(client, "GET", "/system/brand-icon")
    assert served.status_code == 200
    assert served.headers["content-type"].startswith("image/png")


def test_non_admin_is_forbidden_and_anonymous_is_unauthenticated(client) -> None:
    assert _upload(client, PNG).status_code == 200
    baseline = _public_request(client, "GET", "/system/brand-icon").content
    assert baseline

    create_local_user(client, "brand-viewer", "secret")
    viewer_headers = login(client, "brand-viewer", "secret")
    denied_upload = client.put(
        "/admin/settings/brand-icon",
        headers=viewer_headers,
        files={"file": ("icon.png", WEBP, "image/png")},
    )
    assert denied_upload.status_code == 403, denied_upload.text
    denied_reset = client.delete(
        "/admin/settings/brand-icon", headers=viewer_headers
    )
    assert denied_reset.status_code == 403, denied_reset.text
    assert _public_request(client, "GET", "/system/brand-icon").content == baseline

    saved = client.headers.pop("Authorization", None)
    try:
        anonymous_upload = client.put(
            "/admin/settings/brand-icon",
            files={"file": ("icon.png", WEBP, "image/png")},
        )
        anonymous_reset = client.delete("/admin/settings/brand-icon")
    finally:
        if saved is not None:
            client.headers["Authorization"] = saved
    assert anonymous_upload.status_code == 401, anonymous_upload.text
    assert anonymous_reset.status_code == 401, anonymous_reset.text


def test_missing_file_and_corrupt_stored_value_fail_safely(client) -> None:
    missing = client.put("/admin/settings/brand-icon")
    assert missing.status_code == 422, missing.text

    with get_session_factory()() as session:
        session.add(
            SystemSetting(
                key=BRAND_ICON_KEY,
                value={
                    "content_type": "image/png",
                    "data_base64": base64.b64encode(b"<svg/>").decode("ascii"),
                    "version": "000000000000",
                    "updated_at": "2026-01-01T00:00:00+00:00",
                },
            )
        )
        session.commit()
    env = _public_request(client, "GET", "/system/env")
    assert env.status_code == 200, env.text
    assert env.json()["brand_icon_version"] is None
    assert _public_request(client, "GET", "/system/brand-icon").status_code == 404
    assert _public_request(client, "HEAD", "/system/brand-icon").status_code == 404


def test_service_save_is_deterministic_and_hash_versioned(client) -> None:
    with get_session_factory()() as session:
        icon = save_brand_icon(
            session,
            PNG,
            now=datetime(2026, 12, 23, 8, 0, tzinfo=timezone.utc),
        )
        session.commit()
        assert icon.version == icon_version(icon.data)
        assert icon.updated_at == "2026-12-23T08:00:00+00:00"
        assert icon.content_type in {"image/png", "image/webp"}
        assert brand_icon(session) == icon


def _palette_png_with_marker_palette() -> bytes:
    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 3, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"PLTE", b"\x3c\x25\x00")
        + _png_chunk(b"IDAT", zlib.compress(b"\x00\x00"))
        + _png_chunk(b"IEND", b"")
    )


def _wide_png_with_marker_width() -> bytes:
    width = 15397
    ihdr = struct.pack(">IIBBBBB", width, 1, 8, 0, 0, 0, 0)
    scanline = b"\x00" + b"\x00" * width
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", zlib.compress(scanline))
        + _png_chunk(b"IEND", b"")
    )


def _solid_png(width: int, height: int) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\x00" * width for _ in range(height))
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", zlib.compress(raw))
        + _png_chunk(b"IEND", b"")
    )


def _solid_rgba_png(width: int, height: int) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    row = b"\x00" + b"\x20\x40\x60\x80" * width
    raw = row * height
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", zlib.compress(raw))
        + _png_chunk(b"IEND", b"")
    )


def test_accepts_valid_png_with_marker_like_binary_fields(client) -> None:
    palette_png = _palette_png_with_marker_palette()
    assert b"<%" in palette_png
    uploaded = _upload(client, palette_png)
    assert uploaded.status_code == 200, uploaded.text
    wide_png = _wide_png_with_marker_width()
    assert b"\x3c\x25" in wide_png[16:20]
    uploaded = _upload(client, wide_png, "wide.png")
    assert uploaded.status_code == 200, uploaded.text
    served = _public_request(client, "GET", "/system/brand-icon").content
    with Image.open(io.BytesIO(served)) as img:
        assert img.width == MAX_BRAND_ICON_DIMENSION
        assert img.height == 1


@pytest.mark.parametrize(
    ("src_size", "expected_size"),
    [
        ((15397, 1), (MAX_BRAND_ICON_DIMENSION, 1)),
        ((1, 15397), (1, MAX_BRAND_ICON_DIMENSION)),
        ((1024, 512), (MAX_BRAND_ICON_DIMENSION, 128)),
        ((512, 1024), (128, MAX_BRAND_ICON_DIMENSION)),
        ((512, 512), (MAX_BRAND_ICON_DIMENSION, MAX_BRAND_ICON_DIMENSION)),
        ((256, 128), (256, 128)),
        ((256, 256), (256, 256)),
    ],
)
def test_resize_clamps_dimensions_to_at_least_one_pixel(
    client, src_size: tuple[int, int], expected_size: tuple[int, int]
) -> None:
    png_data = _solid_png(*src_size)
    uploaded = _upload(client, png_data, f"{src_size[0]}x{src_size[1]}.png")
    assert uploaded.status_code == 200, uploaded.text
    served = _public_request(client, "GET", "/system/brand-icon").content
    with Image.open(io.BytesIO(served)) as img:
        assert img.size == expected_size
        assert 1 <= img.width <= MAX_BRAND_ICON_DIMENSION
        assert 1 <= img.height <= MAX_BRAND_ICON_DIMENSION


@pytest.mark.parametrize(
    ("src_size", "expected_size"),
    [
        ((15397, 1), (MAX_BRAND_ICON_DIMENSION, 1)),
        ((1, 15397), (1, MAX_BRAND_ICON_DIMENSION)),
        ((257, 256), (MAX_BRAND_ICON_DIMENSION, 255)),
        ((256, 257), (255, MAX_BRAND_ICON_DIMENSION)),
        ((511, 1), (MAX_BRAND_ICON_DIMENSION, 1)),
        ((512, 1), (MAX_BRAND_ICON_DIMENSION, 1)),
    ],
)
def test_resize_rgba_extreme_aspect_ratios_and_rounding_boundaries(
    client, src_size: tuple[int, int], expected_size: tuple[int, int]
) -> None:
    png_data = _solid_rgba_png(*src_size)
    uploaded = _upload(client, png_data, f"rgba-{src_size[0]}x{src_size[1]}.png")
    assert uploaded.status_code == 200, uploaded.text
    served = _public_request(client, "GET", "/system/brand-icon").content
    with Image.open(io.BytesIO(served)) as img:
        assert img.size == expected_size
        assert 1 <= img.width <= MAX_BRAND_ICON_DIMENSION
        assert 1 <= img.height <= MAX_BRAND_ICON_DIMENSION
        assert "A" in img.mode


@pytest.mark.parametrize(
    ("filename", "data", "content_type"),
    [
        (
            "forged.jpg",
            b"\xff\xd8\xff\xc0\x00\x08\x08\x00\x01\x00\x01\x01"
            b"\xff\xda\x00\x02\xff\xd9",
            "image/jpeg",
        ),
        (
            "forged.webp",
            b"RIFF"
            + struct.pack("<I", 22)
            + b"WEBP"
            + b"VP8 "
            + struct.pack("<I", 10)
            + b"\x00" * 10,
            "image/webp",
        ),
        (
            "forged.ico",
            b"\x00\x00\x01\x00\x01\x00"
            + bytes([1, 1, 0, 0])
            + struct.pack("<HHII", 1, 32, 40, 22)
            + struct.pack("<I", 40)
            + b"\x00" * 36,
            "image/x-icon",
        ),
    ],
)
def test_rejects_forged_tiny_raster_headers(
    client, filename: str, data: bytes, content_type: str
) -> None:
    response = _upload(client, data, filename, content_type)
    assert response.status_code == 400, response.text
    assert _public_request(client, "GET", "/system/brand-icon").status_code == 404


def test_rejects_iccp_markup_only_after_bounded_decompression(client) -> None:
    body = b"ICC profile\x00\x00" + zlib.compress(b"<script>alert(1)</script>")
    assert b"<script" not in body
    response = _upload(client, _png_with_chunk(b"iCCP", body))
    assert response.status_code == 400, response.text
    assert _public_request(client, "GET", "/system/brand-icon").status_code == 404

    malformed = b"ICC profile\x00\x00not-a-zlib-stream"
    response = _upload(client, _png_with_chunk(b"iCCP", malformed))
    assert response.status_code == 400, response.text


def test_accepts_valid_png_with_clean_compressed_iccp_and_text_chunks(client) -> None:
    clean_iccp = b"ICC profile\x00\x00" + zlib.compress(b"\x00\x01\x02 clean profile")
    clean_ztxt = _ztxt_body(b"safe comment")
    clean_itxt = _itxt_body(b"safe translated", compressed=True)
    data = _png_with_chunk(b"iCCP", clean_iccp)
    data = data[:-12] + _png_chunk(b"zTXt", clean_ztxt) + data[-12:]
    data = data[:-12] + _png_chunk(b"iTXt", clean_itxt) + data[-12:]
    uploaded = _upload(client, data, "clean.png")
    assert uploaded.status_code == 200, uploaded.text
    served = _public_request(client, "GET", "/system/brand-icon").content
    assert b"safe comment" not in served
    assert b"safe translated" not in served
    assert b"ICC profile" not in served


def test_optimizes_large_high_res_png_preserving_transparency(client) -> None:
    # Build a 2000x2000 RGBA PNG (>1 MB raw) with transparent corners and a colored center.
    img = Image.new("RGBA", (2000, 2000), (0, 0, 0, 0))
    import random

    rng = random.Random(42)
    # Fill central square with varied colors so the PNG stays between 1 MB and 5 MB before resizing.
    patch_bytes = bytes(rng.randint(0, 255) for _ in range(800 * 800 * 4))
    patch = Image.frombytes("RGBA", (800, 800), patch_bytes)
    img.paste(patch, (600, 600))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    raw = buf.getvalue()
    assert 1024 * 1024 < len(raw) < MAX_BRAND_ICON_BYTES

    uploaded = _upload(client, raw, "big-logo.png", "image/png")
    assert uploaded.status_code == 200, uploaded.text
    served = _public_request(client, "GET", "/system/brand-icon")
    assert served.status_code == 200
    assert len(served.content) < 100 * 1024
    assert len(served.content) <= MAX_BRAND_ICON_STORED_BYTES
    assert uploaded.json()["version"] == icon_version(served.content)

    with Image.open(io.BytesIO(served.content)) as out:
        assert out.width <= MAX_BRAND_ICON_DIMENSION
        assert out.height <= MAX_BRAND_ICON_DIMENSION
        assert "A" in out.mode
        assert out.getpixel((0, 0))[3] == 0


def test_optimizes_large_jpeg_strips_exif_and_applies_orientation(client) -> None:
    # Non-square 1600x1000 image with EXIF Orientation=6 (rotate 90 CW -> portrait)
    # and benign metadata tags that must be stripped.
    import random

    rng = random.Random(7)
    pixels = bytes(rng.randint(0, 255) for _ in range(1600 * 1000 * 3))
    img = Image.frombytes("RGB", (1600, 1000), pixels)
    exif = Image.Exif()
    exif[274] = 6  # Orientation: Rotate 90 CW
    exif[315] = "TaskOpsSecretArtist"  # Artist tag (must be stripped)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=95, exif=exif.tobytes())
    raw = buf.getvalue()
    assert 1024 * 1024 < len(raw) < MAX_BRAND_ICON_BYTES
    assert b"TaskOpsSecretArtist" in raw

    uploaded = _upload(client, raw, "photo.jpg", "image/jpeg")
    assert uploaded.status_code == 200, uploaded.text
    served = _public_request(client, "GET", "/system/brand-icon")
    assert served.status_code == 200
    assert len(served.content) < 100 * 1024
    assert b"TaskOpsSecretArtist" not in served.content
    assert uploaded.json()["version"] == icon_version(served.content)

    with Image.open(io.BytesIO(served.content)) as out:
        assert out.height == MAX_BRAND_ICON_DIMENSION
        assert out.width < out.height
        assert not out.getexif()


def test_rejects_decompression_bomb_exceeding_pixel_cap(client) -> None:
    # 5000x5000 solid PNG compresses tiny (<100 KB) but exceeds 4096x4096 pixel cap.
    width = height = 5000
    assert width * height > MAX_BRAND_ICON_PIXELS
    raw_scanlines = b"".join(b"\x00" + b"\x00" * width for _ in range(height))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    bomb = (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", zlib.compress(raw_scanlines, level=9))
        + _png_chunk(b"IEND", b"")
    )
    assert len(bomb) < MAX_BRAND_ICON_BYTES
    rejected = _upload(client, bomb, "bomb.png", "image/png")
    assert rejected.status_code == 400, rejected.text
    assert _public_request(client, "GET", "/system/brand-icon").status_code == 404


def _jpeg_with_app1(payload: bytes) -> bytes:
    """Insert an APP1 marker segment immediately after the JPEG SOI header."""
    assert JPEG.startswith(b"\xff\xd8")
    segment = b"\xff\xe1" + struct.pack(">H", len(payload) + 2) + payload
    return JPEG[:2] + segment + JPEG[2:]


def _ico_from_pngs(images: list[tuple[bytes, int, int]]) -> bytes:
    header = struct.pack("<HHH", 0, 1, len(images))
    offset = 6 + 16 * len(images)
    entries = []
    payloads = []
    for png_data, width, height in images:
        if not (1 <= width <= 256 and 1 <= height <= 256):
            raise ValueError("ICO directory dimensions must be in 1..256")
        # In ICO directory entries, 256 px is encoded as 0.
        entries.append(
            struct.pack(
                "<BBBBHHII",
                0 if width == 256 else width,
                0 if height == 256 else height,
                0,
                0,
                1,
                32,
                len(png_data),
                offset,
            )
        )
        payloads.append(png_data)
        offset += len(png_data)
    return header + b"".join(entries) + b"".join(payloads)


def test_accepts_jpeg_with_harmless_xmp_and_strips_it(client) -> None:
    xmp = (
        b"http://ns.adobe.com/xap/1.0/\x00"
        b'<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>'
        b'<?xml version="1.0" encoding="UTF-8"?>'
        b'<x:xmpmeta xmlns:x="adobe:ns:meta/">TaskOpsXmpMarker</x:xmpmeta>'
    )
    jpeg_with_xmp = _jpeg_with_app1(xmp)
    assert b"<?xml" in jpeg_with_xmp

    uploaded = _upload(client, jpeg_with_xmp, "camera.jpg", "image/jpeg")
    assert uploaded.status_code == 200, uploaded.text
    served = _public_request(client, "GET", "/system/brand-icon").content
    assert b"TaskOpsXmpMarker" not in served
    assert b"<?xml" not in served


def test_rejects_jpeg_with_script_or_svg_even_inside_xmp(client) -> None:
    for payload in (
        b'http://ns.adobe.com/xap/1.0/\x00<?xml version="1.0"?><script>alert(1)</script>',
        b'http://ns.adobe.com/xap/1.0/\x00<?xml version="1.0"?><svg onload=alert(1)/>',
    ):
        response = _upload(client, _jpeg_with_app1(payload), "bad.jpg", "image/jpeg")
        assert response.status_code == 400, response.text


@pytest.mark.parametrize("size_bytes", [600 * 1024, 2 * 1024 * 1024, int(3.5 * 1024 * 1024)])
def test_accepts_png_with_oversized_benign_iccp_and_strips_it(client, size_bytes: int) -> None:
    default_max_text_chunk = 1024 * 1024
    assert PngImagePlugin.MAX_TEXT_CHUNK == default_max_text_chunk
    pattern = b"\x00\x01\x02\x03"
    benign_profile = pattern * (size_bytes // len(pattern))
    assert 512 * 1024 < len(benign_profile) <= MAX_BRAND_ICON_ICCP_INFLATE_BYTES
    iccp_body = b"LargeBenignICC\x00\x00" + zlib.compress(benign_profile)
    data = _png_with_chunk(b"iCCP", iccp_body)
    assert len(data) <= MAX_BRAND_ICON_BYTES

    uploaded = _upload(client, data, "large-iccp.png", "image/png")
    assert uploaded.status_code == 200, uploaded.text
    assert PngImagePlugin.MAX_TEXT_CHUNK == default_max_text_chunk
    served = _public_request(client, "GET", "/system/brand-icon").content
    assert b"LargeBenignICC" not in served
    assert b"iCCP" not in served


def test_rejects_large_iccp_over_limit_bomb_and_boundary_markup(client) -> None:
    # A profile hiding active markup across the 64 KB streaming boundary (both
    # under and over Pillow's 1 MB MAX_TEXT_CHUNK) must still be rejected.
    for prefix_len in (64 * 1024 - 3, 1536 * 1024 - 3):
        bad_profile = (b"A" * prefix_len) + b"<script>alert(1)</script>" + (b"B" * 1024)
        bad_iccp = b"EvilICC\x00\x00" + zlib.compress(bad_profile)
        rejected = _upload(
            client, _png_with_chunk(b"iCCP", bad_iccp), "bad-iccp.png", "image/png"
        )
        assert rejected.status_code == 400, rejected.text

    # 4.1 MB exceeds MAX_BRAND_ICON_ICCP_INFLATE_BYTES (4 MB).
    over_limit_profile = b"\x00" * int(4.1 * 1024 * 1024)
    over_limit_iccp = b"TooBigICC\x00\x00" + zlib.compress(over_limit_profile)
    rejected = _upload(
        client, _png_with_chunk(b"iCCP", over_limit_iccp), "too-big-iccp.png", "image/png"
    )
    assert rejected.status_code == 400, rejected.text

    # Zip-bomb (16 MB zeros compresses well under upload limit) must be rejected.
    bomb_iccp = b"BombICC\x00\x00" + zlib.compress(b"\x00" * (16 * 1024 * 1024), level=9)
    assert len(bomb_iccp) < 64 * 1024
    rejected = _upload(
        client, _png_with_chunk(b"iCCP", bomb_iccp), "bomb-iccp.png", "image/png"
    )
    assert rejected.status_code == 400, rejected.text

    # Truncated zlib and trailing garbage after a >1 MB valid zlib stream must fail.
    compressed_2mb = zlib.compress(b"\x00\x01\x02\x03" * ((2 * 1024 * 1024) // 4))
    for suffix_label, payload in (
        ("truncated", compressed_2mb[:-10]),
        ("trailing", compressed_2mb + b"garbage"),
    ):
        bad = _png_with_chunk(b"iCCP", f"{suffix_label}\x00\x00".encode("ascii") + payload)
        rejected = _upload(client, bad, f"{suffix_label}-iccp.png", "image/png")
        assert rejected.status_code == 400, (suffix_label, rejected.text)


def test_rejects_multiple_iccp_chunks_even_when_each_is_within_limit(client) -> None:
    pattern = b"\x00\x01\x02\x03"
    profile = pattern * ((int(2.5 * 1024 * 1024)) // len(pattern))
    first = _png_chunk(b"iCCP", b"FirstICC\x00\x00" + zlib.compress(profile))
    second = _png_chunk(b"iCCP", b"SecondICC\x00\x00" + zlib.compress(profile))
    data = PNG[:-12] + first + second + PNG[-12:]
    assert len(data) <= MAX_BRAND_ICON_BYTES
    rejected = _upload(client, data, "two-iccp.png", "image/png")
    assert rejected.status_code == 400, rejected.text
    assert _public_request(client, "GET", "/system/brand-icon").status_code == 404


def test_accepts_ico_with_large_benign_embedded_png_iccp(client) -> None:
    pattern = b"\x00\x01\x02\x03"
    profile = pattern * ((int(1.5 * 1024 * 1024)) // len(pattern))
    iccp_chunk = _png_chunk(
        b"iCCP", b"LargeBenignICC\x00\x00" + zlib.compress(profile)
    )
    embedded_png = PNG[:-12] + iccp_chunk + PNG[-12:]
    small_ico = _ico_from_pngs([(embedded_png, 16, 16)])
    assert len(small_ico) <= MAX_BRAND_ICON_BYTES

    uploaded = _upload(client, small_ico, "iccp-frame.ico", "image/x-icon")
    assert uploaded.status_code == 200, uploaded.text
    served = _public_request(client, "GET", "/system/brand-icon")
    assert served.status_code == 200
    assert b"iCCP" not in served.content
    assert b"LargeBenignICC" not in served.content

    # The oversized-ICO thumbnail path also strips embedded iCCP before Pillow.
    import random

    rng = random.Random(37)
    noisy = Image.frombytes(
        "RGBA", (256, 256), bytes(rng.randint(0, 255) for _ in range(256 * 256 * 4))
    )
    buf = io.BytesIO()
    noisy.save(buf, format="PNG")
    noisy_png = buf.getvalue()[:-12] + iccp_chunk + buf.getvalue()[-12:]
    frames = [(noisy_png, 256, 256)]
    for _ in range(2):
        buf = io.BytesIO()
        noisy.save(buf, format="PNG")
        frames.append((buf.getvalue(), 256, 256))
    large_ico = _ico_from_pngs(frames)
    assert 512 * 1024 < len(large_ico) < MAX_BRAND_ICON_BYTES
    optimized = _upload(client, large_ico, "large-iccp-frame.ico", "image/x-icon")
    assert optimized.status_code == 200, optimized.text
    served = _public_request(client, "GET", "/system/brand-icon")
    assert served.status_code == 200
    assert b"iCCP" not in served.content
    assert len(served.content) <= MAX_BRAND_ICON_STORED_BYTES


def test_strip_png_iccp_chunks_preserves_other_chunks_and_checks_crc() -> None:
    text_chunk = _png_chunk(b"tEXt", b"Comment\x00keep-me")
    iccp_chunk = _png_chunk(b"iCCP", b"StripMe\x00\x00" + zlib.compress(b"x" * (1024 * 1024 + 16)))
    with_both = PNG[:-12] + text_chunk + iccp_chunk + PNG[-12:]

    stripped = _strip_png_iccp_chunks(with_both)
    assert b"iCCP" not in stripped
    assert stripped == PNG[:-12] + text_chunk + PNG[-12:]

    # Corrupt CRC causes helper to bail out and return the input untouched.
    bad_crc = with_both[:-1] + bytes([with_both[-1] ^ 0xFF])
    assert _strip_png_iccp_chunks(bad_crc) == bad_crc

    # Missing/truncated framing also returns input untouched.
    assert _strip_png_iccp_chunks(with_both[:-12]) == with_both[:-12]


def test_optimizes_oversized_ico_above_512kb(client) -> None:
    import random

    rng = random.Random(99)
    # Build three valid 256x256 noisy RGBA PNG frames (>512 KB total, <5 MB)
    # so every ICO directory entry (0 -> 256 px) matches its embedded PNG size.
    frames: list[tuple[bytes, int, int]] = []
    for _ in range(3):
        pixels = bytes(rng.randint(0, 255) for _ in range(256 * 256 * 4))
        img = Image.frombytes("RGBA", (256, 256), pixels)
        png_buf = io.BytesIO()
        img.save(png_buf, format="PNG")
        frames.append((png_buf.getvalue(), 256, 256))
    ico_bytes = _ico_from_pngs(frames)
    assert 512 * 1024 < len(ico_bytes) < MAX_BRAND_ICON_BYTES

    uploaded = _upload(client, ico_bytes, "huge.ico", "image/x-icon")
    assert uploaded.status_code == 200, uploaded.text
    body = uploaded.json()
    assert body["content_type"] in {"image/png", "image/webp"}
    served = _public_request(client, "GET", f"/system/brand-icon?v={body['version']}")
    assert served.status_code == 200
    assert len(served.content) <= MAX_BRAND_ICON_STORED_BYTES
    assert body["version"] == icon_version(served.content)
    with Image.open(io.BytesIO(served.content)) as out:
        assert out.width <= MAX_BRAND_ICON_DIMENSION
        assert out.height <= MAX_BRAND_ICON_DIMENSION
