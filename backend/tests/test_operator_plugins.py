"""Dynamic operator registry, custom plugins, and multi-connection seats."""

from __future__ import annotations

import os
import time
from datetime import datetime

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.database import get_session_factory
from app.models.connection_slot import ConnectionSlot
from app.models.dag_version import OPERATORS
from app.services.connection_gate import GateTarget, order_targets
from app.services.operators.registry import registry
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")


@pytest.fixture()
def plugins(tmp_path, monkeypatch):
    directory = tmp_path / "plugins"
    directory.mkdir()
    monkeypatch.setenv("TASKOPS_PLUGINS_DIR", str(directory))
    get_settings.cache_clear()
    registry.reset()
    try:
        yield directory
    finally:
        registry.reset()
        monkeypatch.delenv("TASKOPS_PLUGINS_DIR", raising=False)
        get_settings.cache_clear()


def _write(directory, name: str, source: str):
    path = directory / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(source, encoding="utf-8")
    return path


def _source(client, pg_target, name: str = "warehouse", **fields: object) -> dict:
    created = client.post(
        "/data-sources",
        json={
            "name": name,
            "jdbc_url": pg_target.jdbc_url,
            "driver": "postgresql",
            "username": pg_target.username,
            "password": pg_target.password,
            **fields,
        },
    )
    assert created.status_code == 201, created.text
    return created.json()


def _dag(client, name: str, nodes: list[dict], **extra: object) -> int:
    created = client.post("/dags", json={"name": name})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    definition = {"nodes": nodes, "edges": [], **extra}
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def _trigger(client, dag_id: int) -> dict:
    triggered = client.post(f"/dags/{dag_id}/trigger", json={})
    assert triggered.status_code == 201, triggered.text
    return triggered.json()


def _catalog(client) -> dict:
    response = client.get("/operators/catalog")
    assert response.status_code == 200, response.text
    return response.json()


def _operator(catalog: dict, operator_id: str) -> dict | None:
    return next(
        (row for row in catalog["operators"] if row["id"] == operator_id),
        None,
    )


CONNECTION_PLUGIN = '''
MANIFEST = {
    "id": "query_source",
    "label": "Query Source",
    "category": "Custom",
    "description": "Runs one SQL statement through the broker.",
    "icon": "Database",
    "params": [
        {
            "name": "source",
            "label": "Source",
            "type": "connection",
            "connection_kind": "data_source",
            "required": True,
        },
        {
            "name": "sql",
            "label": "SQL",
            "type": "text",
            "required": True,
            "templateable": True,
        },
    ],
}


def run(params, ctx):
    from taskops import get_connection, get_context, push_xcom
    rows = get_connection(params["source"]).query(params["sql"])
    assert get_context()["node_id"]
    push_xcom(rows=str(len(rows)))
    return {"rows": len(rows)}
'''


def test_plugin_loads_executes_with_connection_and_template(client, plugins, pg_target):
    _write(plugins, "query_source.py", CONNECTION_PLUGIN)
    source = _source(client, pg_target)

    catalog = _catalog(client)
    plugin = _operator(catalog, "query_source")
    assert plugin is not None
    assert plugin["builtin"] is False
    assert plugin["category"] == "Custom"
    assert [param["name"] for param in plugin["params"]] == ["source", "sql"]
    assert plugin["params"][1]["templateable"] is True
    assert len(catalog["operators"]) == len(OPERATORS) + 1

    dag_id = _dag(
        client,
        "plugin-query",
        [
            {
                "id": "run",
                "display_name": "run",
                "operator": "query_source",
                "config": {"source": "warehouse", "sql": "SELECT {{ var.n }} AS n"},
            }
        ],
        variables=[{"name": "n", "value": "1"}],
    )
    run = _trigger(client, dag_id)
    assert poll_once() == run["id"]
    body = client.get(f"/runs/{run['id']}").json()
    assert body["status"] == "success", body
    attempt = next(row for row in body["attempts"] if row["node_id"] == "run")
    log = client.get(f"/runs/{run['id']}/attempts/{attempt['id']}/log").json()["content"]
    assert "started query_source" in log
    assert 'XCOM {"rows":"1"}' in log
    assert source["name"] in log


