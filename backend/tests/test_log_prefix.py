"""The frontend log prefix stays the same pattern as the backend writer."""

from __future__ import annotations

import re
from pathlib import Path

from app.services.logs import LOG_PREFIX


def test_frontend_log_prefix_matches_backend():
    source = (Path(__file__).resolve().parents[2] / "frontend" / "lib" / "logLines.ts").read_text(
        encoding="utf-8"
    )
    match = re.search(r"const LOG_PREFIX =\n  /(.+)/;", source)
    assert match is not None
    expected = re.sub(r"\(\?P<[^>]+>", "(", LOG_PREFIX.pattern)
    assert expected.endswith(r"\Z")
    expected = expected[: -len(r"\Z")] + "$"
    assert match.group(1) == expected
