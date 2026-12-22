"""The built-in operator contract is one definition shared by API and frontend.

``dag_version.OPERATORS`` is the locked execution set, ``catalog.BINDINGS`` maps
each id to its check/run functions, and ``operators.contract`` describes the
parameters. The catalogue endpoint serves that description, and the frontend
fallback is generated from the same snapshot. These tests fail when any of the
four lists drift apart.
"""

from __future__ import annotations

import json
from pathlib import Path

from app.models.dag_version import OPERATORS
from app.services.operators import branch as branch_module
from app.services.operators import file_compress as file_compress_module
from app.services.operators import external_task_sensor as external_module
from app.services.operators import file_import as file_import_module
from app.services.operators import http_sensor as http_sensor_module
from app.services.operators import sql_branch as sql_branch_module
from app.services.operators import short_circuit as short_circuit_module
from app.services.operators import sql_check as sql_check_module
from app.services.operators import sql_execute as sql_execute_module
from app.services.operators import sql_sensor as sql_sensor_module
from app.services.operators import timedelta as timedelta_module
from app.services.operators import trigger_task as trigger_task_module
from app.services.operators.binding import PARAM_TYPES
from app.services.operators.catalog import BINDINGS
from app.services.operators.contract import (
    BUILTIN_KINDS,
    BUILTIN_META,
    BUILTIN_PARAMS,
    CONTRACT_ENUMS,
    contract_snapshot,
)

_ROOT = Path(__file__).resolve().parents[2]
_CONTRACT_FILE = _ROOT / "frontend" / "lib" / "operatorCatalogContract.json"


def _snapshot() -> dict:
    return json.loads(_CONTRACT_FILE.read_text(encoding="utf-8"))


def test_every_list_has_the_same_operators():
    assert set(BUILTIN_PARAMS) == set(OPERATORS)
    assert set(BINDINGS) == set(OPERATORS)
    assert set(BUILTIN_META) == set(OPERATORS)


def test_every_operator_has_a_label_category_and_kind():
    for operator_id in OPERATORS:
        label, category, description = BUILTIN_META[operator_id]
        assert label and category and description, operator_id
        assert BUILTIN_KINDS.get(operator_id, "standard") in {
            "standard",
            "branch",
            "sensor",
        }


def test_params_use_known_types_and_complete_connection_specs():
    for operator_id, params in BUILTIN_PARAMS.items():
        names: set[str] = set()
        for param in params:
            assert param.name not in names, f"duplicate {operator_id}.{param.name}"
            names.add(param.name)
            assert param.type in PARAM_TYPES, f"{operator_id}.{param.name}"
            if param.type == "connection":
                assert param.connection_kind, f"{operator_id}.{param.name}"
                assert param.required, f"{operator_id}.{param.name}"
            else:
                assert param.connection_kind is None, f"{operator_id}.{param.name}"
            if param.type == "select":
                assert param.options, f"{operator_id}.{param.name}"
                assert (
                    param.default is None or param.default in param.options
                ), f"{operator_id}.{param.name}"


def test_branch_and_sensor_kinds_are_explicit():
    assert {key for key, value in BUILTIN_KINDS.items() if value == "branch"} == {
        "branch",
        "python_branch",
        "sql_branch",
        "short_circuit",
    }
    assert {key for key, value in BUILTIN_KINDS.items() if value == "sensor"} == {
        "python_sensor",
        "http_sensor",
        "sftp_sensor",
        "sql_sensor",
        "external_task_sensor",
    }


def test_contract_enums_match_the_operator_check_functions():
    assert set(CONTRACT_ENUMS["branch_ops"]) == set(branch_module.OPS)
    assert set(CONTRACT_ENUMS["wait_modes"]) == set(timedelta_module.WAIT_MODES)
    assert set(CONTRACT_ENUMS["external_match_modes"]) == set(external_module.MATCH_MODES)
    assert set(CONTRACT_ENUMS["external_sensor_states"]) == set(
        external_module.ATTEMPT_STATES
    )
    assert set(CONTRACT_ENUMS["sql_check_modes"]) == set(sql_check_module._CHECK_MODES)
    assert set(CONTRACT_ENUMS["short_circuit_modes"]) == set(short_circuit_module.MODES)
    assert set(CONTRACT_ENUMS["short_circuit_comparators"]) == set(
        short_circuit_module.COMPARATORS
    )
    assert set(short_circuit_module.XCOM_COMPARATORS) <= set(
        CONTRACT_ENUMS["short_circuit_comparators"]
    )
    assert set(short_circuit_module.TEMPLATE_COMPARATORS) <= set(
        CONTRACT_ENUMS["short_circuit_comparators"]
    )
    assert short_circuit_module.SQL_CHECK_MODES == sql_check_module._CHECK_MODES
    assert set(CONTRACT_ENUMS["sql_sensor_conditions"]) == set(
        sql_sensor_module.SUCCESS_CONDITIONS
    )
    assert set(CONTRACT_ENUMS["http_sensor_methods"]) == set(http_sensor_module.METHODS)
    assert set(CONTRACT_ENUMS["http_sensor_check_modes"]) == set(
        http_sensor_module.CHECK_MODES
    )
    assert set(CONTRACT_ENUMS["sql_branch_modes"]) == set(sql_branch_module._MODES)
    assert set(CONTRACT_ENUMS["sql_fetch_modes"]) == set(sql_execute_module._FETCH_MODES)
    assert set(CONTRACT_ENUMS["trigger_on_conflicts"]) == set(
        trigger_task_module.ON_CONFLICT_VALUES
    )
    assert CONTRACT_ENUMS["file_import_formats"] == file_import_module._FILE_FORMATS
    assert CONTRACT_ENUMS["file_import_write_modes"] == file_import_module._WRITE_MODES
    assert CONTRACT_ENUMS["file_compress_actions"] == file_compress_module._ACTIONS
    assert CONTRACT_ENUMS["file_compress_formats"] == file_compress_module._FORMATS


def test_catalog_endpoint_serves_the_contract(client):
    response = client.get("/operators/catalog")
    assert response.status_code == 200, response.text
    body = response.json()
    builtins = {
        entry["id"]: entry for entry in body["operators"] if entry["builtin"]
    }
    expected = {
        operator["id"]: operator for operator in contract_snapshot()["operators"]
    }
    assert set(builtins) == set(expected)
    for operator_id, entry in builtins.items():
        wanted = expected[operator_id]
        assert entry["label"] == wanted["label"]
        assert entry["category"] == wanted["category"]
        assert entry["kind"] == wanted["kind"]
        assert entry["params"] == wanted["params"]
        assert entry["icon"] == ""


def test_committed_frontend_contract_matches_the_backend():
    assert _CONTRACT_FILE.is_file(), "run scripts/export_operator_contract.py"
    assert _snapshot() == contract_snapshot()
    assert _snapshot()["version"] == 1


def test_catalog_does_not_grow_or_drop_builtins(client):
    body = client.get("/operators/catalog").json()
    assert len(body["operators"]) >= len(OPERATORS)
    assert {entry["id"] for entry in body["operators"]} >= set(OPERATORS)
