"""Validation tests for the optional demo-db sandbox and SQL demo export JSON."""

from __future__ import annotations

import json
import re
import uuid
from pathlib import Path

from sqlalchemy import text

from app.database import get_session_factory
from app.models.data_source import DataSource

REPO_ROOT = Path(__file__).resolve().parents[2]
DEMO_DB_DIR = REPO_ROOT / "examples" / "demo-db"
INIT_SQL_PATH = DEMO_DB_DIR / "init.sql"
DEMO_JSON_PATH = DEMO_DB_DIR / "sql-operators-demo.taskops.json"
COMPOSE_PATH = REPO_ROOT / "docker-compose.yml"

EXPECTED_SQL_OPERATORS = {
    "sql_execute",
    "sql_check",
    "sql_branch",
    "sql_export",
    "file_import",
    "sql_sensor",
}


def test_demo_sql_json_parses_via_real_task_import_validator(client) -> None:
    document = json.loads(DEMO_JSON_PATH.read_text(encoding="utf-8"))
    operators = {node["operator"] for node in document["definition"]["nodes"]}
    assert EXPECTED_SQL_OPERATORS.issubset(operators)

    missing_res = client.post("/dags/import", json={"document": document})
    assert missing_res.status_code in (200, 201), missing_res.text
    missing_body = missing_res.json()
    missing_conns = (missing_body.get("warnings") or {}).get("missing_connections", [])
    assert len(missing_conns) == 6
    assert {item["name"] for item in missing_conns} == {"demo-postgres"}

    with get_session_factory()() as session:
        ds = DataSource(
            name="demo-postgres",
            driver="postgresql",
            jdbc_url="jdbc:postgresql://demo-db:5432/taskops_demo",
            username="demo_user",
        )
        session.add(ds)
        session.commit()

    bound_res = client.post(
        "/dags/import",
        json={"document": document, "name": "Demo SQL Bound"},
    )
    assert bound_res.status_code in (200, 201), bound_res.text
    bound_body = bound_res.json()
    assert bound_body["matched_connections"] == 6
    assert (bound_body.get("warnings") or {}).get("missing_connections", []) == []


def test_compose_declares_opt_in_demo_db_profile() -> None:
    compose_text = COMPOSE_PATH.read_text(encoding="utf-8")
    assert "demo-db:" in compose_text
    assert 'profiles: ["demo-db"]' in compose_text
    assert "./examples/demo-db/init.sql:/docker-entrypoint-initdb.d/01-init.sql:ro" in compose_text
    assert re.search(r"postgres:16(?:\.\d+)?-alpine", compose_text)


def test_init_sql_applies_cleanly_on_postgres_16(client) -> None:
    schema = f"demo_check_{uuid.uuid4().hex[:10]}"
    init_sql = INIT_SQL_PATH.read_text(encoding="utf-8")
    with get_session_factory()() as session:
        session.execute(text(f'CREATE SCHEMA "{schema}"'))
        try:
            session.execute(text(f'SET LOCAL search_path TO "{schema}"'))
            for statement in init_sql.split(";"):
                cleaned = statement.strip()
                if cleaned:
                    session.execute(text(cleaned))
            # Re-running init.sql stays idempotent.
            for statement in init_sql.split(";"):
                cleaned = statement.strip()
                if cleaned:
                    session.execute(text(cleaned))
            count = session.execute(text("SELECT COUNT(*) FROM demo_orders")).scalar_one()
            paid_count = session.execute(
                text("SELECT COUNT(*) FROM demo_orders WHERE status = 'paid'")
            ).scalar_one()
            assert count == 8
            assert paid_count == 6
            assert (
                session.execute(text("SELECT COUNT(*) FROM demo_daily_summary")).scalar_one()
                == 0
            )
            assert (
                session.execute(text("SELECT COUNT(*) FROM demo_import_staging")).scalar_one()
                == 0
            )
        finally:
            session.rollback()
            session.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
            session.commit()
