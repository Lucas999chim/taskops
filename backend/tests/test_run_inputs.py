from __future__ import annotations

import base64

import pytest

from app.errors import InputSchemaInvalid
from app.services.run_inputs import (
    MAX_FILE_BYTES,
    MAX_ITEMS,
    MAX_STRING,
    MAX_TOTAL_FILE_BYTES,
    AcceptedValues,
    FileUpload,
    InputField,
    InputType,
    InputValue,
    input_schema_error,
    parse_fields,
    parse_variables,
    run_fields,
    validate_inputs,
)


def _field(
    name: str,
    type_: InputType = "string",
    *,
    required: bool = False,
    sensitive: bool = False,
    default: InputValue | None = None,
) -> InputField:
    return InputField(name, type_, required, sensitive, default)


def _file(name: str, data: bytes) -> dict[str, str]:
    return {"name": name, "content_base64": base64.b64encode(data).decode("ascii")}


def test_each_type_accepts_a_matching_value_and_rejects_the_wrong_one():
    fields = [
        _field("label"),
        _field("count", "number"),
        _field("flag", "boolean"),
        _field("tags", "string[]"),
        _field("nums", "number[]"),
        _field("report", "file"),
    ]
    accepted = validate_inputs(
        fields,
        {
            "label": "eu",
            "count": 3.5,
            "flag": False,
            "tags": ["a", "b"],
            "nums": [1, 2.5],
            "report": _file("dir/q3.csv", b"id,v\n"),
        },
    )
    assert isinstance(accepted, AcceptedValues)
    assert accepted.values["label"] == "eu"
    assert accepted.values["count"] == 3.5
    assert accepted.values["flag"] is False
    assert accepted.values["tags"] == ("a", "b")
    assert accepted.values["nums"] == (1, 2.5)
    report = accepted.values["report"]
    assert isinstance(report, FileUpload)
    assert report.name == "q3.csv"
    assert report.data == b"id,v\n"

    wrong = {
        "label": 1,
        "count": True,
        "flag": "false",
        "tags": "a",
        "nums": [1, "2"],
        "report": "q3.csv",
    }
    errors = validate_inputs(fields, wrong)
    assert isinstance(errors, list)
    assert [(item.field, item.code, item.message) for item in errors] == [
        ("label", "type", "label must be text"),
        ("count", "type", "count must be a number"),
        ("flag", "type", "flag must be true or false"),
        ("tags", "type", "tags must be a list of text"),
        ("nums", "type", "nums must be a list of numbers"),
        ("report", "type", "report must be a file"),
    ]


def test_missing_and_null_take_the_default_and_false_is_a_value():
    fields = [
        _field("region", required=True, default="eu"),
        _field("limit", "number", default=0),
        _field("flag", "boolean", required=True, default=False),
    ]
    accepted = validate_inputs(fields, {"region": None, "flag": False})
    assert isinstance(accepted, AcceptedValues)
    assert accepted.values == {"region": "eu", "limit": 0, "flag": False}


def test_empty_string_and_empty_list_fail_required_and_are_stored_empty_when_optional():
    required = validate_inputs(
        [_field("label", required=True), _field("tags", "string[]", required=True)],
        {"label": "", "tags": []},
    )
    assert isinstance(required, list)
    assert [item.code for item in required] == ["required", "required"]
    assert [item.message for item in required] == ["label is required", "tags is required"]

    optional = validate_inputs(
        [_field("label"), _field("tags", "string[]")],
        {"label": "", "tags": []},
    )
    assert isinstance(optional, AcceptedValues)
    assert optional.values == {"label": None, "tags": None}


def test_unknown_key_and_non_object_reject_the_whole_form():
    fields = [_field("region", required=True, default="eu")]
    errors = validate_inputs(fields, {"region": "us", "extra": "nope"})
    assert isinstance(errors, list)
    assert [(item.field, item.code, item.message) for item in errors] == [
        ("extra", "unknown", "extra is not an input of this run"),
    ]
    blob = validate_inputs(fields, ["region"])
    assert isinstance(blob, list)
    assert [(item.field, item.code, item.message) for item in blob] == [
        (None, "not_an_object", "Inputs must be an object"),
    ]
    accepted_none = validate_inputs(fields, None)
    assert isinstance(accepted_none, AcceptedValues)
    assert accepted_none.values["region"] == "eu"


def test_all_field_errors_are_collected_and_nothing_is_accepted():
    errors = validate_inputs(
        [
            _field("region", required=True),
            _field("count", "number", required=True),
            _field("note"),
        ],
        {"count": "many", "note": "ok", "spare": 1},
    )
    assert isinstance(errors, list)
    assert [(item.field, item.code) for item in errors] == [
        ("region", "required"),
        ("count", "type"),
        ("spare", "unknown"),
    ]
    assert all("many" not in item.message for item in errors)


