"""The sidebar offers the same six input types the API accepts."""

from __future__ import annotations

import re
from pathlib import Path

from app.services.run_inputs import INPUT_TYPES


def test_frontend_input_types_match_backend():
    source = (
        Path(__file__).resolve().parents[2] / "frontend" / "lib" / "runInputs.ts"
    ).read_text(encoding="utf-8")
    match = re.search(r"export const INPUT_TYPES = \[(.*?)\] as const;", source, re.DOTALL)
    assert match is not None
    found = tuple(re.findall(r'"([^"]+)"', match.group(1)))
    assert found == INPUT_TYPES
