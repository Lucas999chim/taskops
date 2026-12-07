"""P1 performance regressions: query counts, one-read log rows, sweep throttle.

The audit asked for two things at once: fewer statements on hot list routes and
identical authorization. The tests below pin the statement count to the number
of *kinds* of data, not the number of rows, and assert the same ACL rules the
RBAC suite uses.
"""

from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path

from sqlalchemy import event

from app.config import get_settings
from app.database import get_engine, get_session_factory
from app.services import logs
from app.services.node_run_explorer import NodeRunFilters, list_node_runs
from app.services.node_runs import ready_attempt_ids
from app.services.rbac import Actor
from app.api.pagination import PageParams
from tests.rbac_helpers import (
    create_folder,
    create_local_user,
    create_team,
    grant_folder_acl,
    grant_task_acl,
    login,
    publish_task,
    role_id,
)


@contextmanager
def statements():
    """Collect every SQL statement the engine executes inside the block."""
    engine = get_engine()
    seen: list[str] = []

    def before(_conn, _cursor, statement, _params, _context, _executemany):
        seen.append(statement)

    event.listen(engine, "before_cursor_execute", before)
    try:
        yield seen
    finally:
        event.remove(engine, "before_cursor_execute", before)


def test_folder_list_query_count_does_not_grow_with_folders(client):
    create_local_user(client, "folder-reader")
    for index in range(2):
        folder = create_folder(client, f"Small {index}")
        grant_folder_acl(client, folder, "folder-reader", "Viewer")
    headers = login(client, "folder-reader")
    assert client.get("/folders", headers=headers).status_code == 200

    with statements() as small:
        first = client.get("/folders", headers=headers)
    assert first.status_code == 200, first.text
    assert len(first.json()) == 2

    for index in range(2, 8):
        folder = create_folder(client, f"Small {index}")
        grant_folder_acl(client, folder, "folder-reader", "Viewer")

    with statements() as large:
        second = client.get("/folders", headers=headers)
    assert second.status_code == 200, second.text
    assert len(second.json()) == 8
    assert len(large) == len(small), (len(small), len(large), large)


def test_folder_list_keeps_deny_and_visibility_rules(client):
    """The batched lookup must resolve the same ACL result as before."""
    visible = create_folder(client, "Visible")
    hidden = create_folder(client, "Hidden")
    denied = create_folder(client, "Denied")
    task_in_visible = publish_task(client, "inside-visible", folder_id=visible)
    publish_task(client, "inside-hidden", folder_id=hidden)
    create_local_user(client, "folder-user")
    grant_folder_acl(client, visible, "folder-user", "Editor")
    grant_folder_acl(client, denied, "folder-user", "Editor")
    grant_folder_acl(client, denied, "folder-user", "Editor", effect="deny")
    # A task ACL without task.view does not make its folder visible.
    grant_task_acl(client, task_in_visible, "folder-user", "Viewer")

    headers = login(client, "folder-user")
    rows = {row["name"]: row for row in client.get("/folders", headers=headers).json()}
    assert set(rows) == {"Visible"}
    assert rows["Visible"]["can_create_task"] is True
    assert rows["Visible"]["task_count"] == 1


def test_auth_me_permission_lookup_does_not_grow_with_tasks(client):
    create_local_user(client, "me-reader")
    folder = create_folder(client, "Me folder")
    grant_folder_acl(client, folder, "me-reader", "Editor")
    for index in range(2):
        publish_task(client, f"me-task-{index}", folder_id=folder)
    headers = login(client, "me-reader")
    assert client.get("/auth/me", headers=headers).status_code == 200

    with statements() as small:
        first = client.get("/auth/me", headers=headers)
    assert first.status_code == 200, first.text
    assert first.json()["can_clear_any"] is True

    for index in range(2, 8):
        publish_task(client, f"me-task-{index}", folder_id=folder)

    with statements() as large:
        second = client.get("/auth/me", headers=headers)
    assert second.status_code == 200, second.text
    assert second.json()["can_clear_any"] is True
    assert len(large) == len(small), (len(small), len(large), large)


def test_auth_me_clear_flag_follows_task_clear_permission(client):
    folder = create_folder(client, "Clear folder")
    task = publish_task(client, "clear-task", folder_id=folder)
    create_local_user(client, "clear-reader")
    grant_folder_acl(client, folder, "clear-reader", "Editor")
    headers = login(client, "clear-reader")
    assert client.get("/auth/me", headers=headers).json()["can_clear_any"] is True

    grant_task_acl(client, task, "clear-reader", "Viewer")
    assert client.get("/auth/me", headers=headers).json()["can_clear_any"] is False