def test_mtime_hot_reload_replaces_the_manifest_without_a_restart(client, plugins):
    path = _write(
        plugins,
        "changing.py",
        'MANIFEST = {"id": "plug_one", "label": "One"}\ndef run(params, ctx):\n    print("one")\n',
    )
    assert _operator(_catalog(client), "plug_one") is not None

    _write(
        plugins,
        "changing.py",
        'MANIFEST = {"id": "plug_two", "label": "Two"}\ndef run(params, ctx):\n    print("two")\n# changed\n',
    )
    stamp = time.time_ns() + 10_000_000_000
    os.utime(path, ns=(stamp, stamp))

    catalog = _catalog(client)
    assert _operator(catalog, "plug_two") is not None
    assert _operator(catalog, "plug_one") is None


def test_broken_plugins_are_isolated_and_listed(client, plugins):
    _write(plugins, "good.py", 'MANIFEST = {"id": "good_plugin", "label": "Good"}\ndef run(params, ctx):\n    print("ok")\n')
    _write(plugins, "bad_syntax.py", "def broken(:\n    pass\n")
    _write(plugins, "bad_manifest.py", 'MANIFEST = {"label": "no id"}\n')

    catalog = _catalog(client)
    assert _operator(catalog, "good_plugin") is not None
    files = {row["file"] for row in catalog["errors"]}
    assert {"bad_syntax.py", "bad_manifest.py"} <= files

    admin = client.get("/admin/plugins")
    assert admin.status_code == 200, admin.text
    assert admin.json()["plugins_dir"] == str(plugins)
    assert {row["id"] for row in admin.json()["loaded"]} == {"good_plugin"}
    assert {row["file"] for row in admin.json()["errors"]} >= {
        "bad_syntax.py",
        "bad_manifest.py",
    }


def test_admin_plugins_reports_path_mtime_and_directory_status(
    client, tmp_path, monkeypatch
):
    directory = tmp_path / "plugins"
    directory.mkdir()
    path = _write(
        directory,
        "good.py",
        'MANIFEST = {"id": "good_plugin", "label": "Good"}\n'
        "def run(params, ctx):\n    pass\n",
    )
    monkeypatch.setenv("TASKOPS_PLUGINS_DIR", str(directory))
    get_settings.cache_clear()
    registry.reset()

    try:
        body = client.get("/admin/plugins").json()
        assert body["directory_status"] == "ready"
        row = body["loaded"][0]
        assert row["path"] == str(path.resolve())
        assert isinstance(row["modified_at"], str)
        assert row["modified_at"].endswith("+00:00")

        missing = tmp_path / "missing"
        monkeypatch.setenv("TASKOPS_PLUGINS_DIR", str(missing))
        get_settings.cache_clear()
        registry.reset()
        body = client.get("/admin/plugins").json()
        assert body["directory_status"] == "missing"
        assert body["loaded"] == []

        monkeypatch.delenv("TASKOPS_PLUGINS_DIR")
        get_settings.cache_clear()
        registry.reset()
        body = client.get("/admin/plugins").json()
        assert body["directory_status"] == "unset"
        assert body["plugins_dir"] is None
    finally:
        registry.reset()
        monkeypatch.delenv("TASKOPS_PLUGINS_DIR", raising=False)
        get_settings.cache_clear()


def test_builtin_id_and_duplicate_ids_are_rejected_not_silently_overwritten(client, plugins):
    _write(plugins, "over_bash.py", 'MANIFEST = {"id": "bash", "label": "Not Bash"}\ndef run(params, ctx):\n    pass\n')
    _write(plugins, "dup_a.py", 'MANIFEST = {"id": "dup_op", "label": "A"}\ndef run(params, ctx):\n    pass\n')
    _write(plugins, "dup_b.py", 'MANIFEST = {"id": "dup_op", "label": "B"}\ndef run(params, ctx):\n    pass\n')

    catalog = _catalog(client)
    bash = _operator(catalog, "bash")
    assert bash is not None and bash["builtin"] is True and bash["label"] == "Bash"
    loaded = [row for row in catalog["operators"] if row["id"] == "dup_op"]
    assert len(loaded) == 1
    messages = " ".join(row["error"] for row in catalog["errors"])
    assert "conflicts with a built-in" in messages
    assert "duplicate operator id 'dup_op'" in messages


