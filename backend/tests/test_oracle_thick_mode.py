"""Unit and API tests for optional Oracle Thick mode (Oracle 11g)."""

from __future__ import annotations

import ssl
import types
from pathlib import Path

import pytest

from app.config import Settings
from app.services import sql_driver
from app.services.sql_driver import (
    SqlConnectError,
    SqlDriverError,
    SqlTarget,
    get_oracle_driver_mode,
    init_oracle_thick_mode_if_configured,
    open_network_connection,
)
from tests.rbac_helpers import create_local_user, login


class _FakeOracleModule:
    def __init__(self, *, thin: bool = True, init_error: Exception | None = None) -> None:
        self.thin = thin
        self.init_error = init_error
        self.init_calls: list[dict[str, object]] = []
        self.connect_calls: list[dict[str, object]] = []
        self.params_calls: list[dict[str, object]] = []

    def is_thin_mode(self) -> bool:
        return self.thin

    def init_oracle_client(self, *, lib_dir: str, config_dir: str | None = None) -> None:
        self.init_calls.append({"lib_dir": lib_dir, "config_dir": config_dir})
        if self.init_error is not None:
            raise self.init_error
        self.thin = False

    def ConnectParams(self, **kwargs: object) -> types.SimpleNamespace:  # noqa: N802
        self.params_calls.append(kwargs)
        return types.SimpleNamespace(**kwargs)

    def connect(self, **kwargs: object) -> types.SimpleNamespace:
        self.connect_calls.append(kwargs)
        return types.SimpleNamespace(closed=False)


def test_empty_lib_dir_keeps_thin_mode_without_initializing(monkeypatch) -> None:
    fake = _FakeOracleModule(thin=True)
    monkeypatch.setattr(sql_driver, "oracledb", fake)

    mode = init_oracle_thick_mode_if_configured(
        Settings(oracle_client_lib_dir="   ", oracle_client_config_dir="")
    )
    assert mode == "thin"
    assert get_oracle_driver_mode() == "thin"
    assert fake.init_calls == []


def test_configured_lib_dir_initializes_once_idempotently(monkeypatch, tmp_path: Path) -> None:
    lib_dir = tmp_path / "instantclient"
    config_dir = tmp_path / "network_admin"
    lib_dir.mkdir()
    config_dir.mkdir()
    fake = _FakeOracleModule(thin=True)
    monkeypatch.setattr(sql_driver, "oracledb", fake)

    settings = Settings(
        oracle_client_lib_dir=str(lib_dir),
        oracle_client_config_dir=str(config_dir),
    )
    assert init_oracle_thick_mode_if_configured(settings) == "thick"
    assert init_oracle_thick_mode_if_configured(settings) == "thick"
    assert get_oracle_driver_mode() == "thick"
    assert fake.init_calls == [
        {"lib_dir": str(lib_dir), "config_dir": str(config_dir)}
    ]


def test_dpy_2017_already_initialized_is_handled_idempotently(
    monkeypatch, tmp_path: Path
) -> None:
    lib_dir = tmp_path / "instantclient"
    lib_dir.mkdir()
    fake = _FakeOracleModule(
        thin=True,
        init_error=RuntimeError("DPY-2017: Oracle Client library has already been initialized"),
    )
    monkeypatch.setattr(sql_driver, "oracledb", fake)

    mode = init_oracle_thick_mode_if_configured(
        Settings(oracle_client_lib_dir=str(lib_dir))
    )
    assert mode == "thick"
    assert len(fake.init_calls) == 1


def test_missing_dirs_raise_clear_sql_driver_error(monkeypatch, tmp_path: Path) -> None:
    fake = _FakeOracleModule(thin=True)
    monkeypatch.setattr(sql_driver, "oracledb", fake)

    missing_lib = tmp_path / "does-not-exist"
    with pytest.raises(SqlDriverError, match="ORACLE_CLIENT_LIB_DIR"):
        init_oracle_thick_mode_if_configured(
            Settings(oracle_client_lib_dir=str(missing_lib))
        )

    lib_dir = tmp_path / "instantclient"
    lib_dir.mkdir()
    missing_cfg = tmp_path / "missing-wallet"
    with pytest.raises(SqlDriverError, match="ORACLE_CLIENT_CONFIG_DIR"):
        init_oracle_thick_mode_if_configured(
            Settings(
                oracle_client_lib_dir=str(lib_dir),
                oracle_client_config_dir=str(missing_cfg),
            )
        )
    assert fake.init_calls == []


