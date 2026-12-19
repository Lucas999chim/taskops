"""Prometheus ``GET /metrics``: auth matrix, exposition format, live counts."""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

from sqlalchemy import select

from app.config import Settings, get_settings
from app.database import get_session_factory
from app.models.attempt import Attempt, AttemptStatus
from app.models.run import Run, RunStatus
from app.models.worker_heartbeat import WorkerHeartbeat
from app.services.heartbeat import record_worker_heartbeat
from tests.rbac_helpers import create_local_user, login

METRICS_TOKEN = "metrics-scrape-token-7f3c9a2e5b1d"
PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8"
REPO_ROOT = Path(__file__).resolve().parents[2]

_SAMPLE_RE = re.compile(
    r"^([a-zA-Z_:][a-zA-Z0-9_:]*)"
    r'(?:\{([a-zA-Z_][a-zA-Z0-9_]*="[^"\\\n]*"'
    r'(?:,[a-zA-Z_][a-zA-Z0-9_]*="[^"\\\n]*")*)\})?'
    r" (\S+)$"
)
_LABEL_RE = re.compile(r'([a-zA-Z_][a-zA-Z0-9_]*)="([^"\\\n]*)"')

_GRAPH = {
    "nodes": [
        {
            "id": "n",
            "display_name": "n",
            "operator": "bash",
            "config": {"command": "true"},
        }
    ],
    "edges": [],
}


def parse_exposition(text: str) -> tuple[dict[str, str], dict[tuple[str, tuple], float]]:
    """Strictly parse Prometheus text exposition 0.0.4 and return types/samples."""
    assert text.endswith("\n"), "exposition must end with a newline"
    types: dict[str, str] = {}
    helps: dict[str, str] = {}
    samples: dict[tuple[str, tuple[tuple[str, str], ...]], float] = {}
    for line in text.splitlines():
        if line.startswith("# HELP "):
            name, _, help_text = line[len("# HELP "):].partition(" ")
            assert name and help_text, line
            assert name not in helps, f"duplicate HELP for {name}"
            helps[name] = help_text
            continue
        if line.startswith("# TYPE "):
            name, _, kind = line[len("# TYPE "):].partition(" ")
            assert name and kind in {"counter", "gauge", "histogram", "summary", "untyped"}, line
            assert name not in types, f"duplicate TYPE for {name}"
            types[name] = kind
            continue
        assert line and not line.startswith("#"), f"unexpected line: {line!r}"
        match = _SAMPLE_RE.match(line)
        assert match, f"malformed sample line: {line!r}"
        name, raw_labels, raw_value = match.groups()
        labels: tuple[tuple[str, str], ...] = ()
        if raw_labels:
            pairs = _LABEL_RE.findall(raw_labels)
            assert len(set(key for key, _ in pairs)) == len(pairs), line
            labels = tuple(pairs)
        value = float(raw_value)
        assert value == value, f"NaN value in {line!r}"
        key = (name, labels)
        assert key not in samples, f"duplicate sample {key}"
        samples[key] = value
    assert types, "exposition contains no metric families"
    sample_families = {name for name, _labels in samples}
    for name in sample_families:
        assert name in helps, f"missing HELP for {name}"
        assert name in types, f"missing TYPE for {name}"
    assert set(types) == sample_families, "TYPE declared for a family without samples"
    assert set(helps) == sample_families, "HELP declared for a family without samples"
    return types, samples


def metric(
    samples: dict[tuple[str, tuple[tuple[str, str], ...]], float],
    name: str,
    **labels: str,
) -> float:
    return samples[(name, tuple(sorted(labels.items())))]


def _bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _set_metrics_token(monkeypatch, value: str) -> None:
    monkeypatch.setenv("METRICS_AUTH_TOKEN", value)
    get_settings.cache_clear()


def _dag_and_version(client, name: str = "metrics-task") -> tuple[int, int]:
    created = client.post("/dags", json={"name": name, "concurrency": 4})
    assert created.status_code == 201, created.text
    dag_id = int(created.json()["id"])
    version = client.post(f"/dags/{dag_id}/versions", json={"definition": _GRAPH})
    assert version.status_code == 201, version.text
    return dag_id, int(version.json()["id"])