def test_underscore_helpers_are_ignored_but_importable(client, plugins):
    _write(plugins, "_shared/__init__.py", "")
    _write(plugins, "_shared/helper.py", 'VALUE = "shared-ok"\n')
    _write(
        plugins,
        "uses_shared.py",
        "from _shared.helper import VALUE\n"
        'MANIFEST = {"id": "uses_shared", "label": VALUE}\n'
        "def run(params, ctx):\n    print(VALUE)\n",
    )

    catalog = _catalog(client)
    plugin = _operator(catalog, "uses_shared")
    assert plugin is not None
    assert plugin["label"] == "shared-ok"
    assert all("_shared" not in row["file"] for row in catalog["errors"])


MULTI_PLUGIN = '''
MANIFEST = {
    "id": "two_sources",
    "label": "Two Sources",
    "params": [
        {"name": "source_a", "type": "connection", "connection_kind": "data_source", "required": True},
        {"name": "source_b", "type": "connection", "connection_kind": "data_source", "required": True},
    ],
}


def run(params, ctx):
    from taskops import get_connection
    first = get_connection(params["source_a"]).query("SELECT 1 AS n")
    second = get_connection(params["source_b"]).query("SELECT 2 AS n")
    print("first", len(first), "second", len(second))
'''


def test_multi_connection_seats_are_ordered_and_acquired_together(client, plugins, pg_target):
    _write(plugins, "two_sources.py", MULTI_PLUGIN)
    first = _source(client, pg_target, "warehouse_a")
    second = _source(client, pg_target, "warehouse_b")

    assert order_targets(
        [
            GateTarget("host", 9, "host"),
            GateTarget("data_source", 2, "b"),
            GateTarget("data_source", 2, "b"),
            GateTarget("data_source", 1, "a"),
        ]
    ) == (
        GateTarget("data_source", 1, "a"),
        GateTarget("data_source", 2, "b"),
        GateTarget("host", 9, "host"),
    )

    dag_id = _dag(
        client,
        "plugin-two-sources",
        [
            {
                "id": "run",
                "display_name": "run",
                "operator": "two_sources",
                "config": {"source_a": "warehouse_a", "source_b": "warehouse_b"},
            }
        ],
    )
    run = _trigger(client, dag_id)
    assert poll_once() == run["id"]
    body = client.get(f"/runs/{run['id']}").json()
    assert body["status"] == "success", body
    with get_session_factory()() as session:
        assert session.scalars(select(ConnectionSlot)).all() == []

    refused_a = client.delete(f"/data-sources/{first['id']}")
    assert refused_a.status_code == 409
    assert refused_a.json()["detail"]["tasks"] == [
        {"id": dag_id, "name": "plugin-two-sources"}
    ]
    refused_b = client.delete(f"/data-sources/{second['id']}")
    assert refused_b.status_code == 409


def test_draft_dag_blocks_deleting_a_plugin_connection(client, plugins, pg_target):
    _write(plugins, "two_sources.py", MULTI_PLUGIN)
    source = _source(client, pg_target, "warehouse_draft")
    other = _source(client, pg_target, "warehouse_other")
    dag = client.post("/dags", json={"name": "draft-only"})
    assert dag.status_code == 201, dag.text
    dag_id = dag.json()["id"]
    saved = client.put(
        f"/dags/{dag_id}/draft",
        json={
            "definition": {
                "nodes": [
                    {
                        "id": "run",
                        "display_name": "run",
                        "operator": "two_sources",
                        "config": {
                            "source_a": "warehouse_draft",
                            "source_b": "warehouse_other",
                        },
                    }
                ],
                "edges": [],
            }
        },
    )
    assert saved.status_code == 200, saved.text
    refused = client.delete(f"/data-sources/{source['id']}")
    assert refused.status_code == 409
    assert refused.json()["detail"]["tasks"] == [{"id": dag_id, "name": "draft-only"}]