def test_acl_replace_batches_team_validation(client):
    folder = create_folder(client, "Team ACL")
    viewer = role_id(client, "Viewer")
    first_team = create_team(client, "First team")
    first = [
        {
            "subject_type": "team",
            "subject_id": str(first_team),
            "role_id": viewer,
            "effect": "allow",
        }
    ]
    with statements() as small:
        response = client.put(f"/folders/{folder}/acls", json={"entries": first})
    assert response.status_code == 200, response.text

    more = [create_team(client, f"More team {index}") for index in range(6)]
    entries = first + [
        {
            "subject_type": "team",
            "subject_id": str(team),
            "role_id": viewer,
            "effect": "allow",
        }
        for team in more
    ]
    with statements() as large:
        response = client.put(f"/folders/{folder}/acls", json={"entries": entries})
    assert response.status_code == 200, response.text
    assert len(response.json()["entries"]) == 7
    assert len(large) == len(small), (len(small), len(large), large)


def test_ready_attempt_query_filters_the_run_inside_its_cte(client):
    with get_session_factory()() as session:
        with statements() as seen:
            assert ready_attempt_ids(session, run_id=4242) == []
    ready = [sql for sql in seen if "WITH current_attempt" in sql]
    assert len(ready) == 1
    # The driver rewrites :run_id to its own placeholder, so match the column.
    assert "a.run_id =" in ready[0]
    assert "r.id =" in ready[0]


def test_node_run_count_skips_the_jsonb_join_without_a_label_filter(client):
    actor = Actor(username="perf-admin", role="admin", auth_source="local")
    page = PageParams(limit=10, offset=0)
    with get_session_factory()() as session:
        with statements() as seen:
            list_node_runs(session, NodeRunFilters(), actor, page)
    counts = [sql for sql in seen if "count(*)" in sql and "current_attempt" in sql]
    assert counts
    assert all("jsonb_array_elements" not in sql for sql in counts)

    with get_session_factory()() as session:
        with statements() as filtered:
            list_node_runs(
                session, NodeRunFilters(node="anything"), actor, page
            )
    filtered_counts = [
        sql for sql in filtered if "count(*)" in sql and "current_attempt" in sql
    ]
    assert filtered_counts
    assert any("jsonb_array_elements" in sql for sql in filtered_counts)


def test_log_row_details_opens_the_file_once(tmp_path, monkeypatch):
    path = tmp_path / "attempt.log"
    path.write_text(
        "[2026-01-01T00:00:00.000Z] INFO - started\n"
        "[2026-01-01T00:00:01.000Z] ERROR - boom\n",
        encoding="utf-8",
    )
    real_open = Path.open
    opened: list[Path] = []

    def counting(self, *args, **kwargs):
        if self == path:
            opened.append(self)
        return real_open(self, *args, **kwargs)

    monkeypatch.setattr(Path, "open", counting)
    started, finished, error = logs.log_row_details(path)
    assert started == "2026-01-01T00:00:00.000Z"
    assert finished == "2026-01-01T00:00:01.000Z"
    assert error == "boom"
    assert len(opened) == 1


def test_run_directory_sweep_is_throttled(client, monkeypatch):
    from app import worker

    calls: list[int] = []
    monkeypatch.setattr(worker, "sweep_idle_run_directories", lambda: calls.append(1))
    monkeypatch.setenv("RUN_DIRECTORY_SWEEP_SECONDS", "60")
    get_settings.cache_clear()
    monkeypatch.setattr(worker, "_run_directory_sweep_at", 0.0)

    assert worker.sweep_run_directories_if_due(now=100.0) is True
    assert worker.sweep_run_directories_if_due(now=130.0) is False
    assert worker.sweep_run_directories_if_due(now=159.9) is False
    assert worker.sweep_run_directories_if_due(now=161.0) is True
    assert len(calls) == 2


def test_run_directory_sweep_zero_means_every_poll(client, monkeypatch):
    from app import worker

    calls: list[int] = []
    monkeypatch.setattr(worker, "sweep_idle_run_directories", lambda: calls.append(1))
    monkeypatch.setenv("RUN_DIRECTORY_SWEEP_SECONDS", "0")
    get_settings.cache_clear()
    monkeypatch.setattr(worker, "_run_directory_sweep_at", 0.0)

    assert worker.sweep_run_directories_if_due(now=100.0) is True
    assert worker.sweep_run_directories_if_due(now=100.5) is True
    assert len(calls) == 2