def test_anonymous_and_non_bearer_requests_return_401(client, monkeypatch) -> None:
    client.headers.pop("Authorization", None)
    response = client.get("/metrics")
    assert response.status_code == 401, response.text
    assert response.json()["detail"] == "not authenticated"
    assert response.headers["www-authenticate"] == "Bearer"

    _set_metrics_token(monkeypatch, METRICS_TOKEN)
    # No header, wrong scheme, raw token without Bearer, and a near-miss token.
    for headers in (
        {},
        {"Authorization": METRICS_TOKEN},
        {"Authorization": f"Basic {METRICS_TOKEN}"},
        {"Authorization": "Bearer "},
        {"Authorization": f"Bearer {METRICS_TOKEN}x"},
        {"Authorization": f"Bearer {METRICS_TOKEN[:-1]}"},
        {"Authorization": "Bearer not-a-real-token"},
    ):
        denied = client.get("/metrics", headers=headers)
        assert denied.status_code == 401, (headers, denied.status_code, denied.text)
        assert denied.json()["detail"] == "not authenticated"

    # A configured empty token never authenticates anything.
    _set_metrics_token(monkeypatch, "")
    assert client.get("/metrics", headers=_bearer("")).status_code == 401


def test_static_metrics_token_returns_valid_prometheus_exposition(client, monkeypatch) -> None:
    _set_metrics_token(monkeypatch, METRICS_TOKEN)
    response = client.get("/metrics", headers=_bearer(METRICS_TOKEN))
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == PROMETHEUS_CONTENT_TYPE
    assert response.headers["cache-control"] == "no-store"

    types, samples = parse_exposition(response.text)
    assert types == {
        "taskops_db_up": "gauge",
        "taskops_workers_online": "gauge",
        "taskops_runs_active": "gauge",
        "taskops_runs_total": "gauge",
        "taskops_attempts_rescheduled": "gauge",
    }
    assert metric(samples, "taskops_db_up") == 1
    assert metric(samples, "taskops_workers_online") == 0
    assert metric(samples, "taskops_runs_active", status="queued") == 0
    assert metric(samples, "taskops_runs_active", status="running") == 0
    assert metric(samples, "taskops_runs_total", status="success") == 0
    assert metric(samples, "taskops_runs_total", status="failed") == 0
    assert metric(samples, "taskops_runs_total", status="cancelled") == 0
    assert metric(samples, "taskops_attempts_rescheduled") == 0
    assert "# HELP taskops_db_up " in response.text
    assert "# TYPE taskops_runs_active gauge" in response.text


def test_global_admin_session_is_allowed_with_and_without_static_token(
    client, monkeypatch
) -> None:
    # The client fixture already carries a Global Admin session token.
    without_static = client.get("/metrics")
    assert without_static.status_code == 200, without_static.text
    parse_exposition(without_static.text)

    _set_metrics_token(monkeypatch, METRICS_TOKEN)
    with_static = client.get("/metrics")
    assert with_static.status_code == 200, with_static.text
    parse_exposition(with_static.text)


def test_non_admin_user_is_forbidden_even_when_static_token_is_configured(
    client, monkeypatch
) -> None:
    create_local_user(client, "metrics-user")
    user_headers = login(client, "metrics-user")
    for configured in ("", METRICS_TOKEN):
        _set_metrics_token(monkeypatch, configured)
        response = client.get("/metrics", headers=user_headers)
        assert response.status_code == 403, (configured, response.text)
        assert response.json()["detail"] == "forbidden"
        assert "taskops_" not in response.text