def test_branch_plugin_selects_a_direct_downstream_node(client, plugins, tmp_path):
    _write(
        plugins,
        "pick_right.py",
        'MANIFEST = {"id": "pick_right", "label": "Pick Right", "kind": "branch"}\n'
        "def run(params, ctx):\n"
        '    return "right"\n',
    )
    left = tmp_path / "left"
    right = tmp_path / "right"
    created = client.post("/dags", json={"name": "plugin-branch"})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    definition = {
        "nodes": [
            {"id": "start", "display_name": "start", "operator": "start", "config": {}},
            {"id": "pick", "display_name": "pick", "operator": "pick_right", "config": {}},
            {
                "id": "left",
                "display_name": "left",
                "operator": "bash",
                "config": {"command": f"echo left > {left}"},
            },
            {
                "id": "right",
                "display_name": "right",
                "operator": "bash",
                "config": {"command": f"echo right > {right}"},
            },
        ],
        "edges": [
            {"source": "start", "target": "pick"},
            {"source": "pick", "target": "left"},
            {"source": "pick", "target": "right"},
        ],
    }
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert published.status_code == 201, published.text

    run = _trigger(client, dag_id)
    assert poll_once() == run["id"]
    body = client.get(f"/runs/{run['id']}").json()
    assert body["status"] == "success", body
    by_node = {row["node_id"]: row for row in body["attempts"]}
    assert by_node["pick"]["status"] == "success"
    assert by_node["right"]["status"] == "success"
    assert by_node["left"]["status"] == "cancelled"
    assert right.exists() is True
    assert left.exists() is False


def test_deleted_plugin_keeps_reads_working_and_fails_execution_clearly(client, plugins):
    _write(
        plugins,
        "gone.py",
        'MANIFEST = {"id": "gone_plugin", "label": "Gone"}\ndef run(params, ctx):\n    print("ran")\n',
    )
    dag_id = _dag(
        client,
        "plugin-gone",
        [
            {
                "id": "run",
                "display_name": "run",
                "operator": "gone_plugin",
                "config": {},
            }
        ],
    )
    first = _trigger(client, dag_id)
    assert poll_once() == first["id"]
    first_body = client.get(f"/runs/{first['id']}").json()
    assert first_body["status"] == "success", first_body
    attempt_id = next(
        row["id"] for row in first_body["attempts"] if row["node_id"] == "run"
    )
    assert client.get(f"/runs/{first['id']}/attempts/{attempt_id}/log").status_code == 200

    os.remove(plugins / "gone.py")
    registry.scan(force=True)

    assert client.get(f"/dags/{dag_id}").status_code == 200
    assert client.get(f"/dags/{dag_id}/versions").status_code == 200
    assert client.get(f"/runs/{first['id']}").status_code == 200
    assert (
        client.get(f"/runs/{first['id']}/attempts/{attempt_id}/log").status_code
        == 200
    )
    assert client.get(f"/node-runs?dag_id={dag_id}").status_code == 200

    second = _trigger(client, dag_id)
    assert poll_once() == second["id"]
    second_body = client.get(f"/runs/{second['id']}").json()
    assert second_body["status"] == "failed", second_body
    attempt = next(row for row in second_body["attempts"] if row["node_id"] == "run")
    log = client.get(
        f"/runs/{second['id']}/attempts/{attempt['id']}/log"
    ).json()["content"]
    assert "operator plugin 'gone_plugin' not found" in log


def test_top_level_taskops_import_is_usable_during_manifest_scan(client, plugins):
    _write(
        plugins,
        "top_import.py",
        "from taskops import get_connection, get_context, get_xcom, push_xcom\n"
        "\n"
        'MANIFEST = {"id": "top_import", "label": "Top Import"}\n'
        "\n"
        "\n"
        "def run(params, ctx):\n"
        '    push_xcom(ok="yes")\n',
    )

    catalog = _catalog(client)
    plugin = _operator(catalog, "top_import")
    assert plugin is not None
    assert catalog["errors"] == []

    dag_id = _dag(
        client,
        "plugin-top-import",
        [
            {
                "id": "run",
                "display_name": "run",
                "operator": "top_import",
                "config": {},
            }
        ],
    )
    run = _trigger(client, dag_id)
    assert poll_once() == run["id"]
    assert client.get(f"/runs/{run['id']}").json()["status"] == "success"


