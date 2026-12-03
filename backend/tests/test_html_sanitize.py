"""body_html is sanitized before it is stored, read, or rendered."""

from __future__ import annotations

from app.services.html_sanitize import sanitize_body_html, sanitize_definition_html


def test_scripts_and_event_handlers_are_stripped():
    dirty = (
        "<p>Hello</p>"
        "<script>window.__pwned = true</script>"
        '<img src="x" onerror="window.__pwned = true">'
        '<svg onload="window.__pwned = true"></svg>'
    )
    clean = sanitize_body_html(dirty)
    assert "<script" not in clean
    assert "<img" not in clean
    assert "<svg" not in clean
    assert "onerror" not in clean
    assert "onload" not in clean
    assert "__pwned" not in clean
    assert "<p>Hello</p>" in clean


def test_links_keep_only_http_https_and_mailto():
    clean = sanitize_body_html(
        '<a href="https://ok.example/x">h</a>'
        '<a href="http://ok.example/x">p</a>'
        '<a href="mailto:a@b.example">m</a>'
        '<a href="javascript:alert(1)">j</a>'
        '<a href="data:text/html,x">d</a>'
        '<a href="tel:123">t</a>'
        '<a href="/relative">r</a>'
        '<a href="//evil.example/x">q</a>'
    )
    assert 'href="https://ok.example/x"' in clean
    assert 'href="http://ok.example/x"' in clean
    assert 'href="mailto:a@b.example"' in clean
    assert "javascript:" not in clean
    assert "data:" not in clean
    assert "tel:" not in clean
    assert 'href="/relative"' not in clean
    assert 'href="//evil.example/x"' not in clean


def test_formatting_and_structure_survive():
    clean = sanitize_body_html(
        "<p><b>Bold</b> <strong>Strong</strong> <i>i</i> <em>em</em> <u>u</u><br>"
        "<ul><li>one</li></ul><ol><li>two</li></ol>"
        "<blockquote>q</blockquote><code>c</code><pre>p</pre></p>"
    )
    for fragment in (
        "<b>Bold</b>",
        "<strong>Strong</strong>",
        "<i>i</i>",
        "<em>em</em>",
        "<u>u</u>",
        "<br>",
        "<ul><li>one</li></ul>",
        "<ol><li>two</li></ol>",
        "<blockquote>q</blockquote>",
        "<code>c</code>",
        "<pre>p</pre>",
    ):
        assert fragment in clean


def test_style_iframe_and_unknown_tags_are_stripped():
    clean = sanitize_body_html('<style>p{color:red}</style><iframe src="x"></iframe><form><input></form>')
    assert "style" not in clean
    assert "iframe" not in clean
    assert "form" not in clean
    assert "input" not in clean


def test_definition_sanitizes_only_body_html_values():
    definition = {
        "nodes": [
            {"id": "a", "config": {"body_html": "<p>ok</p><script>alert(1)</script>"}},
            {"id": "b", "config": {"nested": {"body_html": '<img src="x" onerror="alert(1)">'}}},
            {"id": "c", "config": {"body": "plain <script>x</script>"}},
        ],
        "edges": [],
    }
    clean = sanitize_definition_html(definition)
    assert clean is not None
    assert "<script" not in clean["nodes"][0]["config"]["body_html"]
    assert "<img" not in clean["nodes"][1]["config"]["nested"]["body_html"]
    # Fields other than body_html are left as they are.
    assert clean["nodes"][2]["config"]["body"] == "plain <script>x</script>"
    # The input definition is not mutated.
    assert definition["nodes"][0]["config"]["body_html"] == "<p>ok</p><script>alert(1)</script>"


def test_a_none_definition_stays_none():
    assert sanitize_definition_html(None) is None