def test_init_failure_reports_libaio_and_arch_hint(monkeypatch, tmp_path: Path) -> None:
    lib_dir = tmp_path / "instantclient"
    lib_dir.mkdir()
    fake = _FakeOracleModule(
        thin=True,
        init_error=RuntimeError("DPI-1047: Cannot locate a 64-bit Oracle Client library: libaio.so.1"),
    )
    monkeypatch.setattr(sql_driver, "oracledb", fake)

    with pytest.raises(SqlDriverError, match="libaio1") as exc_info:
        init_oracle_thick_mode_if_configured(
            Settings(oracle_client_lib_dir=str(lib_dir))
        )
    assert "architecture" in str(exc_info.value)


def test_open_oracle_thin_uses_ssl_context_and_thick_omits_it(
    monkeypatch, tmp_path: Path
) -> None:
    target_service = SqlTarget(
        driver="oracle",
        host="ora.example",
        port=1521,
        service_name="ORCLPDB1",
    )
    target_sid = SqlTarget(
        driver="oracle",
        host="ora11g.example",
        port=1521,
        sid="ORCL11",
    )

    # Thin mode keeps ssl_context when ssl=True.
    thin_fake = _FakeOracleModule(thin=True)
    monkeypatch.setattr(sql_driver, "oracledb", thin_fake)
    monkeypatch.setattr(
        sql_driver,
        "get_settings",
        lambda: Settings(oracle_client_lib_dir=""),
    )
    open_network_connection(
        target_service,
        username="etl",
        password="secret",
        extra={"ssl": True, "connect_timeout": 12},
    )
    assert len(thin_fake.connect_calls) == 1
    assert isinstance(thin_fake.connect_calls[0]["ssl_context"], ssl.SSLContext)
    assert thin_fake.connect_calls[0]["tcp_connect_timeout"] == 12.0
    assert thin_fake.connect_calls[0]["service_name"] == "ORCLPDB1"

    # Thick mode initializes lazily, omits ssl_context, and uses ConnectParams(protocol="tcps").
    lib_dir = tmp_path / "instantclient"
    lib_dir.mkdir()
    thick_fake = _FakeOracleModule(thin=True)
    monkeypatch.setattr(sql_driver, "oracledb", thick_fake)
    monkeypatch.setattr(
        sql_driver,
        "get_settings",
        lambda: Settings(oracle_client_lib_dir=str(lib_dir)),
    )
    open_network_connection(
        target_sid,
        username="etl",
        password="secret",
        extra={"ssl": True, "connect_timeout": 9},
    )
    assert thick_fake.init_calls == [{"lib_dir": str(lib_dir), "config_dir": None}]
    assert len(thick_fake.connect_calls) == 1
    call = thick_fake.connect_calls[0]
    assert "ssl_context" not in call
    assert call["user"] == "etl"
    assert call["password"] == "secret"
    assert thick_fake.params_calls == [
        {
            "host": "ora11g.example",
            "port": 1521,
            "tcp_connect_timeout": 9.0,
            "sid": "ORCL11",
            "protocol": "tcps",
        }
    ]

    # Thick mode without ssl leaves protocol unset.
    open_network_connection(
        target_service,
        username="etl",
        password="secret",
        extra={"ssl": False},
    )
    assert "protocol" not in thick_fake.params_calls[-1]
    assert thick_fake.params_calls[-1]["service_name"] == "ORCLPDB1"