def test_service_account_token_is_allowed_until_disabled_or_revoked(client) -> None:
    created = client.post("/service-accounts", json={"name": "prometheus", "dag_ids": []})
    assert created.status_code == 201, created.text
    account = created.json()
    exchanged = client.post(
        "/auth/token",
        json={
            "client_id": account["client_id"],
            "client_secret": account["client_secret"],
        },
    )
    assert exchanged.status_code == 200, exchanged.text
    token_headers = _bearer(exchanged.json()["access_token"])

    allowed = client.get("/metrics", headers=token_headers)
    assert allowed.status_code == 200, allowed.text
    parse_exposition(allowed.text)

    disabled = client.patch(
        f"/service-accounts/{account['id']}", json={"enabled": False}
    )
    assert disabled.status_code == 200, disabled.text
    refused = client.get("/metrics", headers=token_headers)
    assert refused.status_code == 401, refused.text
    assert refused.json()["detail"] == "not authenticated"

    reenabled = client.patch(
        f"/service-accounts/{account['id']}", json={"enabled": True}
    )
    assert reenabled.status_code == 200, reenabled.text
    assert client.get("/metrics", headers=token_headers).status_code == 200
    revoked = client.post(
        f"/service-accounts/{account['id']}/secrets/"
        f"{account['secrets'][0]['id']}/revoke"
    )
    assert revoked.status_code == 200, revoked.text
    assert client.get("/metrics", headers=token_headers).status_code == 401


def test_revoked_session_token_returns_401(client) -> None:
    create_local_user(client, "metrics-admin", is_global_admin=True)
    admin_headers = login(client, "metrics-admin", "secret")
    assert client.get("/metrics", headers=admin_headers).status_code == 200
    logout = client.post("/auth/logout", headers=admin_headers)
    assert logout.status_code == 204, logout.text
    revoked = client.get("/metrics", headers=admin_headers)
    assert revoked.status_code == 401, revoked.text
    assert revoked.json()["detail"] == "session revoked"


