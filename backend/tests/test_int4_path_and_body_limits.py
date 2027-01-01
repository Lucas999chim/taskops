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
    if node is bool:
        return False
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


def _iter_query_params(dependant) -> Iterator[object]:
    yield from dependant.query_params
    for child in dependant.dependencies:
        yield from _iter_query_params(child)


TARGET_INT4_QUERY_PARAMS = {
    ("/audits", "offset"),
    ("/runs", "offset"),
    ("/node-runs", "offset"),
    ("/dags/{dag_id}/runs", "offset"),
    ("/dags/{dag_id}/debug-runs", "offset"),
    ("/dags/{dag_id}/dry-runs", "offset"),
    ("/dashboard/summary", "folder_id"),
    ("/dags/{dag_id}/export", "version_id"),
    ("/dags/{dag_id}/input-schema", "dag_version_id"),
}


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
    for nested in (
        {"smtp_connection_id": OVER_INT4},
        {"alert_smtp_connection_id": OVER_INT4},
        {"http_connection_id": OVER_INT4},
        {"alert_http_connection_id": OVER_INT4},
        {"sla_seconds": OVER_INT4},
        {"sla_seconds": HUGE_INT},
        {"sla_seconds": 0},
        {"sla_seconds": -1},
    ):
        body = schemas.FailureAlertsWrite.model_validate({"alert_config": nested})
        with pytest.raises(ValueError):
            body.normalized()


def test_every_fastapi_integer_query_parameter_has_int4_bounds() -> None:
    int_params: list[tuple[str, str, list[int], list[int]]] = []
    for route in _iter_routes(app.routes):
        for param in _iter_query_params(route.dependant):
            if not _has_int(param.field_info.annotation):
                continue
            ge, le = _bounds(param.field_info)
            int_params.append((route.path, param.name, ge, le))

    found = {(path, name) for path, name, _ge, _le in int_params}
    assert TARGET_INT4_QUERY_PARAMS <= found
    assert len(int_params) >= 16
    for path, name, ge, le in int_params:
        assert le, (path, name, "missing le", ge, le)
        assert all(bound <= INT4_MAX for bound in le), (path, name, "le", ge, le)


def test_every_pydantic_integer_field_has_explicit_int4_bound() -> None:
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
            if not _has_int(field.annotation):
                continue
            ge, le = _bounds(field)
            assert le, (name, field_name, "missing le", ge, le)
            assert all(bound <= INT4_MAX for bound in le), (
                name,
                field_name,
                "le",
                ge,
                le,
            )
            found += 1
    assert found >= 50


