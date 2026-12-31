"""Audit log default window, preset bounds, and the 90-day range guard."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from app.database import get_session_factory
from app.models.audit import Audit
from tests.rbac_helpers import create_local_user, login

MACAU = timezone(timedelta(hours=8))


def _seed(rows: list[tuple[str, str, datetime, dict | None]]) -> None:
    with get_session_factory()() as session:
        for actor, action, created_at, detail in rows:
            session.add(
                Audit(
                    actor=actor,
                    action=action,
                    resource_type="run",
                    resource_id="1",
                    detail=detail,
                    created_at=created_at,
                )
            )
        session.commit()


def _actions(response) -> list[str]:
    assert response.status_code == 200, response.text
    return [row["action"] for row in response.json()["items"]]


def test_omitted_bounds_default_to_last_seven_days(client) -> None:
    now = datetime.now(timezone.utc).replace(tzinfo=None, microsecond=0)
    _seed(
        [
            ("local-admin", "just-now", now, None),
            ("local-admin", "two-days-ago", now - timedelta(days=2), None),
            ("local-admin", "eight-days-ago", now - timedelta(days=8), None),
        ]
    )

    actions = _actions(client.get("/audits"))
    assert "just-now" in actions
    assert "two-days-ago" in actions
    assert "eight-days-ago" not in actions

    day = _actions(
        client.get(
            "/audits",
            params={"from": (now - timedelta(hours=24)).isoformat() + "Z"},
        )
    )
    assert "just-now" in day
    assert "two-days-ago" not in day
    assert "eight-days-ago" not in day

    month = _actions(
        client.get(
            "/audits",
            params={"from": (now - timedelta(days=30)).isoformat() + "Z"},
        )
    )
    assert "eight-days-ago" in month


def test_offset_timestamp_includes_record_written_moments_ago(client) -> None:
    now = datetime.now(timezone.utc).replace(tzinfo=None, microsecond=0)
    _seed([("local-admin", "macau-boundary", now, None)])
    macau_now = now.replace(tzinfo=timezone.utc).astimezone(MACAU)

    for window, action in (
        (timedelta(hours=24), "macau-24h"),
        (timedelta(days=7), "macau-7d"),
    ):
        start = (macau_now - window).isoformat()
        response = client.get("/audits", params={"from": start})
        assert _actions(response).count("macau-boundary") == 1, action


def test_explicit_range_allows_exact_ninety_days_and_rejects_longer(client) -> None:
    exact = client.get(
        "/audits",
        params={
            "from": "2026-01-01T00:00:00Z",
            "to": "2026-04-01T00:00:00Z",
        },
    )
    assert exact.status_code == 200, exact.text

    over_one_second = client.get(
        "/audits",
        params={
            "from": "2026-01-01T00:00:00Z",
            "to": "2026-04-01T00:00:01Z",
        },
    )
    assert over_one_second.status_code == 422
    assert "90" in over_one_second.json()["detail"]

    over_ninety_one_days = client.get(
        "/audits",
        params={
            "from": "2026-01-01T00:00:00Z",
            "to": "2026-04-02T00:00:00Z",
        },
    )
    assert over_ninety_one_days.status_code == 422

    reversed_range = client.get(
        "/audits",
        params={
            "from": "2026-04-01T00:00:00Z",
            "to": "2026-01-01T00:00:00Z",
        },
    )
    assert reversed_range.status_code == 422
    assert "on or after" in reversed_range.json()["detail"]


def test_audit_range_rejects_missing_lower_bound_and_old_from_only(client) -> None:
    to_only = client.get("/audits", params={"to": "2026-12-31T00:00:00Z"})
    assert to_only.status_code == 422
    assert "provided together" in to_only.json()["detail"]

    old_from_only = client.get("/audits", params={"from": "2020-01-01T00:00:00Z"})
    assert old_from_only.status_code == 422
    assert "90" in old_from_only.json()["detail"]


def test_date_window_keeps_non_admin_detail_redaction_and_q_limit(client) -> None:
    create_local_user(client, "audit-window-viewer")
    headers = login(client, "audit-window-viewer")
    now = datetime.now(timezone.utc).replace(tzinfo=None, microsecond=0)
    _seed(
        [
            (
                "audit-window-viewer",
                "clear",
                now,
                {"node_ids": ["secret_step"], "cascade": True},
            )
        ]
    )

    listed = client.get("/audits", headers=headers, params={"from": now.isoformat() + "Z"})
    assert listed.status_code == 200, listed.text
    row = next(item for item in listed.json()["items"] if item["action"] == "clear")
    assert row["detail"] == {"cascade": True}
    assert "secret_step" not in listed.text

    hidden_search = client.get("/audits", headers=headers, params={"q": "secret_step"})
    assert hidden_search.status_code == 200, hidden_search.text
    assert hidden_search.json()["total"] == 0

    admin_search = client.get("/audits", params={"q": "secret_step"})
    assert admin_search.status_code == 200, admin_search.text
    assert any(item["action"] == "clear" for item in admin_search.json()["items"])


def test_extreme_offset_timestamps_return_422_on_audits_and_facets(client) -> None:
    extremes = (
        "9999-12-31T23:59:59-14:00",
        "0001-01-01T00:00:00+14:00",
    )
    for endpoint in ("/audits", "/audits/facets"):
        for extreme in extremes:
            as_from = client.get(endpoint, params={"from": extreme})
            assert as_from.status_code == 422, (
                endpoint,
                extreme,
                as_from.status_code,
                as_from.text,
            )
            with_to = client.get(
                endpoint,
                params={"from": "2026-01-01T00:00:00Z", "to": extreme},
            )
            assert with_to.status_code == 422, (
                endpoint,
                extreme,
                with_to.status_code,
                with_to.text,
            )


def _facets(response) -> dict[str, dict[str, int]]:
    assert response.status_code == 200, response.text
    body = response.json()
    return {
        key: {row["value"]: row["count"] for row in body[key]}
        for key in ("actors", "actions", "resource_types")
    }


def test_audit_facets_apply_default_window_bounds_and_admin_gate(client) -> None:
    now = datetime.now(timezone.utc).replace(tzinfo=None, microsecond=0)
    _seed(
        [
            ("facets-admin", "recent-action", now, None),
            ("facets-admin", "eight-days-ago", now - timedelta(days=8), None),
            ("facets-admin", "hundred-days-ago", now - timedelta(days=100), None),
        ]
    )

    default = _facets(client.get("/audits/facets"))
    assert default["actions"] == {"recent-action": 1}
    assert default["actors"] == {"facets-admin": 1}
    assert default["resource_types"] == {"run": 1}

    explicit = _facets(
        client.get(
            "/audits/facets",
            params={
                "from": (now - timedelta(days=30)).isoformat() + "Z",
                "to": now.isoformat() + "Z",
            },
        )
    )
    assert explicit["actions"] == {"eight-days-ago": 1, "recent-action": 1}

    wider = _facets(
        client.get(
            "/audits/facets",
            params={
                "from": (now - timedelta(days=90)).isoformat() + "Z",
                "to": now.isoformat() + "Z",
            },
        )
    )
    assert wider["actions"] == {"eight-days-ago": 1, "recent-action": 1}

    over_limit = client.get(
        "/audits/facets",
        params={
            "from": "2026-01-01T00:00:00Z",
            "to": "2026-04-01T00:00:01Z",
        },
    )
    assert over_limit.status_code == 422, over_limit.text
    assert "90" in over_limit.json()["detail"]
    assert (
        client.get("/audits/facets", params={"to": "2026-12-31T00:00:00Z"}).status_code
        == 422
    )
    assert (
        client.get("/audits/facets", params={"from": "2020-01-01T00:00:00Z"}).status_code
        == 422
    )

    create_local_user(client, "facets-viewer-window")
    headers = login(client, "facets-viewer-window")
    assert (
        client.get("/audits/facets", headers=headers).status_code == 403
    )
    assert (
        client.get(
            "/audits/facets", headers={"Authorization": ""}
        ).status_code
        == 401
    )


def test_extreme_offset_timestamps_return_422_on_audit_purge(client) -> None:
    now = datetime.now(timezone.utc).replace(tzinfo=None, microsecond=0)
    _seed([("local-admin", "kept-on-bad-purge", now, None)])

    for extreme in (
        "9999-12-31T23:59:59-14:00",
        "0001-01-01T00:00:00+14:00",
    ):
        response = client.post("/audits/purge", json={"before": extreme})
        assert response.status_code == 422, (
            extreme,
            response.status_code,
            response.text,
        )

    actions = [row["action"] for row in client.get("/audits").json()["items"]]
    assert "kept-on-bad-purge" in actions
    assert "audit_purged" not in actions
