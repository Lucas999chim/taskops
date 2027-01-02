"""Per-run XCom parse and placeholder rules."""

from app.services.xcom import (
    BoundInput,
    ExpandSite,
    TemplateScope,
    XcomError,
    _value,
    parse_xcom_log,
    parse_xcom_typed,
    render_templates,
)

_SCOPE = TemplateScope(variables={}, inputs={})
_LEGACY_SITES = (
    ExpandSite(("command",), "command"),
    ExpandSite(("code",), "code"),
    ExpandSite(("sql",), "sql"),
)


def test_parse_merges_objects_and_coerces_scalars():
    text = "\n".join(
        [
            "$ echo hello",
            "hello",
            'XCOM {"token": "secret-token-zz", "ok": true, "n": 3}',
            'XCOM {"n": 4}',
            "exit 0",
        ]
    )
    assert parse_xcom_log(text) == {"token": "secret-token-zz", "ok": "true", "n": "4"}


def test_parse_xcom_typed_keeps_json_types():
    text = 'XCOM {"ok": true, "n": 0, "name": "true"}'
    assert parse_xcom_typed(text) == {"ok": True, "n": 0, "name": "true"}
    assert parse_xcom_log(text) == {"ok": "true", "n": "0", "name": "true"}


def test_parse_xcom_log_reads_a_prefixed_line():
    text = '[2026-10-16T05:55:01.123Z] INFO - XCOM {"token": "secret-token-zz"}\nnoise\n'
    assert parse_xcom_log(text) == {"token": "secret-token-zz"}


def test_parse_rejects_invalid_json_objects_and_size():
    try:
        parse_xcom_log("XCOM nope")
    except XcomError as exc:
        assert exc.reason == "xcom json is invalid: Expecting value (col 1)"
    else:
        raise AssertionError("invalid json should fail")

    secret = "super-secret-value-should-not-leak"
    try:
        parse_xcom_log(f'XCOM {{"rows": "{secret}"}}\\n')
    except XcomError as exc:
        assert exc.reason.startswith("xcom json is invalid: Extra data (col ")
        assert secret not in exc.reason
    else:
        raise AssertionError("trailing literal newline should fail")

    try:
        parse_xcom_log('XCOM ["a"]')
    except XcomError as exc:
        assert exc.reason == "xcom json must be an object"
    else:
        raise AssertionError("array should fail")

    try:
        parse_xcom_log('XCOM {"bad-key": "x"}')
    except XcomError as exc:
        assert exc.reason == "xcom key is invalid"
    else:
        raise AssertionError("bad key should fail")

    try:
        parse_xcom_log('XCOM {"token": "' + ("x" * 4097) + '"}')
    except XcomError as exc:
        assert exc.reason == "xcom value is too large: token"
    else:
        raise AssertionError("oversize value should fail")

    keys = ", ".join(f'"k{i}": "v"' for i in range(33))
    try:
        parse_xcom_log("XCOM {" + keys + "}")
    except XcomError as exc:
        assert exc.reason == "xcom has too many keys"
    else:
        raise AssertionError("too many keys should fail")


def test_render_replaces_command_code_and_sql_from_direct_parents():
    rendered = render_templates(
        {
            "command": "echo {{ xcom.up.token }}",
            "code": "print('{{ xcom.up.n }}')",
            "sql": "SELECT '{{ xcom.up.token }}'",
            "env": {"TOKEN": "stay"},
        },
        sites=_LEGACY_SITES,
        parents={"up"},
        xcom={"up": {"token": "secret-token-zz", "n": "3"}},
        scope=_SCOPE,
    )
    assert rendered["command"] == "echo secret-token-zz"
    assert rendered["code"] == "print('3')"
    assert rendered["sql"] == "SELECT 'secret-token-zz'"
    assert rendered["env"] == {"TOKEN": "stay"}