def test_plugin_receives_parent_xcom_and_downstream_ids(client, plugins):
    _write(
        plugins,
        "xcom_reader.py",
        'MANIFEST = {"id": "xcom_reader", "label": "XCom Reader"}\n'
        "\n"
        "\n"
        "def run(params, ctx):\n"
        "    import json, os\n"
        "    from taskops import get_xcom\n"
        "    value = get_xcom('seed', 'v')\n"
        "    downstream = os.environ.get('TASKOPS_DOWNSTREAM_IDS')\n"
        "    print('XCOM_READ ' + json.dumps({'value': value, 'downstream': downstream}))\n"
        "    if value != '41':\n"
        "        raise SystemExit('xcom missing')\n",
    )
    created = client.post("/dags", json={"name": "plugin-xcom"})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    definition = {
        "nodes": [
            {"id": "start", "display_name": "start", "operator": "start", "config": {}},
            {
                "id": "seed",
                "display_name": "seed",
                "operator": "bash",
                "config": {"command": """echo 'XCOM {"v": "41"}'"""},
                "pass_output_to_downstream": True,
            },
            {
                "id": "read",
                "display_name": "read",
                "operator": "xcom_reader",
                "config": {},
            },
        ],
        "edges": [
            {"source": "start", "target": "seed"},
            {"source": "seed", "target": "read"},
        ],
    }
    published = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert published.status_code == 201, published.text

    run = _trigger(client, dag_id)
    assert poll_once() == run["id"]
    body = client.get(f"/runs/{run['id']}").json()
    assert body["status"] == "success", body
    by_node = {row["node_id"]: row for row in body["attempts"]}
    log = client.get(
        f"/runs/{run['id']}/attempts/{by_node['read']['id']}/log"
    ).json()["content"]
    assert '"value": "41"' in log
    assert '"downstream": "[]"' in log


def test_catalog_is_open_to_users_but_admin_plugins_is_admin_only(client, plugins):
    from tests.rbac_helpers import create_local_user, login

    _write(plugins, "good.py", 'MANIFEST = {"id": "good_plugin", "label": "Good"}\ndef run(params, ctx):\n    pass\n')
    assert client.get("/operators/catalog").status_code == 200
    assert client.get("/admin/plugins").status_code == 200
    reloaded = client.post("/admin/plugins/reload")
    assert reloaded.status_code == 200, reloaded.text
    assert {row["id"] for row in reloaded.json()["loaded"]} == {"good_plugin"}

    create_local_user(client, "viewer")
    headers = login(client, "viewer")
    assert client.get("/operators/catalog", headers=headers).status_code == 200
    assert client.get("/admin/plugins", headers=headers).status_code == 403
    assert client.post("/admin/plugins/reload", headers=headers).status_code == 403


def test_plugin_source_is_read_only_and_scoped_to_the_loaded_file(client, plugins):
    source = (
        'MANIFEST = {"id": "view_me", "label": "View me"}\n'
        "def run(params, ctx):\n"
        "    return {'status': 'ok'}\n"
    )
    _write(plugins, "view_me.py", source)

    detail = client.get("/admin/plugins/view_me/source")
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert body["id"] == "view_me"
    assert body["file"] == "view_me.py"
    assert body["path"] == "view_me.py"
    assert body["content"] == source
    assert body["bytes"] == len(source.encode("utf-8"))
    assert "plugins" not in body["path"]
    # A read-only viewer exposes GET only.
    assert client.post("/admin/plugins/view_me/source").status_code == 405


def test_plugin_source_rejects_unknown_ids_and_traversal(client, plugins):
    _write(
        plugins,
        "safe.py",
        'MANIFEST = {"id": "safe_plugin", "label": "Safe"}\ndef run(params, ctx):\n    pass\n',
    )

    assert client.get("/admin/plugins/missing/source").status_code == 404
    for bad_id in (
        "..",
        "../safe",
        "..%2Fsafe",
        "%2E%2E%2Fsafe",
        "safe_plugin%00",
    ):
        response = client.get(f"/admin/plugins/{bad_id}/source")
        assert response.status_code in {404, 422}, (bad_id, response.status_code, response.text)


def test_plugin_source_requires_a_global_admin(client, plugins):
    from tests.rbac_helpers import create_local_user, login

    _write(
        plugins,
        "safe.py",
        'MANIFEST = {"id": "safe_plugin", "label": "Safe"}\ndef run(params, ctx):\n    pass\n',
    )
    create_local_user(client, "plain-viewer")
    headers = login(client, "plain-viewer")
    assert client.get("/admin/plugins/safe_plugin/source", headers=headers).status_code == 403


