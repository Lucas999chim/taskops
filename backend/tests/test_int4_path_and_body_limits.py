"""PostgreSQL INT4 bounds for integer path parameters and body ids."""

from __future__ import annotations

import re
import typing
from collections.abc import Iterator

import pytest
from annotated_types import Ge, Le
from pydantic import BaseModel, ValidationError
from pydantic.fields import FieldInfo

from app import schemas
from app.main import app

INT4_MAX = 2_147_483_647
OVER_INT4 = 2_147_483_648
HUGE_INT = 9_999_999_999_999_999_999


def _iter_routes(routes) -> Iterator[object]:
    for route in routes:
        effective = getattr(route, "effective_route_contexts", None)
        if callable(effective):
            yield from effective()
        elif hasattr(route, "dependant"):
            yield route


def _int_path_params(route) -> list:
    params = []
    for param in route.dependant.path_params:
        annotation = param.field_info.annotation
        if annotation is int:
            params.append(param)
    return params


def _bounds(node: object) -> tuple[list[int], list[int]]:
    ge: list[int] = []
    le: list[int] = []
    if isinstance(node, FieldInfo):
        g, low = _bounds(node.metadata)
        ge.extend(g)
        le.extend(low)
        g, low = _bounds(node.annotation)
        ge.extend(g)
        le.extend(low)
        return ge, le
    if typing.get_origin(node) is typing.Annotated:
        g, low = _bounds(typing.get_args(node)[0])
        ge.extend(g)
        le.extend(low)
        for item in node.__metadata__:
            g, low = _bounds(item)
            ge.extend(g)
            le.extend(low)
        return ge, le
    if isinstance(node, (list, tuple)):
        for item in node:
            g, low = _bounds(item)
            ge.extend(g)
            le.extend(low)
        return ge, le
    if isinstance(node, Ge):
        ge.append(node.ge)
    if isinstance(node, Le):
        le.append(node.le)
    for item in typing.get_args(node):
        g, low = _bounds(item)
        ge.extend(g)
        le.extend(low)
    return ge, le


def _has_int(node: object) -> bool:
    if node is int:
        return True
    if isinstance(node, type) and issubclass(node, int):
        return True
    if isinstance(node, FieldInfo):
        return _has_int(node.annotation)
    if typing.get_origin(node) is typing.Annotated:
        return _has_int(typing.get_args(node)[0]) or any(
            _has_int(item) for item in node.__metadata__
        )
    return any(_has_int(item) for item in typing.get_args(node))


def _url(template: str, values: dict[str, str]) -> str:
    return re.sub(
        r"\{([^}:]+)(?::[^}]+)?\}",
        lambda match: values[match.group(1)],
        template,
    )


def test_every_fastapi_integer_path_parameter_has_int4_bounds() -> None:
    int_params: list[tuple[str, str, list[int], list[int]]] = []
    for route in _iter_routes(app.routes):
        for param in _int_path_params(route):
            ge, le = _bounds(param.field_info)
            int_params.append((route.path, param.name, ge, le))

    assert len(int_params) >= 84
    for path, name, ge, le in int_params:
        assert ge == [1], (path, name, "ge", ge, le)
        assert le == [INT4_MAX], (path, name, "le", ge, le)


def test_every_integer_path_parameter_returns_422_above_int4(client) -> None:
    checked = 0
    for route in _iter_routes(app.routes):
        int_params = _int_path_params(route)
        if not int_params:
            continue
        method = sorted(route.methods - {"HEAD", "OPTIONS"})[0]
        for target in int_params:
            for candidate in (OVER_INT4, HUGE_INT):
                values = {
                    param.name: str(candidate) if param.name == target.name else "1"
                    for param in route.dependant.path_params
                }
                url = _url(
                    route.path,
                    {
                        **{
                            param.name: values.get(param.name, "x")
                            for param in route.dependant.path_params
                        }
                    },
                )
                response = client.request(
                    method,
                    url,
                    json={} if method in {"POST", "PUT", "PATCH"} else None,
                )
                assert response.status_code == 422, (
                    method,
                    url,
                    target.name,
                    candidate,
                    response.status_code,
                    response.text,
                )
                errors = response.json()["detail"]
                matching = [
                    error
                    for error in errors
                    if error.get("loc", [None, None])[:2]
                    == ["path", target.name]
                ]
                assert matching, (method, url, target.name, errors)
                assert matching[0]["type"] == "less_than_equal", (
                    method,
                    url,
                    matching,
                )
                checked += 1
    assert checked >= 168