def test_metrics_reflect_live_database_state_and_exclude_non_formal_runs(
    client, monkeypatch
) -> None:
    _set_metrics_token(monkeypatch, METRICS_TOKEN)
    dag_id, version_id = _dag_and_version(client)

    formal_plan = [
        (RunStatus.QUEUED, 2),
        (RunStatus.RUNNING, 1),
        (RunStatus.SUCCESS, 2),
        (RunStatus.FAILED, 1),
        (RunStatus.CANCELLED, 1),
    ]
    non_formal_variants = [
        {"debug": True, "dry_run": False, "try_node_id": None},  # debug
        {"debug": True, "dry_run": False, "try_node_id": "n"},  # try-run
        {"debug": False, "dry_run": True, "try_node_id": None},  # dry-run
        {"debug": True, "dry_run": True, "try_node_id": None},  # dry debug-run
    ]
    with get_session_factory()() as session:
        for status, count in formal_plan:
            for index in range(count):
                session.add(
                    Run(
                        dag_id=dag_id,
                        dag_version_id=version_id,
                        status=status,
                        triggered_by=f"formal-{status.value}-{index}",
                    )
                )
        for variant in non_formal_variants:
            for status in RunStatus:
                session.add(
                    Run(
                        dag_id=dag_id,
                        dag_version_id=version_id,
                        status=status,
                        triggered_by=f"non-formal-{status.value}",
                        **variant,
                    )
                )
        session.commit()

        formal_success_ids = list(
            session.scalars(
                select(Run.id)
                .where(
                    Run.status == RunStatus.SUCCESS,
                    Run.debug.is_(False),
                    Run.dry_run.is_(False),
                )
                .order_by(Run.id.asc())
            ).all()
        )
        debug_run_id = session.scalar(
            select(Run.id)
            .where(Run.debug.is_(True), Run.dry_run.is_(False), Run.try_node_id.is_(None))
            .order_by(Run.id.asc())
        )
        try_run_id = session.scalar(
            select(Run.id)
            .where(Run.debug.is_(True), Run.dry_run.is_(False), Run.try_node_id == "n")
            .order_by(Run.id.asc())
        )
        dry_run_id = session.scalar(
            select(Run.id)
            .where(Run.dry_run.is_(True), Run.debug.is_(False))
            .order_by(Run.id.asc())
        )
        assert formal_success_ids
        assert debug_run_id is not None and try_run_id is not None and dry_run_id is not None
        attempt_plan = [
            # Formal active rescheduled attempts are counted.
            (formal_success_ids[0], AttemptStatus.RESCHEDULED, False),
            (formal_success_ids[0], AttemptStatus.RESCHEDULED, False),
            # Historical read-only rescheduled attempts are excluded.
            (formal_success_ids[0], AttemptStatus.RESCHEDULED, True),
            (formal_success_ids[1], AttemptStatus.QUEUED, False),
            (formal_success_ids[1], AttemptStatus.RUNNING, False),
            (formal_success_ids[1], AttemptStatus.SUCCESS, False),
            (formal_success_ids[1], AttemptStatus.FAILED, False),
            (formal_success_ids[1], AttemptStatus.CANCELLED, False),
            # Rescheduled attempts of debug, try-runs, and dry-runs are excluded.
            (debug_run_id, AttemptStatus.RESCHEDULED, False),
            (try_run_id, AttemptStatus.RESCHEDULED, False),
            (dry_run_id, AttemptStatus.RESCHEDULED, False),
        ]
        for run_id, status, read_only in attempt_plan:
            session.add(
                Attempt(
                    run_id=run_id,
                    node_id="n",
                    attempt_number=1,
                    status=status,
                    read_only=read_only,
                )
            )
        session.commit()

    settings = get_settings()
    timeout = settings.worker_stale_timeout_seconds
    now = datetime.now(timezone.utc)
    record_worker_heartbeat("fresh-a:1")
    record_worker_heartbeat("fresh-b:2")
    record_worker_heartbeat("fresh-boundary:3")
    record_worker_heartbeat("stale-a:4")
    record_worker_heartbeat("stale-b:5")
    with get_session_factory()() as session:
        session.get(WorkerHeartbeat, "fresh-boundary:3").last_seen_at = now - timedelta(
            seconds=max(timeout - 15, 0)
        )
        session.get(WorkerHeartbeat, "stale-a:4").last_seen_at = now - timedelta(
            seconds=timeout + 5
        )
        session.get(WorkerHeartbeat, "stale-b:5").last_seen_at = now - timedelta(
            seconds=timeout + 3600
        )
        session.commit()

    response = client.get("/metrics", headers=_bearer(METRICS_TOKEN))
    assert response.status_code == 200, response.text
    _types, samples = parse_exposition(response.text)

    assert metric(samples, "taskops_db_up") == 1
    assert metric(samples, "taskops_workers_online") == 3
    assert metric(samples, "taskops_runs_active", status="queued") == 2
    assert metric(samples, "taskops_runs_active", status="running") == 1
    assert metric(samples, "taskops_runs_total", status="success") == 2
    assert metric(samples, "taskops_runs_total", status="failed") == 1
    assert metric(samples, "taskops_runs_total", status="cancelled") == 1
    # Only the two formal, non read-only rescheduled attempts count: the
    # read-only history and the debug, try-run, and dry-run attempts do not.
    assert metric(samples, "taskops_attempts_rescheduled") == 2
    # Every sample in the payload is one of the formal-run label series or a
    # single-valued gauge; debug/try/dry runs never add counts.
    assert len(samples) == 8


def test_database_outage_reports_db_up_zero_with_static_token(client, monkeypatch) -> None:
    import app.services.metrics as metrics_service

    _set_metrics_token(monkeypatch, METRICS_TOKEN)

    def broken_session_factory():
        raise RuntimeError("database unavailable")

    monkeypatch.setattr(metrics_service, "get_session_factory", broken_session_factory)
    response = client.get("/metrics", headers=_bearer(METRICS_TOKEN))
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == PROMETHEUS_CONTENT_TYPE
    _types, samples = parse_exposition(response.text)
    assert metric(samples, "taskops_db_up") == 0
    assert metric(samples, "taskops_workers_online") == 0
    assert metric(samples, "taskops_runs_active", status="queued") == 0
    assert metric(samples, "taskops_runs_active", status="running") == 0
    assert metric(samples, "taskops_runs_total", status="success") == 0
    assert metric(samples, "taskops_runs_total", status="failed") == 0
    assert metric(samples, "taskops_runs_total", status="cancelled") == 0
    assert metric(samples, "taskops_attempts_rescheduled") == 0


