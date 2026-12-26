"""Environment settings.

Roles stay viewer, operator, developer, and admin. LOCAL_ADMIN_USERNAME is
the single local emergency admin and is not a fifth role.
"""

from __future__ import annotations

import logging
import os
from functools import lru_cache
from pathlib import Path

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_ROOT = Path(__file__).resolve().parents[1]

logger = logging.getLogger("task_orchestrator.config")

# Environments where local development defaults (including SECRET_KEY) are
# allowed. Anything else is treated as a real deployment and must be secure.
LOCAL_ENVIRONMENTS = frozenset({"development", "dev", "test", "local", "ci"})
# Known placeholder signing keys that are never safe outside development.
INSECURE_SECRET_KEYS = frozenset({"dev-secret", "change-me"})
MIN_SECRET_KEY_LENGTH = 32
# Allowed palette tones for the public environment identification badge.
ENV_BANNER_TONES = frozenset({"red", "amber", "blue", "neutral"})
ENV_BANNER_LABEL_MAX_LENGTH = 24
# Inferred badge label and tone for well-known ENVIRONMENT values.
_ENV_BANNER_PRESETS: dict[str, tuple[str, str]] = {
    "production": ("PROD", "red"),
    "prod": ("PROD", "red"),
    "uat": ("UAT", "amber"),
    "staging": ("STAGING", "amber"),
    "stage": ("UAT", "amber"),
    "preprod": ("UAT", "amber"),
    "development": ("DEV", "neutral"),
    "dev": ("DEV", "neutral"),
    "local": ("DEV", "neutral"),
    "test": ("DEV", "neutral"),
    "ci": ("DEV", "neutral"),
}


def _clean_env_banner_text(value: str | None) -> str:
    """Collapse whitespace/control characters and bound display text length."""
    if not value:
        return ""
    chars = [
        " " if ch.isspace() or ord(ch) < 32 or ord(ch) == 127 else ch
        for ch in str(value)
    ]
    return " ".join("".join(chars).split())[:ENV_BANNER_LABEL_MAX_LENGTH].strip()