def test_length_item_and_file_limits():
    long_text = validate_inputs([_field("label")], {"label": "x" * (MAX_STRING + 1)})
    assert isinstance(long_text, list)
    assert long_text[0].code == "too_long"
    assert long_text[0].message == "label is too long"

    many = validate_inputs([_field("tags", "string[]")], {"tags": ["a"] * (MAX_ITEMS + 1)})
    assert isinstance(many, list)
    assert many[0].code == "too_many_items"

    huge = _file("a.bin", b"x" * (MAX_FILE_BYTES + 1))
    oversized = validate_inputs([_field("report", "file")], {"report": huge})
    assert isinstance(oversized, list)
    assert oversized[0].code == "too_large"
    assert "x" * 8 not in oversized[0].message

    chunk = b"y" * (4 * 1024 * 1024)
    total = validate_inputs(
        [_field("first", "file"), _field("second", "file"), _field("third", "file")],
        {
            "first": _file("a.txt", chunk),
            "second": _file("b.txt", chunk),
            "third": _file("c.txt", chunk),
        },
    )
    assert isinstance(total, list)
    assert [(item.field, item.code) for item in total] == [("third", "too_large")]
    assert len(chunk) * 2 <= MAX_TOTAL_FILE_BYTES

    broken = validate_inputs(
        [_field("report", "file")],
        {"report": {"name": "../", "content_base64": "@@@@"}},
    )
    assert isinstance(broken, list)
    assert broken[0].code == "bad_file"
    assert broken[0].message == "report must be a file"


def test_parse_fields_refuses_sensitive_file_duplicate_and_bad_defaults():
    with pytest.raises(InputSchemaInvalid, match="sensitive inputs cannot have a default"):
        parse_fields(
            [{"name": "token", "type": "string", "sensitive": True, "default": "secret"}],
            where="start",
        )
    with pytest.raises(InputSchemaInvalid, match="file inputs cannot have a default"):
        parse_fields(
            [{"name": "report", "type": "file", "default": {"name": "a.txt", "content_base64": "YQ=="}}],
            where="start",
        )
    with pytest.raises(InputSchemaInvalid, match="name is already used"):
        parse_fields(
            [
                {"name": "region", "type": "string"},
                {"name": "region", "type": "number"},
            ],
            where="start",
        )
    with pytest.raises(InputSchemaInvalid, match="count must be a number"):
        parse_fields([{"name": "count", "type": "number", "default": "nope"}], where="load")

    parsed = parse_fields(
        [
            {"name": "region", "type": "string", "required": True, "default": "eu"},
            {"name": "flag", "type": "boolean", "default": False},
            {"name": "tags", "type": "string[]"},
        ],
        where="start",
    )
    assert parsed[0].default == "eu"
    assert parsed[1].default is False
    assert parsed[2].default is None
    assert parse_fields(None, where="start") == []


def test_schema_error_names_the_node_and_try_uses_only_that_node():
    broken = {
        "nodes": [
            {"id": "start", "operator": "start", "inputs": [{"name": "region", "type": "nope"}]},
        ]
    }
    assert input_schema_error(broken) == "start: type is invalid"
    definition = {
        "nodes": [
            {
                "id": "start",
                "operator": "start",
                "inputs": [{"name": "region", "type": "string", "required": True}],
            },
            {"id": "load", "operator": "bash", "inputs": [{"name": "limit", "type": "number"}]},
        ],
        "variables": [{"name": "env", "value": "prod"}],
    }
    assert input_schema_error(definition) is None
    assert [field.name for field in run_fields(definition, try_node_id=None)] == ["region"]
    assert [field.name for field in run_fields(definition, try_node_id="load")] == ["limit"]
    assert run_fields({"nodes": [{"id": "work", "operator": "bash"}]}, try_node_id=None) == []
    with pytest.raises(InputSchemaInvalid, match="missing: node not found"):
        run_fields(definition, try_node_id="missing")


def test_parse_variables_and_missing_inputs_are_empty():
    assert parse_variables(None) == []
    parsed = parse_variables([{"name": "env", "value": "prod"}])
    assert parsed[0].name == "env"
    assert parsed[0].value == "prod"
    with pytest.raises(InputSchemaInvalid, match="variables: name is already used"):
        parse_variables([{"name": "env", "value": "a"}, {"name": "env", "value": "b"}])
    with pytest.raises(InputSchemaInvalid, match="variables: value must be text"):
        parse_variables([{"name": "env", "value": 1}])
