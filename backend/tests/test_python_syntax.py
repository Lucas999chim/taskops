"""Python syntax hints and the placeholder pattern shared with the editor."""

from __future__ import annotations

import re
from pathlib import Path

from app.services.xcom import _FIELDS, _PLACEHOLDER, placeholder_spans

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_python_syntax_requires_auth(client):
    client.headers.pop("Authorization", None)
    response = client.post("/python-syntax", json={"source": "print(1)"})
    assert response.status_code == 401


def test_empty_source_has_no_hint_and_no_source_field(client):
    response = client.post("/python-syntax", json={"source": ""})
    assert response.status_code == 200
    body = response.json()
    assert body == {"hint": None}
    assert "source" not in body


def test_unclosed_def_is_a_syntax_error_on_line_1(client):
    response = client.post("/python-syntax", json={"source": "def foo("})
    assert response.status_code == 200
    hint = response.json()["hint"]
    assert hint["message"].startswith("SyntaxError:")
    assert hint["line"] == 1


def test_missing_import_is_not_a_syntax_error(client):
    response = client.post("/python-syntax", json={"source": "import definitely_missing_mod"})
    assert response.status_code == 200
    assert response.json() == {"hint": None}


def test_whitespace_only_source_has_no_hint(client):
    response = client.post("/python-syntax", json={"source": "   \n  "})
    assert response.status_code == 200
    assert response.json() == {"hint": None}


def test_bad_indent_is_reported_on_its_source_line(client):
    response = client.post("/python-syntax", json={"source": "   \n  x"})
    assert response.status_code == 200
    hint = response.json()["hint"]
    assert hint["line"] == 2
    assert hint["message"].startswith("IndentationError:")


def test_recognized_placeholder_in_a_valid_program(client):
    response = client.post("/python-syntax", json={"source": "print(1)\n{{ input.file }}\n"})
    assert response.status_code == 200
    assert response.json() == {"hint": None}


def test_multiline_placeholder_keeps_the_later_error_line(client):
    source = "print({{\ninput.file }})\ndef foo("
    response = client.post("/python-syntax", json={"source": source})
    assert response.status_code == 200
    hint = response.json()["hint"]
    assert hint["line"] == 3
    assert hint["message"].startswith("SyntaxError:")


def test_unrecognized_placeholder_is_a_syntax_error(client):
    response = client.post(
        "/python-syntax",
        json={"source": "for {{ foo }} in items:\n    pass\n"},
    )
    assert response.status_code == 200
    hint = response.json()["hint"]
    assert hint["message"].startswith("SyntaxError:")
    assert hint["line"] == 1


def test_syntax_route_does_not_run_the_script(client, tmp_path):
    target = tmp_path / "should-not-exist.txt"
    source = f"open({str(target)!r}, 'w').write('x')\n"
    response = client.post("/python-syntax", json={"source": source})
    assert response.status_code == 200
    assert response.json() == {"hint": None}
    assert target.exists() is False


def test_syntax_error_response_omits_the_mask(client):
    response = client.post("/python-syntax", json={"source": "({{ input.name }}"})
    assert response.status_code == 200
    assert response.json()["hint"]["message"].startswith("SyntaxError:")
    assert "(None)" not in response.text


def test_placeholder_spans_match_recognized_forms():
    source = "echo {{ input.name }} {{xcom.up.token}} {{ input.file\n}} {{ foo }} {{ input . name }}"
    spans = placeholder_spans(source)
    texts = [source[span.start : span.end] for span in spans]
    assert "{{ input.name }}" in texts
    assert "{{xcom.up.token}}" in texts
    assert any("\n" in text for text in texts)
    assert "{{ foo }}" not in texts
    assert "{{ input . name }}" not in texts
    assert list(spans) == sorted(spans, key=lambda span: span.start)
    for earlier, later in zip(spans, spans[1:]):
        assert earlier.end <= later.start


def test_editor_pattern_matches_placeholder_and_catalog_classes():
    pattern = _PLACEHOLDER.pattern.replace("(?P<", "(?<")
    editor = (REPO_ROOT / "frontend/components/SourceEditor.tsx").read_text(encoding="utf-8")
    catalog = (REPO_ROOT / "frontend/lib/placeholderCatalog.ts").read_text(encoding="utf-8")
    assert _string_raw(editor, "PLACEHOLDER_SOURCE") == pattern
    assert _string_raw(catalog, "NAME_CLASS") in _PLACEHOLDER.pattern
    assert _string_raw(catalog, "NODE_ID_CLASS") in _PLACEHOLDER.pattern
    fields = re.search(r"export type SourceField = ([^;]+);", catalog)
    assert fields is not None
    members = tuple(re.findall(r'"([^"]+)"', fields.group(1)))
    assert members == _FIELDS


def _string_raw(source: str, name: str) -> str:
    match = re.search(rf"const {name} =\s*String\.raw`([^`]*)`", source)
    assert match is not None, name
    return match.group(1)
