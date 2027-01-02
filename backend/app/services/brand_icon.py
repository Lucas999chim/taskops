"""Custom brand icon validation and persistence in ``system_settings``.

The icon is an admin-managed, server-wide setting shared by every replica. It
is stored as a small JSON object (content type, base64 bytes, short content
hash version and update time) so it survives restarts with no extra volumes or
database migration.

Only raster formats are accepted. Validation reads the actual magic bytes,
checks each container structure, verifies the payload decodes as a real raster
image with Pillow, and inspects PNG text/metadata chunks plus JPEG/WebP
metadata surfaces for active markup. Compressed pixel streams and zlib
streams (PNG IDAT, compressed text/iCCP payloads, JPEG entropy scan, WebP
image chunks) are never raw-scanned because they can contain any byte
sequence, including ``<%`` or markup-like runs.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import io
import struct
import zlib
from dataclasses import dataclass
from datetime import datetime, timezone

from PIL import Image, ImageOps, UnidentifiedImageError
from sqlalchemy.orm import Session

from app.models.system_setting import SystemSetting
from app.services.system_settings import iso_utc_timestamp, set_setting

BRAND_ICON_KEY = "brand_icon"
MAX_BRAND_ICON_BYTES = 5 * 1024 * 1024
MAX_BRAND_ICON_STORED_BYTES = 256 * 1024
MAX_BRAND_ICON_ICO_BYTES = 512 * 1024
MAX_BRAND_ICON_DIMENSION = 256
MAX_BRAND_ICON_INFLATE_BYTES = 512 * 1024
MAX_BRAND_ICON_ICCP_INFLATE_BYTES = 4 * 1024 * 1024
VERSION_LENGTH = 12

PNG_CONTENT_TYPE = "image/png"
WEBP_CONTENT_TYPE = "image/webp"
JPEG_CONTENT_TYPE = "image/jpeg"
ICO_CONTENT_TYPE = "image/x-icon"

CANONICAL_CONTENT_TYPES = frozenset(
    {
        PNG_CONTENT_TYPE,
        WEBP_CONTENT_TYPE,
        JPEG_CONTENT_TYPE,
        ICO_CONTENT_TYPE,
    }
)

_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_JPEG_SOF_MARKERS = frozenset(
    {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}
)
_ICO_DIB_HEADER_SIZES = frozenset({12, 40, 52, 56, 108, 124})

# PNG chunks that only carry fixed binary fields, palette samples, pixel data,
# or checksums. They must never be raw-scanned for text markup: a palette entry
# like #3c2500 or a width like 15397 naturally contains the byte pair ``<%``.
_PNG_STRUCTURAL_CHUNKS = frozenset(
    {
        b"IHDR",
        b"PLTE",
        b"IDAT",
        b"IEND",
        b"tRNS",
        b"cHRM",
        b"gAMA",
        b"sBIT",
        b"sRGB",
        b"cICP",
        b"mDCV",
        b"cLLI",
        b"bKGD",
        b"hIST",
        b"pHYs",
        b"sPLT",
        b"tIME",
        b"sTER",
        b"oFFs",
        b"pCAL",
        b"sCAL",
    }
)

_PIL_FORMATS = {
    PNG_CONTENT_TYPE: "PNG",
    JPEG_CONTENT_TYPE: "JPEG",
    WEBP_CONTENT_TYPE: "WEBP",
    ICO_CONTENT_TYPE: "ICO",
}

# Strict pixel cap (4096x4096) so a small highly compressed file cannot OOM
# Pillow during decode or resampling.
MAX_BRAND_ICON_PIXELS = 4096 * 4096

_WEBP_QUALITY_STEPS = (85, 75, 60, 45, 30)

# Markup or script delimiters that must never appear in text/metadata regions.
# Compressed raster payloads are deliberately never scanned: random compressed
# bytes routinely contain short runs such as ``<%`` and are not active markup.
_ACTIVE_MARKUP = (
    b"<svg",
    b"<html",
    b"<!doctype",
    b"<script",
    b"<?xml",
    b"<body",
    b"<iframe",
    b"<img",
    b"<object",
    b"<embed",
    b"javascript:",
    b"onload=",
    b"onerror=",
    b"onclick=",
    b"<?php",
    b"<%",
)
# Legitimate camera/design JPEGs carry Adobe XMP APP1 segments starting with
# ``<?xml``. Pillow re-encoding strips all metadata, so only reject active
# script/markup payloads inside JPEG segments.
_JPEG_ACTIVE_MARKUP = tuple(marker for marker in _ACTIVE_MARKUP if marker != b"<?xml")

# WebP chunks carrying compressed pixel bitstreams or image metadata encoded
# outside the text/XMP surfaces we inspect.
_WEBP_BINARY_CHUNKS = frozenset(
    {b"VP8 ", b"VP8L", b"VP8X", b"ALPH", b"ANIM", b"ANMF", b"ICCP"}
)


class BrandIconError(ValueError):
    """The uploaded bytes are not an accepted raster brand icon."""


class BrandIconTooLarge(BrandIconError):
    """The uploaded icon exceeds the server-side size cap."""


@dataclass(frozen=True)
class ValidatedBrandIcon:
    content_type: str
    data: bytes


@dataclass(frozen=True)
class BrandIcon:
    content_type: str
    data: bytes
    version: str
    updated_at: str


def _contains_active_markup(
    data: bytes, *, markers: tuple[bytes, ...] = _ACTIVE_MARKUP
) -> bool:
    if not data:
        return False
    lowered = data.lower()
    return any(marker in lowered for marker in markers)


def brand_icon_limit_message() -> str:
    if MAX_BRAND_ICON_BYTES % (1024 * 1024) == 0:
        return f"brand icon must be {MAX_BRAND_ICON_BYTES // (1024 * 1024)} MB or smaller"
    return f"brand icon must be {MAX_BRAND_ICON_BYTES // 1024} KB or smaller"


def _bounded_inflate(payload: bytes) -> bytes | None:
    """Inflate a PNG compressed text/metadata payload without allowing a bomb."""
    inflater = zlib.decompressobj()
    try:
        output = inflater.decompress(payload, MAX_BRAND_ICON_INFLATE_BYTES + 1)
        if len(output) > MAX_BRAND_ICON_INFLATE_BYTES or inflater.unconsumed_tail:
            return None
        remaining = MAX_BRAND_ICON_INFLATE_BYTES + 1 - len(output)
        output += inflater.flush(remaining)
    except zlib.error:
        return None
    if (
        len(output) > MAX_BRAND_ICON_INFLATE_BYTES
        or not inflater.eof
        or inflater.unused_data
    ):
        return None
    return output


def _iccp_profile_clean(payload: bytes) -> bool:
    """Stream-inflate a PNG ``iCCP`` profile and scan for active markup.

    Real-world CMYK/wide-gamut ICC profiles can exceed 512 KB when inflated;
    scanning in chunks with overlap accepts benign profiles up to
    ``MAX_BRAND_ICON_ICCP_INFLATE_BYTES`` without holding the full stream in
    memory, and re-encoding strips the profile completely.
    """
    inflater = zlib.decompressobj()
    total = 0
    overlap_len = max(len(marker) for marker in _ACTIVE_MARKUP) - 1
    tail = b""
    chunk_size = 64 * 1024
    try:
        pending = payload
        while pending:
            remaining = MAX_BRAND_ICON_ICCP_INFLATE_BYTES + 1 - total
            piece = inflater.decompress(pending, min(chunk_size, remaining))
            total += len(piece)
            if total > MAX_BRAND_ICON_ICCP_INFLATE_BYTES:
                return False
            window = tail + piece
            if _contains_active_markup(window):
                return False
            tail = window[-overlap_len:] if overlap_len > 0 else b""
            pending = inflater.unconsumed_tail
        remaining = MAX_BRAND_ICON_ICCP_INFLATE_BYTES + 1 - total
        final_piece = inflater.flush(remaining)
        total += len(final_piece)
        if (
            total > MAX_BRAND_ICON_ICCP_INFLATE_BYTES
            or not inflater.eof
            or inflater.unused_data
        ):
            return False
        if _contains_active_markup(tail + final_piece):
            return False
    except zlib.error:
        return False
    return True


def _png_chunk_clean(chunk_type: bytes, body: bytes) -> bool:
    # Structural binary chunks are never treated as text.
    if chunk_type in _PNG_STRUCTURAL_CHUNKS:
        return True
    if chunk_type == b"tEXt":
        return not _contains_active_markup(body)
    if chunk_type == b"zTXt":
        separator = body.find(b"\x00")
        if separator <= 0 or separator + 2 > len(body) or body[separator + 1] != 0:
            return False
        if _contains_active_markup(body[:separator]):
            return False
        text = _bounded_inflate(body[separator + 2 :])
        return text is not None and not _contains_active_markup(text)
    if chunk_type == b"iTXt":
        separator = body.find(b"\x00")
        if separator <= 0 or separator + 3 > len(body):
            return False
        if _contains_active_markup(body[:separator]):
            return False
        compression_flag = body[separator + 1]
        compression_method = body[separator + 2]
        if compression_flag not in {0, 1} or compression_method != 0:
            return False
        language_end = body.find(b"\x00", separator + 3)
        if language_end < 0:
            return False
        if _contains_active_markup(body[separator + 3 : language_end]):
            return False
        translated_end = body.find(b"\x00", language_end + 1)
        if translated_end < 0:
            return False
        if _contains_active_markup(body[language_end + 1 : translated_end]):
            return False
        text = body[translated_end + 1 :]
        if compression_flag == 1:
            text = _bounded_inflate(text)
            if text is None:
                return False
        return not _contains_active_markup(text)
    if chunk_type == b"iCCP":
        separator = body.find(b"\x00")
        if separator <= 0 or separator > 79 or separator + 2 > len(body):
            return False
        if _contains_active_markup(body[:separator]):
            return False
        if body[separator + 1] != 0:
            return False
        return _iccp_profile_clean(body[separator + 2 :])
    # Any other non-structural ancillary chunk (e.g. Exif or unknown metadata)
    # is still inspected as metadata.
    return not _contains_active_markup(body)


def _valid_png(data: bytes) -> bool:
    if len(data) < 33 or not data.startswith(_PNG_SIGNATURE):
        return False
    pos = 8
    first = True
    seen_idat = False
    seen_iccp = False
    while pos < len(data):
        if pos + 12 > len(data):
            return False
        length = int.from_bytes(data[pos : pos + 4], "big")
        chunk_type = data[pos + 4 : pos + 8]
        end = pos + 12 + length
        if end > len(data) or not chunk_type.isalpha():
            return False
        body = data[pos + 8 : pos + 8 + length]
        expected_crc = int.from_bytes(data[pos + 8 + length : end], "big")
        if zlib.crc32(chunk_type + body) & 0xFFFFFFFF != expected_crc:
            return False
        if first:
            if chunk_type != b"IHDR" or length != 13:
                return False
            width = int.from_bytes(body[:4], "big")
            height = int.from_bytes(body[4:8], "big")
            if width == 0 or height == 0:
                return False
            first = False
        elif chunk_type == b"IHDR":
            return False
        if chunk_type == b"IDAT":
            seen_idat = True
        if chunk_type == b"iCCP":
            # PNG permits at most one iCCP chunk. Rejecting duplicates bounds
            # total profile decompression to the single-chunk limit and avoids
            # stacking multiple benign profiles to amplify decode work.
            if seen_iccp:
                return False
            seen_iccp = True
        if chunk_type == b"IEND":
            return length == 0 and seen_idat and end == len(data)
        if not _png_chunk_clean(chunk_type, body):
            return False
        pos = end
    return False


def _valid_webp(data: bytes) -> bool:
    if len(data) < 20 or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        return False
    riff_end = 8 + int.from_bytes(data[4:8], "little")
    if riff_end != len(data):
        return False
    pos = 12
    first = True
    while pos < riff_end:
        if pos + 8 > riff_end:
            return False
        chunk_id = data[pos : pos + 4]
        size = int.from_bytes(data[pos + 4 : pos + 8], "little")
        next_pos = pos + 8 + size + (size & 1)
        if next_pos > riff_end:
            return False
        if first:
            if chunk_id not in {b"VP8 ", b"VP8L", b"VP8X"} or size == 0:
                return False
            first = False
        elif chunk_id not in _WEBP_BINARY_CHUNKS:
            body = data[pos + 8 : pos + 8 + size]
            if _contains_active_markup(body):
                return False
        pos = next_pos
    return not first and pos == riff_end


def _valid_jpeg(data: bytes) -> bool:
    if len(data) < 4 or data[:2] != b"\xff\xd8":
        return False
    pos = 2
    seen_sof = False
    seen_sos = False
    while pos < len(data):
        if data[pos] != 0xFF:
            return False
        while pos < len(data) and data[pos] == 0xFF:
            pos += 1
        if pos >= len(data):
            return False
        marker = data[pos]
        pos += 1
        if marker == 0xD9:
            return seen_sof and seen_sos and pos == len(data)
        if marker in {0x00, 0xD8}:
            return False
        if marker == 0x01 or 0xD0 <= marker <= 0xD7:
            continue
        if pos + 2 > len(data):
            return False
        segment_length = int.from_bytes(data[pos : pos + 2], "big")
        if segment_length < 2 or pos + segment_length > len(data):
            return False
        segment = data[pos + 2 : pos + segment_length]
        if _contains_active_markup(segment, markers=_JPEG_ACTIVE_MARKUP):
            return False
        if marker in _JPEG_SOF_MARKERS:
            if segment_length < 8:
                return False
            seen_sof = True
        pos += segment_length
        if marker != 0xDA:
            continue
        seen_sos = True
        # Entropy-coded scan: skip stuffed 0xFF00 bytes and restart markers
        # until the next real marker, then return to the segment parser. The
        # compressed entropy bytes themselves are never inspected as markup.
        while pos < len(data):
            if data[pos] != 0xFF:
                pos += 1
                continue
            marker_start = pos
            lookahead = pos + 1
            while lookahead < len(data) and data[lookahead] == 0xFF:
                lookahead += 1
            if lookahead >= len(data):
                return False
            following = data[lookahead]
            if following == 0x00 or 0xD0 <= following <= 0xD7:
                pos = lookahead + 1
                continue
            pos = marker_start
            break
        else:
            return False
    return False


def _valid_ico(data: bytes) -> bool:
    if len(data) < 22 or data[:4] != b"\x00\x00\x01\x00":
        return False
    count = int.from_bytes(data[4:6], "little")
    if count < 1 or count > 1024:
        return False
    directory_end = 6 + 16 * count
    if directory_end > len(data):
        return False
    max_end = directory_end
    for index in range(count):
        entry_start = 6 + 16 * index
        size = int.from_bytes(data[entry_start + 8 : entry_start + 12], "little")
        offset = int.from_bytes(data[entry_start + 12 : entry_start + 16], "little")
        if size == 0 or offset < directory_end or offset + size > len(data):
            return False
        payload = data[offset : offset + size]
        if payload.startswith(_PNG_SIGNATURE):
            if not _valid_png(payload):
                return False
        else:
            if len(payload) < 4:
                return False
            header_size = int.from_bytes(payload[:4], "little")
            if header_size not in _ICO_DIB_HEADER_SIZES or len(payload) < header_size:
                return False
        max_end = max(max_end, offset + size)
    return max_end == len(data)


def _strip_png_iccp_chunks(data: bytes) -> bytes:
    """Remove ``iCCP`` chunks from an already-validated PNG byte stream.

    Pillow enforces ``PngImagePlugin.MAX_TEXT_CHUNK`` (1 MB) on ``iCCP``
    decompression inside ``image.load()``. Stripping validated ``iCCP`` chunks
    before handing the stream to Pillow preserves that global guard for every
    other PNG chunk while allowing benign ICC profiles up to
    ``MAX_BRAND_ICON_ICCP_INFLATE_BYTES``.
    """
    if not data.startswith(_PNG_SIGNATURE) or b"iCCP" not in data:
        return data
    out = bytearray(_PNG_SIGNATURE)
    pos = len(_PNG_SIGNATURE)
    removed = False
    seen_iend = False
    while pos < len(data):
        if pos + 12 > len(data):
            return data
        length = int.from_bytes(data[pos : pos + 4], "big")
        chunk_type = data[pos + 4 : pos + 8]
        end = pos + 12 + length
        if end > len(data) or not chunk_type.isalpha():
            return data
        body = data[pos + 8 : pos + 8 + length]
        expected_crc = int.from_bytes(data[pos + 8 + length : end], "big")
        if zlib.crc32(chunk_type + body) & 0xFFFFFFFF != expected_crc:
            return data
        if chunk_type == b"iCCP":
            removed = True
        else:
            out.extend(data[pos:end])
        pos = end
        if chunk_type == b"IEND":
            if length != 0 or pos != len(data):
                return data
            seen_iend = True
            break
    return bytes(out) if removed and seen_iend else data


def _strip_ico_png_iccp_chunks(data: bytes) -> bytes:
    """Strip ``iCCP`` chunks from PNG frames embedded in an ICO container."""
    if len(data) < 22 or data[:4] != b"\x00\x00\x01\x00":
        return data
    count = int.from_bytes(data[4:6], "little")
    if count < 1 or count > 1024:
        return data
    directory_end = 6 + 16 * count
    if directory_end > len(data):
        return data
    entries: list[bytes] = []
    payloads: list[bytes] = []
    changed = False
    for index in range(count):
        entry_start = 6 + 16 * index
        size = int.from_bytes(data[entry_start + 8 : entry_start + 12], "little")
        offset = int.from_bytes(data[entry_start + 12 : entry_start + 16], "little")
        if size == 0 or offset < directory_end or offset + size > len(data):
            return data
        payload = data[offset : offset + size]
        if payload.startswith(_PNG_SIGNATURE):
            stripped = _strip_png_iccp_chunks(payload)
            if stripped != payload:
                changed = True
                payload = stripped
        entries.append(data[entry_start : entry_start + 8])
        payloads.append(payload)
    if not changed:
        return data
    out = bytearray(data[:6])
    next_offset = directory_end
    for head, payload in zip(entries, payloads):
        out.extend(head)
        out.extend(struct.pack("<II", len(payload), next_offset))
        next_offset += len(payload)
    for payload in payloads:
        out.extend(payload)
    return bytes(out)


def _decodes_as_expected_raster(data: bytes, content_type: str) -> bool:
    """True only when Pillow fully decodes the bytes as the detected format."""
    expected = _PIL_FORMATS.get(content_type)
    if expected is None:
        return False
    if content_type == PNG_CONTENT_TYPE:
        decode_data = _strip_png_iccp_chunks(data)
    elif content_type == ICO_CONTENT_TYPE:
        decode_data = _strip_ico_png_iccp_chunks(data)
    else:
        decode_data = data
    try:
        with Image.open(io.BytesIO(decode_data)) as image:
            if image.format != expected:
                return False
            width, height = image.size
            if width <= 0 or height <= 0:
                return False
            if width * height > MAX_BRAND_ICON_PIXELS:
                return False
            image.load()
    except (
        UnidentifiedImageError,
        Image.DecompressionBombError,
        OSError,
        SyntaxError,
        ValueError,
        EOFError,
        MemoryError,
    ):
        return False
    return True


def _detect_content_type(data: bytes) -> str | None:
    if data.startswith(_PNG_SIGNATURE):
        if _valid_png(data) and _decodes_as_expected_raster(data, PNG_CONTENT_TYPE):
            return PNG_CONTENT_TYPE
        return None
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        if _valid_webp(data) and _decodes_as_expected_raster(data, WEBP_CONTENT_TYPE):
            return WEBP_CONTENT_TYPE
        return None
    if data.startswith(b"\xff\xd8\xff"):
        if _valid_jpeg(data) and _decodes_as_expected_raster(data, JPEG_CONTENT_TYPE):
            return JPEG_CONTENT_TYPE
        return None
    if len(data) >= 4 and data[:4] == b"\x00\x00\x01\x00":
        if _valid_ico(data) and _decodes_as_expected_raster(data, ICO_CONTENT_TYPE):
            return ICO_CONTENT_TYPE
        return None
    return None


def icon_version(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:VERSION_LENGTH]


def validate_brand_icon(data: bytes) -> ValidatedBrandIcon:
    """Validate size, raster structure and active markup in text metadata."""
    if not data:
        raise BrandIconError("brand icon file is empty")
    if len(data) > MAX_BRAND_ICON_BYTES:
        raise BrandIconTooLarge(brand_icon_limit_message())
    content_type = _detect_content_type(data)
    if content_type is None:
        raise BrandIconError("brand icon must be a PNG, WebP, JPEG, or ICO image")
    return ValidatedBrandIcon(content_type=content_type, data=data)


def _encode_png(image: Image.Image) -> bytes:
    buf = io.BytesIO()
    image.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def _encode_webp(image: Image.Image, quality: int) -> bytes:
    buf = io.BytesIO()
    image.save(buf, format="WEBP", quality=quality, method=4)
    return buf.getvalue()


def _strip_and_resize(data: bytes) -> Image.Image:
    if data.startswith(b"\x00\x00\x01\x00"):
        decode_data = _strip_ico_png_iccp_chunks(data)
    else:
        decode_data = _strip_png_iccp_chunks(data)
    with Image.open(io.BytesIO(decode_data)) as source:
        width, height = source.size
        if width <= 0 or height <= 0 or width * height > MAX_BRAND_ICON_PIXELS:
            raise BrandIconError("brand icon image dimensions exceed safety limits")
        source.load()
        oriented = ImageOps.exif_transpose(source)
        has_alpha = oriented.mode in {"RGBA", "LA", "PA"} or (
            oriented.mode == "P" and "transparency" in oriented.info
        )
        target_mode = "RGBA" if has_alpha else "RGB"
        converted = oriented.convert(target_mode)
        # Copy pixel data into a fresh canvas so no EXIF, text, XMP, or ICC
        # metadata from the upload survives re-encoding.
        clean = Image.new(target_mode, converted.size)
        clean.paste(converted)
    if clean.width > MAX_BRAND_ICON_DIMENSION or clean.height > MAX_BRAND_ICON_DIMENSION:
        scale = min(
            MAX_BRAND_ICON_DIMENSION / clean.width,
            MAX_BRAND_ICON_DIMENSION / clean.height,
        )
        target_width = max(
            1, min(MAX_BRAND_ICON_DIMENSION, round(clean.width * scale))
        )
        target_height = max(
            1, min(MAX_BRAND_ICON_DIMENSION, round(clean.height * scale))
        )
        clean = clean.resize(
            (target_width, target_height),
            Image.Resampling.LANCZOS,
            reducing_gap=2.0,
        )
    return clean


def _optimize_brand_icon(data: bytes, content_type: str) -> ValidatedBrandIcon:
    """Resize/re-encode validated raster icons so stored payloads stay compact."""
    if content_type == ICO_CONTENT_TYPE and len(data) <= MAX_BRAND_ICON_ICO_BYTES:
        return ValidatedBrandIcon(
            content_type=content_type,
            data=_strip_ico_png_iccp_chunks(data),
        )

    clean = _strip_and_resize(data)
    png_bytes = _encode_png(clean)
    best_type = PNG_CONTENT_TYPE
    best_bytes = png_bytes

    if len(best_bytes) > MAX_BRAND_ICON_STORED_BYTES or (
        content_type in {JPEG_CONTENT_TYPE, WEBP_CONTENT_TYPE}
        or len(png_bytes) > 64 * 1024
    ):
        for quality in _WEBP_QUALITY_STEPS:
            webp_bytes = _encode_webp(clean, quality)
            if len(webp_bytes) <= MAX_BRAND_ICON_STORED_BYTES:
                if (
                    len(best_bytes) > MAX_BRAND_ICON_STORED_BYTES
                    or len(webp_bytes) < len(best_bytes)
                ):
                    best_type = WEBP_CONTENT_TYPE
                    best_bytes = webp_bytes
                break
            if len(webp_bytes) < len(best_bytes):
                best_type = WEBP_CONTENT_TYPE
                best_bytes = webp_bytes

    if _detect_content_type(best_bytes) != best_type:
        # Rare fallback if an encoder output fails container validation.
        fallback_type = WEBP_CONTENT_TYPE if best_type == PNG_CONTENT_TYPE else PNG_CONTENT_TYPE
        fallback_bytes = (
            _encode_webp(clean, _WEBP_QUALITY_STEPS[0])
            if fallback_type == WEBP_CONTENT_TYPE
            else png_bytes
        )
        if _detect_content_type(fallback_bytes) != fallback_type:
            raise BrandIconError("brand icon could not be optimized safely")
        best_type = fallback_type
        best_bytes = fallback_bytes

    if len(best_bytes) > MAX_BRAND_ICON_STORED_BYTES:
        raise BrandIconError("brand icon could not be optimized within size limits")
    return ValidatedBrandIcon(content_type=best_type, data=best_bytes)


def _decode_stored(value: object) -> BrandIcon | None:
    if not isinstance(value, dict):
        return None
    content_type = value.get("content_type")
    encoded = value.get("data_base64")
    version = value.get("version")
    updated_at = value.get("updated_at")
    if (
        not isinstance(content_type, str)
        or content_type not in CANONICAL_CONTENT_TYPES
        or not isinstance(encoded, str)
        or not isinstance(version, str)
        or len(version) != VERSION_LENGTH
        or not isinstance(updated_at, str)
        or not updated_at
    ):
        return None
    try:
        data = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        return None
    try:
        validated = validate_brand_icon(data)
    except BrandIconError:
        return None
    if validated.content_type != content_type:
        return None
    if icon_version(data) != version:
        return None
    return BrandIcon(
        content_type=content_type,
        data=data,
        version=version,
        updated_at=updated_at,
    )


def brand_icon(session: Session) -> BrandIcon | None:
    """Return the configured custom icon, or None for the default mark."""
    row = session.get(SystemSetting, BRAND_ICON_KEY)
    return _decode_stored(row.value) if row is not None else None


def brand_icon_version(session: Session) -> str | None:
    icon = brand_icon(session)
    return icon.version if icon is not None else None


def save_brand_icon(
    session: Session,
    data: bytes,
    *,
    now: datetime | None = None,
) -> BrandIcon:
    validated = validate_brand_icon(data)
    optimized = _optimize_brand_icon(validated.data, validated.content_type)
    moment = now or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    version = icon_version(optimized.data)
    updated_at = iso_utc_timestamp(moment)
    set_setting(
        session,
        BRAND_ICON_KEY,
        {
            "content_type": optimized.content_type,
            "data_base64": base64.b64encode(optimized.data).decode("ascii"),
            "version": version,
            "updated_at": updated_at,
        },
    )
    return BrandIcon(
        content_type=optimized.content_type,
        data=optimized.data,
        version=version,
        updated_at=updated_at,
    )


def reset_brand_icon(session: Session) -> BrandIcon | None:
    """Delete the stored custom icon and return the previous one, if any."""
    previous = brand_icon(session)
    row = session.get(SystemSetting, BRAND_ICON_KEY)
    if row is not None:
        session.delete(row)
        session.flush()
    return previous
