from __future__ import annotations

import ast
import re
from pathlib import Path

import pytest

from app.models.dag_version import OPERATORS
from app.services.logs import log_message
from app.services.operators.catalog import BINDINGS
from app.worker import poll_once

pytestmark = pytest.mark.usefixtures("sequential_executor_for_legacy_tests")

_OPERATORS_DIR = Path(__file__).resolve().parents[1] / "app" / "services" / "operators"
_BANNED = (
    "app.services.secrets",
    "app.services.http_call",
    "app.services.sftp_session",
    "app.services.smtp_session",
    "httpx",
    "smtplib",
)
_EXPAND = {
    "bash": ((("command",), "command"),),
    "ssh": ((("command",), "command"),),
    "python": (
        (("code",), "code"),
        (("script",), "plain"),
        (("args", "*"), "plain"),
    ),
    "python_branch": (
        (("code",), "code"),
        (("script",), "plain"),
        (("args", "*"), "plain"),
    ),
    "python_sensor": ((("code",), "code"),),
    "sql_execute": ((("sql",), "sql"),),
    "sql_check": ((("sql",), "sql"),),
    "sql_branch": ((("sql",), "sql"),),
    "timedelta": (
        (("target_time",), "plain"),
        (("timezone",), "plain"),
    ),
    "branch": (),
    "short_circuit": (
        (("template",), "plain"),
        (("value",), "plain"),
        (("sql",), "sql"),
    ),
    "empty": (),
    "sql_export": (
        (("sql",), "sql"),
        (("filename",), "plain"),
        (("filename_prefix",), "plain"),
        (("sheets", "*", "sql"), "sql"),
        (("sheets", "*", "name"), "plain"),
    ),
    "file_import": ((("source_path",), "plain"),),
    "file_compress": (
        (("source_paths",), "plain"),
        (("source_paths", "*"), "plain"),
        (("output_path",), "plain"),
    ),
    "http": (
        (("path",), "plain"),
        (("headers", "*", "name"), "plain"),
        (("headers", "*", "value"), "plain"),
        (("body",), "plain"),
        (("body_file",), "plain"),
    ),
    "http_sensor": (
        (("path",), "plain"),
        (("headers",), "plain"),
        (("headers", "**"), "plain"),
        (("body",), "plain"),
        (("body", "**"), "plain"),
        (("expected_value",), "plain"),
        (("expected_value", "**"), "plain"),
    ),
    "sftp": (
        (("local_path",), "plain"),
        (("remote_path",), "plain"),
    ),
    "sftp_sensor": (
        (("remote_path",), "plain"),
        (("match_pattern",), "plain"),
    ),
    "sql_sensor": ((("sql",), "sql"),),
    "external_task_sensor": ((("external_run_id",), "plain"),),
    "trigger_task": (
        (("inputs",), "plain"),
        (("inputs", "**"), "plain"),
    ),
    "send_email": (
        (("to",), "plain"),
        (("cc",), "plain"),
        (("bcc",), "plain"),
        (("subject",), "plain"),
        (("body_html",), "plain"),
        (("attachments",), "plain"),
    ),
}


def _version(client, name: str, definition: dict) -> int:
    created = client.post("/dags", json={"name": name})
    assert created.status_code == 201, created.text
    dag_id = created.json()["id"]
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert version.status_code == 201, version.text
    return dag_id


def test_bindings_match_the_model_operators():
    assert set(BINDINGS) == set(OPERATORS)
    assert set(_EXPAND) == set(BINDINGS)
    for operator, sites in _EXPAND.items():
        assert tuple((site.path, site.quote) for site in BINDINGS[operator].expand) == sites


def test_frontend_operators_match_the_backend_set():
    text = (Path(__file__).resolve().parents[2] / "frontend" / "lib" / "dagDefinition.ts").read_text(
        encoding="utf-8"
    )
    match = re.search(r"export const OPERATORS = \[([^\]]+)\]", text)
    assert match is not None
    found = re.findall(r'"([A-Za-z0-9_]+)"', match.group(1))
    assert set(found) == set(OPERATORS)


def test_unknown_operator_fails_without_opening_sql(client, tmp_path):
    from app.database import get_session_factory
    from app.models.dag import Dag
    from app.models.dag_version import DagVersion

    database = tmp_path / "warehouse.db"
    marker = tmp_path / "should-not-exist"
    created = client.post(
        "/data-sources",
        json={
            "name": "warehouse",
            "jdbc_url": "jdbc:postgresql://127.0.0.1:5432/orchestrator",
            "password": "s3cret-db-pass",
        },
    )
    assert created.status_code == 201, created.text
    definition = {
        "nodes": [
            {
                "id": "wait",
                "display_name": "wait",
                "operator": "not_sql",
                "config": {
                    "data_source": "warehouse",
                    "sql": "CREATE TABLE leaked(n integer); INSERT INTO leaked(n) VALUES (1);",
                },
            },
            {
                "id": "later",
                "display_name": "later",
                "operator": "bash",
                "config": {"command": f"echo ran > {marker}"},
            },
        ],
        "edges": [{"source": "wait", "target": "later"}],
    }
    dag_created = client.post("/dags", json={"name": "not-sql"})
    assert dag_created.status_code == 201, dag_created.text
    dag_id = dag_created.json()["id"]
    refused = client.post(f"/dags/{dag_id}/versions", json={"definition": definition})
    assert refused.status_code == 422, refused.text
    assert "unknown operator: not_sql" in refused.json()["detail"]
    with get_session_factory()() as session:
        version = DagVersion(
            dag_id=dag_id,
            version=1,
            definition=definition,
            published=True,
            archived=False,
        )
        session.add(version)
        session.flush()
        dag = session.get(Dag, dag_id)
        dag.active_version_id = version.id
        session.commit()
    run_id = client.post(f"/dags/{dag_id}/trigger", json={"triggered_by": "ada"}).json()["id"]
    assert poll_once() == run_id
    body = client.get(f"/runs/{run_id}").json()
    assert body["status"] == "failed"
    by_node = {row["node_id"]: row for row in body["attempts"]}
    assert by_node["wait"]["status"] == "failed"
    assert by_node["later"]["status"] == "cancelled"
    assert marker.exists() is False
    assert database.exists() is False
    log = client.get(f"/runs/{run_id}/attempts/{by_node['wait']['id']}/log").json()["content"]
    messages = [log_message(line) for line in log.splitlines()]
    assert "started not_sql" in messages
    assert "not_sql failed: operator plugin 'not_sql' not found" in messages
    assert "started sql_execute" not in messages
    assert "s3cret-db-pass" not in log


def test_operator_modules_do_not_import_secret_or_transport_modules():
    offenders: list[str] = []
    for path in sorted(_OPERATORS_DIR.glob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            names: list[str] = []
            if isinstance(node, ast.Import):
                names.extend(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
                names.append(node.module)
            for name in names:
                for banned in _BANNED:
                    if name == banned or name.startswith(banned + "."):
                        offenders.append(f"{path.name} imports {name}")
    assert offenders == []