def resolve_env_banner(
    environment: str,
    label_override: str = "",
    tone_override: str = "",
) -> dict[str, str]:
    """Resolve the public environment badge from ENVIRONMENT and overrides.

    Unknown environments keep an uppercased, sanitized name with a neutral
    tone. Invalid tone overrides fall back to the inferred tone.
    """
    env_name = (environment or "").strip().lower()
    preset = _ENV_BANNER_PRESETS.get(env_name)
    if preset is not None:
        default_label, default_tone = preset
    else:
        default_label = _clean_env_banner_text(environment).upper() or "DEV"
        default_tone = "neutral"
    label = _clean_env_banner_text(label_override) or default_label
    tone = str(tone_override or "").strip().lower()
    if tone not in ENV_BANNER_TONES:
        tone = default_tone
    return {"environment_label": label, "environment_tone": tone}


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(BACKEND_ROOT / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    database_url: str = (
        "postgresql+psycopg://orchestrator:change-me@127.0.0.1:5432/orchestrator"
    )
    api_host: str = "0.0.0.0"
    api_port: int = 8765
    cors_origins: str = "http://127.0.0.1:43123,http://localhost:43123"
    # ARCHITECTURE-LOCK requires a 1–2s poll. 2s is the concrete default:
    # a whole number of seconds, and still well under the heartbeat interval.
    worker_poll_interval_seconds: float = 2
    worker_retry_seconds: float = 5
    # SIGTERM/SIGINT stops new claims and waits up to this long for in-flight
    # node slots before the process exits; their leases then expire for the
    # next worker to recover.
    worker_shutdown_grace_seconds: float = Field(default=10, ge=0, le=300)
    # How often a live worker refreshes heartbeat_at while it executes a run.
    # Keep this shorter than worker_stale_timeout_seconds.
    worker_heartbeat_interval_seconds: float = 5
    # A running run with no heartbeat, or an older heartbeat, is stale.
    worker_stale_timeout_seconds: float = 60
    # How often the worker walks data/work/files for orphaned run directories
    # whose run row no longer exists. 0 walks on every poll. The walk is a
    # filesystem listing plus one query, so the default keeps it off the 2 s lane.
    run_directory_sweep_seconds: float = Field(default=60, ge=0)
    log_dir: str = "logs"
    # Retention for finished runs only (success, failed, cancelled). Days,
    # default 30; 0 keeps that side forever. The worker sweeps once at
    # startup and at most once an hour after that.
    attempt_xcom_retention_days: int = Field(default=30, ge=0)
    attempt_log_retention_days: int = Field(default=30, ge=0)
    # Retention for finished runs (success, failed, cancelled) whose
    # finished_at is older than this many days. 0 (the default) keeps run
    # history forever. When > 0 the sweep deletes those runs with their
    # attempts, XCom rows, dependency rows, input files, schedule fires, and
    # log directories; audits stay untouched.
    run_history_retention_days: int = Field(default=0, ge=0)
    # Fernet key. Empty means the process creates backend/data/credential.key.
    # Operators never read this value.
    credential_key: str = ""
    # Legacy fallback deadline in all modes. 0 means no deadline: an operator
    # runs until it finishes or its node sets ``config.timeout_seconds``.
    operator_timeout_seconds: float = 0
    # Upper clamp for any non-zero node/default/legacy deadline.
    operator_timeout_max_seconds: float = Field(default=86400, gt=0, le=86400)
    # Node-level concurrency flag. 1 (the default) makes new formal and
    # scheduled runs snapshot node_mode=1 and execute through the node
    # executor. Set it to 0 for the legacy sequential executor as an
    # emergency rollback; debug, try-run, and dry-run always stay sequential.
    node_level_concurrency: int = Field(default=1, ge=0, le=1)
    node_max_parallel_per_run: int = Field(default=4, ge=1, le=64)
    worker_node_slots: int = Field(default=4, ge=1, le=64)
    node_max_parallel_global: int = Field(default=16, ge=1, le=1024)
    node_lease_ttl_seconds: int = Field(default=60, ge=5, le=3600)
    node_heartbeat_interval_seconds: int = Field(default=5, ge=1, le=300)
    node_cancel_poll_ms: int = Field(default=200, ge=50, le=2000)
    cancel_kill_grace_seconds: int = Field(default=2, ge=0, le=60)
    timeout_kill_grace_seconds: int = Field(default=1, ge=0, le=60)
    node_default_timeout_seconds: int = Field(default=0, ge=0, le=86400)
    node_default_max_retries: int = Field(default=0, ge=0, le=5)
    # Wait before each retry. 0 keeps the immediate-retry behaviour; the
    # upper bound is 24 hours and a node config value overrides the default.
    node_default_retry_delay_seconds: int = Field(default=0, ge=0, le=86400)
    # Ceiling for one retry wait when exponential backoff is on (or a node
    # delay is configured above it).
    node_retry_max_delay_seconds: int = Field(default=3600, ge=1, le=86400)
    node_run_stall_seconds: int = Field(default=300, ge=30, le=86400)
    operator_rlimit_as_bytes: int = Field(default=1073741824, gt=0)
    operator_rlimit_nofile: int = Field(default=256, gt=0)
    operator_rlimit_fsize_bytes: int = Field(default=33554432, gt=0)
    # Process budget for one operator UID (RLIMIT_NPROC), a fork-bomb guard.
    # 0 disables the limit. The limit is per real UID, so every operator that
    # runs as the same account shares it.
    operator_max_procs: int = Field(default=256, ge=0)
    operator_log_max_bytes: int = Field(default=10485760, gt=0)
    operator_workdir_root: str = Field(default="data/work", min_length=1)
    # Unprivileged account that runs every task-node subprocess. The Docker
    # stack sets ``taskrunner``; unset keeps the historical local behaviour.
    # The child gets this account's uid, primary gid, and no extra groups, so
    # it cannot read the worker's /proc/<pid>/environ or credential.key.
    operator_run_as_user: str = ""
    # The http operator resolves its target before connecting and refuses a
    # private, loopback, link-local, or reserved address, so a task cannot
    # reach an internal service or a cloud metadata endpoint. Turn this on only
    # for a deployment that legitimately calls internal hosts.
    http_operator_allow_private_networks: bool = False
    # Comma-separated hostnames, IPs, or CIDRs that stay reachable even when
    # private networks are refused (for example ``postgres,10.0.0.0/8``).
    http_operator_allowed_hosts: str = ""
    # Read-only root for ``python``/``python_branch`` Script file mode. The
    # Docker stack mounts a host folder here; a relative path is resolved from
    # the backend working directory. Inline mode never reads this folder.
    python_scripts_dir: str = Field(default="/scripts", min_length=1)
    # Read-only root for custom operator plugins. Empty or a missing directory
    # simply means no custom operators are loaded.
    taskops_plugins_dir: str = ""
    # A plugin MANIFEST is parsed in a separate interpreter. This is the hard
    # wall-clock deadline for that probe; a slower plugin is reported as an
    # error instead of delaying the catalog.
    plugin_manifest_timeout_seconds: float = Field(default=5, gt=0, le=60)
    # Seats per Data Source or Host when its max_concurrency is unset.
    connection_max_concurrency_default: int = 10
    # Deployment label. Outside LOCAL_ENVIRONMENTS the API and worker refuse
    # to start unless SECRET_KEY is a long random value. It also drives the
    # public UI environment badge unless ENV_BANNER_LABEL/TONE override it.
    environment: str = "development"
    # Optional public UI environment badge override (for example UAT, PROD,
    # STAGING). Empty infers the label from ENVIRONMENT.
    env_banner_label: str = ""
    # Optional badge palette override: red, amber, blue, or neutral. Empty
    # (or an unrecognized value) infers the tone from ENVIRONMENT.
    env_banner_tone: str = ""
    # Signs session token hashes. At least 32 random characters outside local
    # development; the development default is rejected at startup elsewhere.
    secret_key: str = "dev-secret"
    # Optional dedicated bearer token for GET /metrics. Empty disables it; a
    # Global Admin session or an authorized service-account token still works.
    metrics_auth_token: str = ""
    # Public base URL of the TaskOps UI (for example https://taskops.example).
    # Empty omits clickable run links from failure alert email and webhook
    # payloads.
    public_base_url: str = ""
    # A login session is rejected once it is this old, even with activity.
    session_absolute_ttl_hours: int = Field(default=12, gt=0)
    # A login session is rejected after this long without a request.
    session_idle_timeout_minutes: int = Field(default=60, gt=0)
    # Invalid sessions are deleted once they have been invalid this many days.
    # 0 deletes them at the next sweep.
    session_purge_grace_days: int = Field(default=7, ge=0)
    # Login failure rate limit: this many failures for one username or one
    # client IP inside the window make the next attempt return 429.
    login_failure_limit: int = Field(default=5, ge=1)
    login_failure_window_minutes: int = Field(default=15, ge=1)
    # PostgreSQL connection pool. pool_recycle is seconds.
    db_pool_size: int = Field(default=5, gt=0)
    db_max_overflow: int = Field(default=10, ge=0)
    db_pool_timeout: int = Field(default=30, gt=0)
    db_pool_recycle_seconds: int = Field(default=1800, ge=0)
    # Exactly one local emergency admin. The password is hashed on first boot.
    local_admin_username: str = "admin"
    local_admin_password: str = ""
    # Empty LDAP_URL disables directory login. Allowlisted, pre-provisioned,
    # or already active LDAP users sign in directly without group mapping.
    ldap_url: str = ""
    ldap_base_dn: str = ""
    ldap_user_dn_template: str = "uid={username},{base}"
    ldap_group_attribute: str = "memberOf"
    ldap_bind_dn: str = ""
    ldap_bind_password: str = ""
    # Optional Oracle Instant Client paths for Thick mode (required for legacy
    # Oracle 11g / <12.1 servers). Empty keeps python-oracledb in Thin mode.
    oracle_client_lib_dir: str = ""
    oracle_client_config_dir: str = ""

    @model_validator(mode="after")
    def validate_node_concurrency(self) -> "Settings":
        """Reject combinations the node executor cannot honour.

        Values outside their individual ranges are already rejected by
        ``Field``. These two cross-field checks are the ADR's startup rules.
        """
        if self.node_heartbeat_interval_seconds >= self.node_lease_ttl_seconds:
            raise ValueError(
                "NODE_HEARTBEAT_INTERVAL_SECONDS must be less than NODE_LEASE_TTL_SECONDS"
            )
        if self.node_max_parallel_per_run > self.node_max_parallel_global:
            raise ValueError(
                "NODE_MAX_PARALLEL_PER_RUN must not exceed NODE_MAX_PARALLEL_GLOBAL"
            )
        return self

    @property
    def node_level_concurrency_enabled(self) -> bool:
        return self.node_level_concurrency == 1

    def cors_origin_list(self) -> list[str]:
        return [item.strip() for item in self.cors_origins.split(",") if item.strip()]

    def sqlalchemy_url(self) -> str:
        """Return the PostgreSQL URL, refusing any other dialect at startup."""
        url = self.database_url.strip()
        if not url.startswith("postgresql"):
            raise ValueError(
                "DATABASE_URL must be a PostgreSQL URL such as "
                "postgresql+psycopg://orchestrator:change-me@127.0.0.1:5432/orchestrator; "
                "SQLite is no longer supported"
            )
        return url

    def operator_workdir_path(self) -> Path:
        root = Path(self.operator_workdir_root)
        if not root.is_absolute():
            root = BACKEND_ROOT / root
        return Path(os.path.realpath(root))

    def is_development_environment(self) -> bool:
        """True when ENVIRONMENT is one of the local/test/CI names."""
        return self.environment.strip().lower() in LOCAL_ENVIRONMENTS

    def env_banner(self) -> dict[str, str]:
        """Return the public, non-sensitive display metadata for the UI badge."""
        return resolve_env_banner(
            self.environment,
            self.env_banner_label,
            self.env_banner_tone,
        )

    def insecure_secret_key(self) -> bool:
        """True when a non-local deployment uses an unsafe signing key.

        A key is insecure when it is empty/whitespace, still a known
        placeholder (``dev-secret`` or ``change-me``, case-insensitive), or
        shorter than 32 characters. Local environments are always accepted so
        development and the test suite keep their defaults.
        """
        if self.is_development_environment():
            return False
        secret = self.secret_key.strip()
        return (
            len(secret) < MIN_SECRET_KEY_LENGTH
            or secret.lower() in INSECURE_SECRET_KEYS
        )


def validate_secret_key(settings: Settings) -> None:
    """Fail fast instead of starting a non-development deployment insecurely."""
    if not settings.insecure_secret_key():
        return
    raise RuntimeError(
        "Refusing to start with an insecure SECRET_KEY for "
        f"ENVIRONMENT={settings.environment!r}: set SECRET_KEY to a random "
        f"value of at least {MIN_SECRET_KEY_LENGTH} characters that is not "
        "'dev-secret' or 'change-me'."
    )


def log_insecure_cors_warning(settings: Settings) -> None:
    """Warn when a non-development deployment allows every CORS origin."""
    if settings.is_development_environment():
        return
    if "*" in settings.cors_origin_list():
        logger.warning(
            "CORS_ORIGINS allows any origin ('*') while ENVIRONMENT=%s; "
            "any website can call the API from a browser. List the trusted "
            "frontend origins explicitly.",
            settings.environment,
        )


@lru_cache
def get_settings() -> Settings:
    return Settings()