def test_max_int4_path_ids_still_reach_not_found(client) -> None:
    missing = INT4_MAX
    cases = [
        ("PATCH", f"/teams/{missing}", {"json": {"name": "missing-team"}}),
        ("DELETE", f"/audits/{missing}", {}),
        ("DELETE", f"/data-sources/{missing}", {}),
        ("DELETE", f"/dags/{missing}", {}),
        ("GET", f"/dags/{missing}/input-schema", {}),
        ("GET", f"/dags/{missing}", {}),
        ("GET", f"/folders/{missing}/acls", {}),
        ("DELETE", f"/login-whitelist/{missing}", {}),
        ("GET", f"/runs/{missing}", {}),
        ("GET", f"/service-accounts/{missing}", {}),
        ("GET", f"/dags/{missing}/export", {}),
        ("DELETE", f"/local-users/{missing}", {}),
        ("DELETE", f"/variables/{missing}", {}),
        ("GET", f"/roles/{missing}/usage", {}),
    ]
    for method, path, kwargs in cases:
        response = client.request(method, path, **kwargs)
        assert response.status_code == 404, (
            method,
            path,
            response.status_code,
            response.text,
        )


def test_every_pydantic_integer_id_field_has_int4_bounds() -> None:
    found = 0
    for name in dir(schemas):
        model = getattr(schemas, name)
        if not (
            isinstance(model, type)
            and issubclass(model, BaseModel)
            and model is not BaseModel
        ):
            continue
        for field_name, field in model.model_fields.items():
            if not (field_name.endswith("_id") or field_name.endswith("_ids")):
                continue
            if not _has_int(field.annotation):
                continue
            ge, le = _bounds(field)
            assert ge and min(ge) == 1, (name, field_name, "ge", ge, le)
            assert le and max(le) == INT4_MAX, (name, field_name, "le", ge, le)
            found += 1
    assert found >= 30


@pytest.mark.parametrize(
    ("model", "payload"),
    [
        (schemas.DagCreate, {"name": "x", "folder_id": OVER_INT4}),
        (schemas.DagUpdate, {"folder_id": OVER_INT4}),
        (schemas.TaskImportRequest, {"folder_id": OVER_INT4}),
        (schemas.TaskCloneRequest, {"name": "x", "folder_id": OVER_INT4}),
        (schemas.DebugCreate, {"dag_version_id": OVER_INT4}),
        (schemas.TryRunCreate, {"node_id": "n", "dag_version_id": OVER_INT4}),
        (schemas.TriggerCreate, {"dag_version_id": OVER_INT4}),
        (schemas.ServiceAccountCreate, {"name": "sa", "dag_ids": [OVER_INT4]}),
        (schemas.ServiceAccountUpdate, {"dag_ids": [OVER_INT4]}),
        (schemas.ServiceAccountCreate, {"name": "sa", "dag_ids": [0]}),
        (schemas.ServiceAccountUpdate, {"dag_ids": [-1]}),
        (schemas.NodeRunTarget, {"run_id": OVER_INT4, "node_id": "n"}),
        (schemas.NodeRunFilter, {"dag_id": OVER_INT4}),
        (schemas.NodeRunFilter, {"dag_ids": [OVER_INT4]}),
        (schemas.LocalUserCreate, {"username": "u", "password": "secret", "team_ids": [OVER_INT4]}),
        (schemas.DataSourceCreate, {"name": "d", "jdbc_url": "jdbc:postgresql://h/db", "team_id": OVER_INT4}),
        (schemas.DataSourceTest, {"connection_id": OVER_INT4, "jdbc_url": "jdbc:postgresql://h/db"}),
        (schemas.FailureAlertsWrite, {"smtp_connection_id": OVER_INT4}),
    ],
)
def test_pydantic_models_reject_out_of_range_ids(model, payload) -> None:
    with pytest.raises(ValidationError):
        model.model_validate(payload)


def test_endpoint_body_and_nested_alert_config_reject_int4_overflow(client) -> None:
    for path, body in (
        ("/dags", {"name": "bad-folder", "folder_id": OVER_INT4}),
        ("/dags/1/debug", {"dag_version_id": OVER_INT4}),
        ("/dags/1/dry-run", {"dag_version_id": OVER_INT4}),
        ("/dags/1/try-run", {"node_id": "n", "dag_version_id": OVER_INT4}),
        ("/dags/1/trigger", {"dag_version_id": OVER_INT4}),
        ("/service-accounts", {"name": "bad-client", "dag_ids": [OVER_INT4]}),
        ("/local-users", {"username": "bad-user", "password": "secret", "team_ids": [OVER_INT4]}),
        ("/data-sources", {"name": "bad-ds", "jdbc_url": "jdbc:postgresql://h/db", "team_id": OVER_INT4}),
    ):
        response = client.post(path, json=body)
        assert response.status_code == 422, (path, response.status_code, response.text)

    # Nested alert_config values are validated during normalization.
    body = schemas.FailureAlertsWrite.model_validate(
        {"alert_config": {"smtp_connection_id": OVER_INT4}}
    )
    with pytest.raises(ValueError, match="between 1 and"):
        body.normalized()