def test_render_rejects_a_missing_key_and_a_non_parent():
    try:
        render_templates(
            {"command": "echo {{ xcom.up.missing }}"},
            sites=_LEGACY_SITES,
            parents={"up"},
            xcom={"up": {"token": "secret-token-zz"}},
            scope=_SCOPE,
        )
    except XcomError as exc:
        assert exc.reason == "xcom missing: up.missing"
    else:
        raise AssertionError("missing key should fail")

    try:
        render_templates(
            {"command": "echo {{ xcom.up.token }}"},
            sites=_LEGACY_SITES,
            parents={"other"},
            xcom={"up": {"token": "secret-token-zz"}},
            scope=_SCOPE,
        )
    except XcomError as exc:
        assert exc.reason == "xcom upstream is not a direct parent: up"
    else:
        raise AssertionError("non-parent should fail")


def test_plain_and_nested_sites_expand_once_without_mutating_the_input():
    scope = TemplateScope(
        variables={},
        inputs={
            "region": BoundInput("string", "eu; west", False, False),
            "label": BoundInput("string", "O'Brien", False, False),
            "names": BoundInput("string[]", ("a", "b c"), False, False),
            "token": BoundInput("string", "secret", True, False, masked=True),
        },
    )
    original = {
        "data_source": "wh-{{ input.region }}",
        "filename_prefix": "orders-{{ input.region }}-",
        "path": "{{ input.names }}",
        "body": "token {{ input.token }}",
        "sheets": [{"name": "{{ input.region }}", "sql": "select {{ input.label }}"}],
        "headers": [{"name": "X-{{ input.region }}", "value": "{{ input.names }}"}],
    }
    sheets = original["sheets"]
    rendered = render_templates(
        original,
        sites=(
            ExpandSite(("filename_prefix",), "plain"),
            ExpandSite(("path",), "plain"),
            ExpandSite(("body",), "plain"),
            ExpandSite(("sheets", "*", "name"), "plain"),
            ExpandSite(("sheets", "*", "sql"), "sql"),
            ExpandSite(("headers", "*", "name"), "plain"),
            ExpandSite(("headers", "*", "value"), "plain"),
        ),
        parents=set(),
        xcom={},
        scope=scope,
    )
    assert original["data_source"] == "wh-{{ input.region }}"
    assert original["sheets"][0]["sql"] == "select {{ input.label }}"
    assert rendered["data_source"] == "wh-{{ input.region }}"
    assert rendered["filename_prefix"] == "orders-eu; west-"
    assert rendered["path"] == "a, b c"
    assert rendered["body"] == "token ***"
    assert rendered["sheets"][0]["name"] == "eu; west"
    assert rendered["sheets"][0]["sql"] == "select 'O''Brien'"
    assert rendered["headers"][0] == {"name": "X-eu; west", "value": "a, b c"}
    assert rendered["sheets"] is not sheets


def test_parse_rejects_non_finite_floats_at_publish_time():
    import pytest

    for raw in ("Infinity", "-Infinity", "NaN", "1e309", "-1e309"):
        with pytest.raises(XcomError, match="xcom value is not finite: n"):
            parse_xcom_log(f'XCOM {{"n": {raw}}}')
        with pytest.raises(XcomError, match="xcom value is not finite: n"):
            parse_xcom_typed(f'XCOM {{"n": {raw}}}')

    for bad in (float("inf"), float("-inf"), float("nan")):
        with pytest.raises(XcomError, match="xcom value is not finite"):
            _value(bad)

    assert parse_xcom_log(
        'XCOM {"z": 0.0, "nz": -0.0, "f": 1.25, "sci": 1e-5, "ok": true, "no": false, "i": 42, "s": "hi"}'
    ) == {
        "z": "0.0",
        "nz": "-0.0",
        "f": "1.25",
        "sci": "1e-05",
        "ok": "true",
        "no": "false",
        "i": "42",
        "s": "hi",
    }