def test_plugin_source_package_entry_point(client, plugins):
    source = (
        'MANIFEST = {"id": "pkg_view", "label": "Package"}\n'
        "def run(params, ctx):\n"
        "    pass\n"
    )
    _write(plugins, "pkg_view/__init__.py", source)
    body = client.get("/admin/plugins/pkg_view/source").json()
    assert body["file"] == "pkg_view/__init__.py"
    assert body["path"] == "pkg_view/__init__.py"
    assert body["content"] == source


def test_package_plugin_mtime_uses_the_newest_module(client, plugins):
    init = _write(
        plugins,
        "pkg/__init__.py",
        'MANIFEST = {"id": "pkg_plugin", "label": "Package"}\n'
        "def run(params, ctx):\n    pass\n",
    )
    helper = _write(plugins, "pkg/helper.py", "VALUE = 1\n")
    os.utime(init, (1_600_000_000, 1_600_000_000))
    os.utime(helper, (1_700_000_000, 1_700_000_000))

    body = client.get("/admin/plugins").json()
    row = next(item for item in body["loaded"] if item["id"] == "pkg_plugin")
    assert row["file"] == "pkg/__init__.py"
    assert row["path"] == str(init.resolve())
    assert datetime.fromisoformat(row["modified_at"]).timestamp() == pytest.approx(
        1_700_000_000, abs=1
    )


def test_editing_an_underscore_helper_forces_a_rescan(client, plugins):
    _write(plugins, "_shared/__init__.py", "")
    helper = _write(plugins, "_shared/helper.py", 'VALUE = "one"\n')
    _write(
        plugins,
        "uses_helper.py",
        "from _shared.helper import VALUE\n"
        'MANIFEST = {"id": "uses_helper", "label": VALUE}\n'
        "def run(params, ctx):\n    pass\n",
    )
    assert _operator(_catalog(client), "uses_helper")["label"] == "one"

    helper.write_text('VALUE = "two"\n', encoding="utf-8")
    stamp = time.time_ns() + 10_000_000_000
    os.utime(helper, ns=(stamp, stamp))

    assert _operator(_catalog(client), "uses_helper")["label"] == "two"


def test_plugin_dry_run_checks_that_a_connection_exists(client, plugins, pg_target):
    _write(
        plugins,
        "needs_source.py",
        'MANIFEST = {\n'
        '    "id": "needs_source",\n'
        '    "label": "Needs Source",\n'
        '    "params": [\n'
        '        {"name": "source", "type": "connection", "connection_kind": "data_source", "required": True},\n'
        "    ],\n"
        "}\n"
        "def run(params, ctx):\n    pass\n",
    )
    _write(
        plugins,
        "optional_source.py",
        'MANIFEST = {\n'
        '    "id": "optional_source",\n'
        '    "label": "Optional Source",\n'
        '    "params": [\n'
        '        {"name": "source", "type": "connection", "connection_kind": "data_source"},\n'
        "    ],\n"
        "}\n"
        "def run(params, ctx):\n    pass\n",
    )
    created = client.post("/dags", json={"name": "plugin-dry-run"})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]

    def dry(operator: str, config: dict) -> tuple[dict, str]:
        definition = {
            "nodes": [
                {
                    "id": "work",
                    "display_name": "work",
                    "operator": operator,
                    "config": config,
                }
            ],
            "edges": [],
        }
        queued = client.post(f"/dags/{dag_id}/dry-run", json={"definition": definition})
        assert queued.status_code == 201, queued.text
        run_id = queued.json()["id"]
        body = client.get(f"/runs/{run_id}").json()
        attempts = [row for row in body["attempts"] if row["node_id"] == "work"]
        log = client.get(f"/runs/{run_id}/attempts/{attempts[0]['id']}/log").json()["content"]
        return body, log

    body, log = dry("needs_source", {"source": "ghost"})
    assert body["status"] == "failed"
    assert "needs_source: source data source not found" in log

    _source(client, pg_target, "warehouse")
    body, log = dry("needs_source", {"source": "warehouse"})
    assert body["status"] == "success", log

    body, log = dry("optional_source", {})
    assert body["status"] == "success", log