def test_metrics_is_not_in_public_api_docs_defaults(client) -> None:
    anonymous = client.get("/openapi.json", headers={"Authorization": "Bearer nope"})
    assert anonymous.status_code == 200, anonymous.text
    assert "/metrics" not in anonymous.json()["paths"]
    assert "/metrics" not in anonymous.text

    admin_docs = client.get("/admin/settings/api-docs")
    assert admin_docs.status_code == 200, admin_docs.text
    body = admin_docs.json()
    assert body["default_count"] == 8
    assert all(item["path"] != "/metrics" for item in body["default_operations"])
    listed = {
        f"{operation['method']} {operation['path']}": operation
        for group in body["groups"]
        for operation in group["operations"]
    }
    metrics_row = listed["GET /metrics"]
    assert metrics_row["is_default"] is False
    assert metrics_row["internal_admin"] is True
    assert metrics_row["selected"] is False


def test_metrics_auth_token_config_defaults_to_empty_and_reads_environment(monkeypatch) -> None:
    monkeypatch.delenv("METRICS_AUTH_TOKEN", raising=False)
    assert Settings(_env_file=None).metrics_auth_token == ""
    monkeypatch.setenv("METRICS_AUTH_TOKEN", METRICS_TOKEN)
    assert Settings(_env_file=None).metrics_auth_token == METRICS_TOKEN


def test_metrics_env_compose_and_docs_are_wired() -> None:
    env_example = (REPO_ROOT / ".env.example").read_text(encoding="utf-8")
    assert re.search(r"^METRICS_AUTH_TOKEN=$", env_example, re.MULTILINE)
    backend_env = (REPO_ROOT / "backend/.env.example").read_text(encoding="utf-8")
    assert re.search(r"^METRICS_AUTH_TOKEN=$", backend_env, re.MULTILINE)

    compose = (REPO_ROOT / "docker-compose.yml").read_text(encoding="utf-8")
    api_service = compose.split("\n  api:", 1)[1].split("\n  worker:", 1)[0]
    assert "METRICS_AUTH_TOKEN: ${METRICS_AUTH_TOKEN:-}" in api_service
    assert "prometheus" not in compose.lower()
    assert "grafana" not in compose.lower()

    nginx = (REPO_ROOT / "docs/nginx.example.conf").read_text(encoding="utf-8")
    assert "location = /metrics {" in nginx
    assert "allow 10.0.0.0/8;" in nginx
    assert "deny all;" in nginx
    assert "proxy_pass http://task_orchestrator_api/metrics;" in nginx

    scrape_auth = (
        "    authorization:\n"
        "      type: Bearer\n"
        '      credentials: "<METRICS_AUTH_TOKEN>"\n'
    )

    deployment = (REPO_ROOT / "docs/deployment.md").read_text(encoding="utf-8")
    assert "`METRICS_AUTH_TOKEN`" in deployment
    assert scrape_auth in deployment
    assert "credentials_file" in deployment
    assert "bearer_token" not in deployment
    assert "GET /metrics" in deployment
    assert "allow 10.0.0.0/8;" in deployment
    assert "deny all;" in deployment

    readme = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
    assert "METRICS_AUTH_TOKEN" in readme
    assert scrape_auth in readme
    assert "credentials_file" in readme
    assert "bearer_token" not in readme
    assert "GET /metrics" in readme
    assert "allow 10.0.0.0/8;" in readme

    readme_zh = (REPO_ROOT / "README.zh-Hant.md").read_text(encoding="utf-8")
    assert "METRICS_AUTH_TOKEN" in readme_zh
    assert scrape_auth in readme_zh
    assert "credentials_file" in readme_zh
    assert "bearer_token" not in readme_zh
    assert "GET /metrics" in readme_zh
    assert "營運監控指標" in readme_zh