@pytest.mark.parametrize("candidate", [OVER_INT4, HUGE_INT, -1])
def test_integer_query_parameters_reject_out_of_range_values(client, candidate) -> None:
    created = client.post("/dags", json={"name": "int4-query-dag", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    urls = [
        f"/audits?offset={candidate}",
        f"/runs?offset={candidate}",
        f"/node-runs?offset={candidate}",
        f"/dags/{dag_id}/runs?offset={candidate}",
        f"/dags/{dag_id}/debug-runs?offset={candidate}",
        f"/dags/{dag_id}/dry-runs?offset={candidate}",
        f"/dashboard/summary?range=24h&folder_id={candidate}",
        f"/dags/{dag_id}/export?source=version&version_id={candidate}",
        f"/dags/{dag_id}/input-schema?dag_version_id={candidate}",
    ]
    for url in urls:
        response = client.get(url)
        assert response.status_code == 422, (url, response.status_code, response.text)
    if candidate > 0:
        # The log byte offset keeps its existing negative-offset 400 contract.
        log = client.get(f"/runs/1/attempts/1/log?offset={candidate}")
        assert log.status_code == 422, (log.status_code, log.text)


def test_integer_query_parameters_accept_int4_max(client) -> None:
    created = client.post("/dags", json={"name": "int4-query-valid", "concurrency": 1})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    for url in (
        f"/audits?offset={INT4_MAX}",
        f"/runs?offset={INT4_MAX}",
        f"/node-runs?offset={INT4_MAX}",
        f"/dags/{dag_id}/runs?offset={INT4_MAX}",
        f"/dags/{dag_id}/debug-runs?offset={INT4_MAX}",
        f"/dags/{dag_id}/dry-runs?offset={INT4_MAX}",
    ):
        response = client.get(url)
        assert response.status_code == 200, (url, response.status_code, response.text)
        assert response.json()["items"] == []

    dashboard = client.get(f"/dashboard/summary?range=30d&folder_id={INT4_MAX}")
    assert dashboard.status_code == 200, dashboard.text
    export = client.get(
        f"/dags/{dag_id}/export?source=version&version_id={INT4_MAX}"
    )
    assert export.status_code == 404, export.text
    input_schema = client.get(
        f"/dags/{dag_id}/input-schema?dag_version_id={INT4_MAX}"
    )
    assert input_schema.status_code == 404, input_schema.text
    assert client.get("/runs?limit=201").status_code == 422


@pytest.mark.parametrize(
    ("model", "base", "field", "valid"),
    [
        (schemas.DagCreate, {"name": "x"}, "concurrency", 4),
        (schemas.DagUpdate, {}, "concurrency", 4),
        (
            schemas.DataSourceCreate,
            {"name": "x", "jdbc_url": "jdbc:postgresql://h/db"},
            "max_concurrency",
            2,
        ),
        (schemas.DataSourceUpdate, {}, "max_concurrency", 2),
        (
            schemas.HostCreate,
            {"name": "x", "hostname": "127.0.0.1"},
            "max_concurrency",
            2,
        ),
        (schemas.HostUpdate, {}, "max_concurrency", 2),
        (
            schemas.HttpConnectionCreate,
            {"name": "x", "base_url": "https://example.com"},
            "max_concurrency",
            2,
        ),
        (schemas.HttpConnectionUpdate, {}, "max_concurrency", 2),
        (
            schemas.SmtpConnectionCreate,
            {"name": "x", "host": "127.0.0.1", "from_address": "ops@example.com"},
            "max_concurrency",
            2,
        ),
        (schemas.SmtpConnectionUpdate, {}, "max_concurrency", 2),
        (schemas.FailureAlertsWrite, {}, "sla_seconds", 60),
        (schemas.PythonSyntaxHint, {"message": "x"}, "line", 1),
    ],
)
def test_pydantic_non_id_integer_fields_reject_out_of_range(
    model, base, field, valid
) -> None:
    parsed = model.model_validate({**base, field: valid})
    assert getattr(parsed, field) == valid
    for candidate in (0, -1, OVER_INT4, HUGE_INT):
        with pytest.raises(ValidationError):
            model.model_validate({**base, field: candidate})


def test_dag_concurrency_http_bounds(client) -> None:
    for candidate in (0, -1, OVER_INT4, HUGE_INT):
        rejected = client.post(
            "/dags",
            json={"name": f"bad-concurrency-{candidate}", "concurrency": candidate},
        )
        assert rejected.status_code == 422, (
            candidate,
            rejected.status_code,
            rejected.text,
        )
    for candidate in (1, 4, 100):
        created = client.post(
            "/dags", json={"name": f"good-concurrency-{candidate}", "concurrency": candidate}
        )
        assert created.status_code == 201, (candidate, created.text)
        assert created.json()["concurrency"] == candidate
        dag_id = created.json()["id"]
        for bad in (0, -1, OVER_INT4, HUGE_INT):
            rejected = client.patch(
                f"/dags/{dag_id}", json={"concurrency": bad}
            )
            assert rejected.status_code == 422, (
                bad,
                rejected.status_code,
                rejected.text,
            )
        patched = client.patch(f"/dags/{dag_id}", json={"concurrency": 2})
        assert patched.status_code == 200, patched.text
        assert patched.json()["concurrency"] == 2


@pytest.mark.parametrize(
    ("path", "base"),
    [
        (
            "data-sources",
            {
                "name": "ds",
                "jdbc_url": "jdbc:postgresql://127.0.0.1:5432/app",
            },
        ),
        ("hosts", {"name": "host", "hostname": "127.0.0.1"}),
        ("http-connections", {"name": "http", "base_url": "https://example.com"}),
        (
            "smtp-connections",
            {"name": "smtp", "host": "127.0.0.1", "from_address": "ops@example.com"},
        ),
    ],
)
def test_connection_max_concurrency_http_bounds(client, path, base) -> None:
    for candidate in (0, -1, OVER_INT4, HUGE_INT):
        rejected = client.post(
            f"/{path}",
            json={
                **base,
                "name": f"bad-{base['name']}-{candidate}",
                "max_concurrency": candidate,
            },
        )
        assert rejected.status_code == 422, (
            path,
            candidate,
            rejected.status_code,
            rejected.text,
        )
    created = client.post(
        f"/{path}",
        json={**base, "name": f"valid-{base['name']}", "max_concurrency": 4},
    )
    assert created.status_code == 201, (path, created.text)
    resource_id = created.json()["id"]
    for candidate in (0, -1, OVER_INT4, HUGE_INT):
        rejected = client.patch(
            f"/{path}/{resource_id}", json={"max_concurrency": candidate}
        )
        assert rejected.status_code == 422, (
            path,
            candidate,
            rejected.status_code,
            rejected.text,
        )
    patched = client.patch(f"/{path}/{resource_id}", json={"max_concurrency": 2})
    assert patched.status_code == 200, (path, patched.text)
    assert patched.json()["max_concurrency"] == 2


def test_failure_alert_int4_http_bounds(client) -> None:
    created = client.post(
        "/dags", json={"name": "alert-int4-bounds", "concurrency": 1}
    )
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    bodies = [
        {"sla_seconds": OVER_INT4},
        {"sla_seconds": HUGE_INT},
        {"sla_seconds": 0},
        {"sla_seconds": -1},
        {"smtp_connection_id": OVER_INT4},
        {"alert_smtp_connection_id": OVER_INT4},
        {"alert_http_connection_id": OVER_INT4},
        {"alert_config": {"sla_seconds": OVER_INT4}},
        {"alert_config": {"sla_seconds": HUGE_INT}},
        {"alert_config": {"sla_seconds": 0}},
        {"alert_config": {"sla_seconds": -1}},
        {"alert_config": {"sla_seconds": 604801}},
        {"alert_config": {"smtp_connection_id": OVER_INT4}},
        {"alert_config": {"alert_smtp_connection_id": OVER_INT4}},
        {"alert_config": {"http_connection_id": OVER_INT4}},
        {"alert_config": {"alert_http_connection_id": OVER_INT4}},
    ]
    for body in bodies:
        put = client.put(f"/dags/{dag_id}/failure-alerts", json=body)
        assert put.status_code == 422, (body, put.status_code, put.text)
        test = client.post(f"/dags/{dag_id}/failure-alerts/test", json=body)
        assert test.status_code == 422, (body, test.status_code, test.text)


def test_dag_id_query_filters_reject_int4_overflow_with_422(client) -> None:
    cases = [
        f"/runs?dag_id={OVER_INT4}",
        f"/runs?task={HUGE_INT}",
        f"/node-runs?dag_id={OVER_INT4}",
        f"/node-runs?task={HUGE_INT}",
        f"/runs?dag_id=1,{OVER_INT4}",
        f"/node-runs?dag_id=1,{OVER_INT4}",
        "/runs?dag_id=0",
        "/runs?dag_id=-1",
        "/node-runs?dag_id=0",
        "/node-runs?dag_id=-1",
    ]
    for url in cases:
        response = client.get(url)
        assert response.status_code == 422, (url, response.status_code, response.text)


def test_dag_id_query_filters_accept_int4_max(client) -> None:
    for url in (f"/runs?dag_id={INT4_MAX}", f"/node-runs?dag_id={INT4_MAX}"):
        response = client.get(url)
        assert response.status_code == 200, (url, response.status_code, response.text)
        assert response.json()["items"] == []


def test_import_task_concurrency_http_int4_bounds(client) -> None:
    created = client.post("/dags", json={"name": "import-int4-source", "concurrency": 1})
    assert created.status_code == 201, created.text
    source_id = created.json()["id"]
    published = client.post(
        f"/dags/{source_id}/versions",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "write",
                        "display_name": "Write",
                        "operator": "bash",
                        "config": {"command": "echo ok"},
                    }
                ],
                "edges": [],
            }
        },
    )
    assert published.status_code == 201, published.text
    exported = client.get(f"/dags/{source_id}/export")
    assert exported.status_code == 200, exported.text
    document = exported.json()

    for index, candidate in enumerate((OVER_INT4, HUGE_INT, 0, -1)):
        bad_document = {
            **document,
            "task": {**document["task"], "concurrency": candidate},
        }
        for dry_run in (True, False):
            response = client.post(
                "/dags/import",
                json={
                    "document": bad_document,
                    "name": f"bad-import-concurrency-{index}-{dry_run}",
                    "dry_run": dry_run,
                },
            )
            assert response.status_code == 422, (
                candidate,
                dry_run,
                response.status_code,
                response.text,
            )

    valid_document = {
        **document,
        "task": {**document["task"], "concurrency": 2},
    }
    preview = client.post(
        "/dags/import",
        json={
            "document": valid_document,
            "name": "good-import-concurrency-preview",
            "dry_run": True,
        },
    )
    assert preview.status_code == 200, preview.text
    commit = client.post(
        "/dags/import",
        json={
            "document": valid_document,
            "name": "good-import-concurrency-commit",
            "dry_run": False,
        },
    )
    assert commit.status_code == 201, commit.text
    assert commit.json()["id"]
    saved = client.get(f"/dags/{commit.json()['id']}")
    assert saved.status_code == 200, saved.text
    assert saved.json()["concurrency"] == 2