def test_dpy_3010_in_thin_mode_gives_thick_mode_hint_without_leaking_secret(
    monkeypatch,
) -> None:
    secret = "super-secret-oracle-pw"

    class _Dpy3010Oracle(_FakeOracleModule):
        def connect(self, **kwargs: object) -> types.SimpleNamespace:
            raise RuntimeError(
                f"DPY-3010: connections to this database server version are not supported "
                f"by python-oracledb in thin mode (pw={secret})"
            )

    monkeypatch.setattr(sql_driver, "oracledb", _Dpy3010Oracle(thin=True))
    monkeypatch.setattr(
        sql_driver,
        "get_settings",
        lambda: Settings(oracle_client_lib_dir=""),
    )

    with pytest.raises(SqlConnectError) as exc_info:
        open_network_connection(
            SqlTarget(driver="oracle", host="ora11g.example", port=1521, sid="ORCL"),
            username="etl",
            password=secret,
            extra={},
        )
    message = str(exc_info.value)
    assert "DPY-3010" in message
    assert "ORACLE_CLIENT_LIB_DIR" in message
    assert "Thick mode" in message
    assert secret not in message


def test_system_health_endpoints_report_oracle_driver_mode(client, monkeypatch) -> None:
    monkeypatch.setattr(sql_driver, "oracledb", _FakeOracleModule(thin=True))
    admin_health = client.get("/admin/system-health")
    assert admin_health.status_code == 200, admin_health.text
    assert admin_health.json() == {
        "oracle_driver_mode": "thin",
        "worker_oracle_driver_mode": None,
        "worker_oracle_driver_modes": {},
        "oracle_driver_mismatch": False,
    }
    dashboard = client.get("/dashboard/summary?range=24h")
    assert dashboard.status_code == 200, dashboard.text
    assert dashboard.json()["system_health"]["oracle_driver_mode"] == "thin"

    monkeypatch.setattr(sql_driver, "oracledb", _FakeOracleModule(thin=False))
    admin_thick = client.get("/admin/system-health").json()
    assert admin_thick["oracle_driver_mode"] == "thick"
    assert admin_thick["oracle_driver_mismatch"] is False
    assert (
        client.get("/dashboard/summary?range=24h").json()["system_health"][
            "oracle_driver_mode"
        ]
        == "thick"
    )

    # Non-global-admin is rejected on /admin/system-health and gets null system_health.
    create_local_user(client, "oracle-mode-viewer", "pass-123456")
    headers = login(client, "oracle-mode-viewer", "pass-123456")
    assert client.get("/admin/system-health", headers=headers).status_code == 403
    assert client.get("/dashboard/summary?range=24h", headers=headers).json()["system_health"] is None


def test_real_oracledb_connect_params_supports_tcps_and_timeout() -> None:
    import oracledb

    params = oracledb.ConnectParams(
        host="ora11g.example",
        port=1521,
        sid="ORCL11",
        protocol="tcps",
        tcp_connect_timeout=9.0,
    )
    assert params.protocol == "tcps"
    assert params.sid == "ORCL11"
    assert params.tcp_connect_timeout == 9.0


def test_api_lifespan_and_worker_once_call_oracle_initializer(monkeypatch) -> None:
    import asyncio

    import app.main as main_mod
    import app.worker as worker_mod

    called: list[str] = []

    monkeypatch.setattr(
        main_mod,
        "init_oracle_thick_mode_if_configured",
        lambda _settings=None: called.append("api") or "thin",
    )
    monkeypatch.setattr(main_mod, "init_db", lambda: None)
    monkeypatch.setattr(main_mod, "bootstrap_local_admin", lambda: None)
    monkeypatch.setattr(main_mod, "bootstrap_rbac", lambda: None)
    monkeypatch.setattr(main_mod, "seed_builtin_examples", lambda: None)
    monkeypatch.setattr(main_mod, "maybe_purge_expired_sessions", lambda: None)
    monkeypatch.setattr(main_mod, "recover_stale_runs", lambda actor="api": None)

    async def _run_lifespan() -> None:
        async with main_mod.lifespan(main_mod.app):
            pass

    asyncio.run(_run_lifespan())

    monkeypatch.setattr(
        worker_mod,
        "init_oracle_thick_mode_if_configured",
        lambda _settings=None: called.append("worker") or "thin",
    )
    monkeypatch.setattr(worker_mod, "init_db", lambda: None)
    monkeypatch.setattr(worker_mod, "poll_once", lambda: None)
    worker_mod.main(["--once"])

    assert called == ["api", "worker"]
