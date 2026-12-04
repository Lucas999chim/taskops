"""Database-backed login rate limiting shared by every API worker."""

from __future__ import annotations

import threading
from datetime import timedelta

from sqlalchemy import select

from app.database import get_session_factory
from app.models.login_failure import LoginFailure
from app.services.lifecycle import utcnow
from app.services.login_limits import LOGIN_FAILURE_WINDOW, record_login_failure


def _login(client, username: str, password: str, ip: str):
    return client.post(
        "/auth/login",
        json={"username": username, "password": password},
        headers={"X-Real-IP": ip},
    )


def test_five_failures_lock_the_username_even_for_a_correct_password(client):
    client.headers.pop("Authorization", None)
    for index in range(5):
        failed = _login(client, "local-admin", "wrong", f"10.0.0.{index + 1}")
        assert failed.status_code == 401, failed.text

    locked = _login(client, "local-admin", "wrong", "10.0.1.1")
    assert locked.status_code == 429, locked.text
    assert locked.headers["Retry-After"].isdigit()
    assert int(locked.headers["Retry-After"]) > 0
    assert locked.json()["detail"] == "too many failed login attempts"

    blocked = _login(client, "local-admin", "test-password", "10.0.1.2")
    assert blocked.status_code == 429, blocked.text


def test_unknown_username_and_known_username_share_the_same_429_shape(client):
    client.headers.pop("Authorization", None)
    for index in range(5):
        _login(client, "ghost", "wrong", f"10.0.2.{index + 1}")
    ghost = _login(client, "ghost", "wrong", "10.0.3.1")
    assert ghost.status_code == 429, ghost.text

    for index in range(5):
        _login(client, "local-admin", "wrong", f"10.0.4.{index + 1}")
    known = _login(client, "local-admin", "wrong", "10.0.5.1")
    assert known.status_code == 429, known.text
    assert ghost.json() == known.json()


def test_ip_lock_is_shared_across_usernames_and_other_ips_work(client):
    client.headers.pop("Authorization", None)
    for index in range(5):
        _login(client, f"person{index}", "wrong", "10.1.0.1")

    blocked = _login(client, "local-admin", "test-password", "10.1.0.1")
    assert blocked.status_code == 429, blocked.text
    allowed = _login(client, "local-admin", "test-password", "10.1.0.2")
    assert allowed.status_code == 200, allowed.text


def test_username_lock_does_not_affect_another_username(client):
    client.headers.pop("Authorization", None)
    for index in range(5):
        _login(client, "ghost", "wrong", f"10.2.0.{index + 1}")

    allowed = _login(client, "local-admin", "test-password", "10.2.0.99")
    assert allowed.status_code == 200, allowed.text


def test_success_resets_the_username_counter(client):
    client.headers.pop("Authorization", None)
    for index in range(4):
        _login(client, "local-admin", "wrong", f"10.3.0.{index + 1}")

    success = _login(client, "local-admin", "test-password", "10.3.0.99")
    assert success.status_code == 200, success.text

    for index in range(4):
        failed = _login(client, "local-admin", "wrong", f"10.4.0.{index + 1}")
        assert failed.status_code == 401, failed.text
    fifth = _login(client, "local-admin", "wrong", "10.4.0.99")
    assert fifth.status_code == 401, fifth.text
    locked = _login(client, "local-admin", "wrong", "10.4.0.100")
    assert locked.status_code == 429, locked.text


def test_expired_window_allows_another_attempt(client):
    client.headers.pop("Authorization", None)
    for index in range(5):
        _login(client, "local-admin", "wrong", f"10.5.0.{index + 1}")
    assert _login(client, "local-admin", "wrong", "10.5.1.1").status_code == 429

    with get_session_factory()() as session:
        row = session.get(LoginFailure, ("username", "local-admin"))
        assert row is not None
        row.window_start = utcnow() - LOGIN_FAILURE_WINDOW - timedelta(seconds=1)
        session.commit()

    retried = _login(client, "local-admin", "wrong", "10.5.1.2")
    assert retried.status_code == 401, retried.text


def test_concurrent_failures_do_not_lose_updates(client):
    barrier = threading.Barrier(10)
    errors: list[BaseException] = []

    def fail(index: int) -> None:
        barrier.wait()
        try:
            with get_session_factory()() as session:
                record_login_failure(session, "race-user", f"10.6.0.{index + 1}")
                session.commit()
        except BaseException as exc:  # pragma: no cover - reported below
            errors.append(exc)

    threads = [threading.Thread(target=fail, args=(index,)) for index in range(10)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert not errors
    assert all(not thread.is_alive() for thread in threads)
    with get_session_factory()() as session:
        user_row = session.get(LoginFailure, ("username", "race-user"))
        assert user_row is not None
        assert user_row.count == 10
        ip_rows = session.scalars(
            select(LoginFailure).where(
                LoginFailure.scope == "ip",
                LoginFailure.key.like("10.6.0.%"),
            )
        ).all()
        assert len(ip_rows) == 10
        assert all(row.count == 1 for row in ip_rows)
