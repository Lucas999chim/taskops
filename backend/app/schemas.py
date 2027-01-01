"""Request bodies for the run slice."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    Strict,
    StrictBool,
    StrictInt,
    field_validator,
)

from app.models.dag import DEFAULT_CONCURRENCY, DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM
from app.models.run import CLEAR_CASCADE_DEFAULT
from app.services.connection_extra import validate_connection_extra
from app.services.http_call import HttpBaseInvalid, require_base_url
from app.services.jdbc_url import require_jdbc_url
from app.services.mail_address import MailboxInvalid, require_mailbox
from app.services.passwords import PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH
from app.services.smtp_session import SmtpHostInvalid, require_smtp_host
from app.services.sql_driver import normalize_driver_name


def _parse_extra(kind: Literal["data_source", "host"]):
    def parse(value: object) -> dict[str, Any] | None:
        if value is None:
            return None
        return validate_connection_extra(value, kind=kind)

    return parse


DataSourceExtra = Annotated[
    dict[str, Any] | None,
    BeforeValidator(_parse_extra("data_source")),
]
HostExtra = Annotated[dict[str, Any] | None, BeforeValidator(_parse_extra("host"))]
UnvalidatedInputs = Any
INT4_MAX = 2_147_483_647
Int4Positive = Annotated[int, Field(ge=1, le=INT4_MAX)]
StrictPositiveInt = Annotated[int, Strict(), Field(ge=1, le=INT4_MAX)]


class DagCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    description: str | None = None
    concurrency: int = Field(default=DEFAULT_CONCURRENCY, ge=1, le=INT4_MAX)
    pass_output_to_downstream: bool = DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM
    folder_id: int | None = Field(default=None, ge=1, le=INT4_MAX)


class DagUpdate(BaseModel):
    """Patch a task. Every field is optional; only sent fields apply."""

    name: str | None = Field(default=None, min_length=1, max_length=255)
    description: str | None = None
    concurrency: int | None = Field(default=None, ge=1, le=INT4_MAX)
    folder_id: int | None = Field(default=None, ge=1, le=INT4_MAX)
    is_enabled: StrictBool | None = None

    @field_validator("description")
    @classmethod
    def strip_description(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = value.strip()
        return stripped or None


class DagVersionCreate(BaseModel):
    definition: dict = Field(default_factory=lambda: {"nodes": [], "edges": []})
    # Publish and promote the new version to active. Defaults to true so
    # existing API callers keep their previous "publish runs it" behaviour.
    set_active: bool = True


class DraftWrite(BaseModel):
    """Canvas draft. This does not publish a version."""

    definition: dict


class TaskImportRequest(BaseModel):
    """Portable task JSON import.

    Accepts the export document either wrapped in ``document`` or spread at the
    top level, together with the target name/folder and the dry-run switch.
    Graph and metadata validation happens in the transfer service so wrapped
    and flat payloads share one code path.
    """

    document: dict[str, Any] | None = None
    schema_version: Any = None
    exported_at: Any = None
    task: Any = None
    definition: Any = None
    connection_refs: Any = None
    failure_alerts: Any = None
    name: str | None = None
    folder_id: int | None = Field(default=None, ge=1, le=INT4_MAX)
    dry_run: bool = False

    def export_document(self) -> dict[str, Any]:
        if self.document is not None:
            return self.document
        return {
            "schema_version": self.schema_version,
            "exported_at": self.exported_at,
            "task": self.task,
            "definition": self.definition,
            "connection_refs": self.connection_refs,
            "failure_alerts": self.failure_alerts,
        }


class TaskCloneRequest(BaseModel):
    """Clone a task's active or draft definition into a new Draft task."""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=255)
    folder_id: int | None = Field(default=None, ge=1, le=INT4_MAX)
    source: Literal["active", "draft"] = "active"


class FailureAlertsWrite(BaseModel):
    """Per-task failure alert settings.

    Accepts the flattened shape used by the API and UI, plus the legacy nested
    ``alert_config`` shape and ``alert_smtp_connection_id`` /
    ``alert_http_connection_id`` aliases so integrations can use either form.
    """

    model_config = ConfigDict(extra="forbid")

    alert_on_failure: bool = False
    email_enabled: bool = False
    email_to: list[str] | str | None = None
    email_cc: list[str] | str | None = None
    email_bcc: list[str] | str | None = None
    webhook_enabled: bool = False
    webhook_path: str | None = None
    smtp_connection_id: StrictPositiveInt | None = None
    http_connection_id: StrictPositiveInt | None = None
    alert_smtp_connection_id: StrictPositiveInt | None = None
    alert_http_connection_id: StrictPositiveInt | None = None
    alert_config: dict[str, Any] | None = None
    sla_seconds: StrictInt | None = Field(default=None, ge=1, le=INT4_MAX)

    @field_validator("alert_config", mode="before")
    @classmethod
    def _check_alert_config(cls, value: object) -> object:
        if value is None:
            return None
        if not isinstance(value, dict):
            raise ValueError("alert_config must be an object")
        return value

    def normalized(self) -> dict[str, Any]:
        """Merge nested ``alert_config`` and aliases into one canonical shape."""
        config = self.alert_config or {}
        if not isinstance(config, dict):
            raise ValueError("alert_config must be an object")

        def pick(name: str, nested: str | None = None) -> Any:
            if name in self.model_fields_set:
                return getattr(self, name)
            nested_name = nested or name
            if nested_name in config:
                return config[nested_name]
            return getattr(self, name)

        def pick_bool(name: str) -> bool:
            value = pick(name)
            if not isinstance(value, bool):
                raise ValueError(f"{name} must be a boolean")
            return value

        def pick_connection(primary: str, alias: str) -> int | None:
            top_primary = primary in self.model_fields_set
            top_alias = alias in self.model_fields_set
            nested_primary = primary in config
            nested_alias = alias in config
            primary_value = getattr(self, primary)
            alias_value = getattr(self, alias)
            chosen: list[int | None] = []
            if top_primary:
                chosen.append(primary_value)
            if top_alias:
                chosen.append(alias_value)
            if nested_primary:
                nested_value = config.get(primary)
                if nested_value is not None and (
                    isinstance(nested_value, bool) or not isinstance(nested_value, int)
                ):
                    raise ValueError(f"{primary} must be an integer")
                chosen.append(nested_value)
            if nested_alias:
                nested_value = config.get(alias)
                if nested_value is not None and (
                    isinstance(nested_value, bool) or not isinstance(nested_value, int)
                ):
                    raise ValueError(f"{alias} must be an integer")
                chosen.append(nested_value)
            if not chosen:
                return None
            first = chosen[0]
            if any(value != first for value in chosen[1:]):
                raise ValueError(f"{primary} and {alias} disagree")
            if first is not None and not 1 <= first <= INT4_MAX:
                raise ValueError(f"{primary} must be between 1 and {INT4_MAX}")
            return first

        email_to = pick("email_to")
        email_cc = pick("email_cc")
        email_bcc = pick("email_bcc")
        if email_to is None:
            email_to = []
        if email_cc is None:
            email_cc = []
        if email_bcc is None:
            email_bcc = []
        webhook_path = pick("webhook_path")
        if webhook_path is None:
            webhook_path = ""
        sla_seconds = pick("sla_seconds")
        if sla_seconds is not None:
            if isinstance(sla_seconds, bool) or not isinstance(sla_seconds, int):
                raise ValueError(
                    "sla_seconds must be an integer number of seconds or null"
                )
            if not 1 <= sla_seconds <= INT4_MAX:
                raise ValueError(
                    f"sla_seconds must be between 1 and {INT4_MAX}"
                )
        return {
            "alert_on_failure": pick_bool("alert_on_failure"),
            "sla_seconds": sla_seconds,
            "email_enabled": pick_bool("email_enabled"),
            "email_to": email_to,
            "email_cc": email_cc,
            "email_bcc": email_bcc,
            "webhook_enabled": pick_bool("webhook_enabled"),
            "webhook_path": webhook_path,
            "smtp_connection_id": pick_connection(
                "smtp_connection_id", "alert_smtp_connection_id"
            ),
            "http_connection_id": pick_connection(
                "http_connection_id", "alert_http_connection_id"
            ),
        }


class DebugCreate(BaseModel):
    definition: dict | None = None
    dag_version_id: int | None = Field(default=None, ge=1, le=INT4_MAX)
    inputs: UnvalidatedInputs = None


class DryRunCreate(DebugCreate):
    """Same version choice as debug: canvas, a version id, or the latest published."""


class TryRunCreate(BaseModel):
    node_id: str = Field(min_length=1, max_length=255)
    definition: dict | None = None
    dag_version_id: int | None = Field(default=None, ge=1, le=INT4_MAX)
    inputs: UnvalidatedInputs = None


class ScheduleWrite(BaseModel):
    enabled: bool = False
    cron: str | None = Field(default=None, max_length=128)
    daily_time: str | None = Field(default=None, max_length=8)
    timezone: str | None = Field(default=None, max_length=64)
    catch_up: bool = True
    start: str | None = Field(default=None, max_length=32)
    end: str | None = Field(default=None, max_length=32)


class TriggerCreate(BaseModel):
    # Ignored. The stored actor is the logged-in user.
    triggered_by: str | None = Field(default=None, max_length=255)
    dag_version_id: int | None = Field(default=None, ge=1, le=INT4_MAX)
    inputs: UnvalidatedInputs = None

    @field_validator("triggered_by")
    @classmethod
    def strip_actor(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = value.strip()
        return stripped or None


class CompleteCreate(BaseModel):
    status: Literal["success", "failed"]


class DataSourceCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    jdbc_url: str = Field(min_length=1, max_length=1024)
    driver: str | None = Field(default=None, max_length=255)
    username: str | None = Field(default=None, max_length=255)
    # Accepted on write, encrypted before insert, never returned.
    password: str | None = Field(default=None, max_length=1024)
    extra: DataSourceExtra = None
    max_concurrency: int | None = Field(default=None, ge=1, le=INT4_MAX)
    team_id: StrictPositiveInt | None = None

    @field_validator("jdbc_url")
    @classmethod
    def check_jdbc_url(cls, value: str) -> str:
        return require_jdbc_url(value)

    @field_validator("driver")
    @classmethod
    def check_driver(cls, value: str | None) -> str | None:
        return normalize_driver_name(value)


class DataSourceUpdate(BaseModel):
    """Partial update. Omitted fields stay as they are. ``extra: null`` clears it."""

    name: str | None = Field(default=None, min_length=1, max_length=255)
    jdbc_url: str | None = Field(default=None, min_length=1, max_length=1024)
    driver: str | None = Field(default=None, max_length=255)
    username: str | None = Field(default=None, max_length=255)
    password: str | None = Field(default=None, max_length=1024)
    extra: DataSourceExtra = None
    max_concurrency: int | None = Field(default=None, ge=1, le=INT4_MAX)
    team_id: StrictPositiveInt | None = None

    @field_validator("jdbc_url")
    @classmethod
    def check_jdbc_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return require_jdbc_url(value)

    @field_validator("driver")
    @classmethod
    def check_driver(cls, value: str | None) -> str | None:
        return normalize_driver_name(value)


class DataSourceTest(BaseModel):
    """Draft connectivity check. Never stored; blanks reuse the scoped row's secret."""

    connection_id: StrictPositiveInt | None = None
    jdbc_url: str = Field(min_length=1, max_length=1024)
    driver: str | None = Field(default=None, max_length=255)
    username: str | None = Field(default=None, max_length=255)
    password: str | None = Field(default=None, max_length=1024)
    extra: DataSourceExtra = None

    @field_validator("jdbc_url")
    @classmethod
    def check_jdbc_url(cls, value: str) -> str:
        return require_jdbc_url(value)

    @field_validator("driver")
    @classmethod
    def check_driver(cls, value: str | None) -> str | None:
        return normalize_driver_name(value)


class HostCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    hostname: str = Field(min_length=1, max_length=255)
    port: int = Field(default=22, ge=1, le=65535)
    username: str | None = Field(default=None, max_length=255)
    # Accepted on write, encrypted before insert, never returned.
    password: str | None = Field(default=None, max_length=8192)
    private_key: str | None = Field(default=None, max_length=65536)
    extra: HostExtra = None
    max_concurrency: int | None = Field(default=None, ge=1, le=INT4_MAX)
    team_id: StrictPositiveInt | None = None


class HostUpdate(BaseModel):
    """Partial update. Omitted fields stay as they are. ``extra: null`` clears it."""

    name: str | None = Field(default=None, min_length=1, max_length=255)
    hostname: str | None = Field(default=None, min_length=1, max_length=255)
    port: int | None = Field(default=None, ge=1, le=65535)
    username: str | None = Field(default=None, max_length=255)
    password: str | None = Field(default=None, max_length=8192)
    private_key: str | None = Field(default=None, max_length=65536)
    extra: HostExtra = None
    max_concurrency: int | None = Field(default=None, ge=1, le=INT4_MAX)
    team_id: StrictPositiveInt | None = None


class HostTest(BaseModel):
    """Draft SSH connectivity check. Never stored; blanks reuse the scoped row's secret."""

    connection_id: StrictPositiveInt | None = None
    hostname: str = Field(min_length=1, max_length=255)
    port: int = Field(default=22, ge=1, le=65535)
    username: str | None = Field(default=None, max_length=255)
    password: str | None = Field(default=None, max_length=8192)
    private_key: str | None = Field(default=None, max_length=65536)
    extra: HostExtra = None


class HttpConnectionCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    base_url: str = Field(min_length=1, max_length=1024)
    username: str | None = Field(default=None, max_length=255)
    password: str | None = Field(default=None, max_length=8192)
    max_concurrency: int | None = Field(default=None, ge=1, le=INT4_MAX)
    team_id: StrictPositiveInt | None = None

    @field_validator("base_url")
    @classmethod
    def check_base_url(cls, value: str) -> str:
        return _http_base(value)


class HttpConnectionUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    base_url: str | None = Field(default=None, min_length=1, max_length=1024)
    username: str | None = Field(default=None, max_length=255)
    password: str | None = Field(default=None, max_length=8192)
    max_concurrency: int | None = Field(default=None, ge=1, le=INT4_MAX)
    team_id: StrictPositiveInt | None = None

    @field_validator("base_url")
    @classmethod
    def check_base_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _http_base(value)


def _http_base(value: str) -> str:
    try:
        return require_base_url(value)
    except HttpBaseInvalid as exc:
        raise ValueError(exc.reason) from None


class HttpConnectionTest(BaseModel):
    """Draft HTTP connectivity check. Never stored; blanks reuse the scoped row's secret."""

    connection_id: StrictPositiveInt | None = None
    base_url: str = Field(min_length=1, max_length=1024)
    username: str | None = Field(default=None, max_length=255)
    password: str | None = Field(default=None, max_length=8192)

    @field_validator("base_url")
    @classmethod
    def check_base_url(cls, value: str) -> str:
        return _http_base(value)


class SmtpConnectionCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    host: str = Field(min_length=1, max_length=255)
    port: int = Field(default=587, ge=1, le=65535)
    security: Literal["starttls", "ssl", "none"] = "starttls"
    username: str | None = Field(default=None, max_length=255)
    password: str | None = Field(default=None, max_length=8192)
    from_address: str = Field(min_length=1, max_length=320)
    max_concurrency: int | None = Field(default=None, ge=1, le=INT4_MAX)
    team_id: StrictPositiveInt | None = None

    @field_validator("host")
    @classmethod
    def check_host(cls, value: str) -> str:
        return _smtp_host(value)

    @field_validator("from_address")
    @classmethod
    def check_from_address(cls, value: str) -> str:
        return _smtp_mailbox(value)


class SmtpConnectionTest(BaseModel):
    """Draft SMTP connectivity check. Never stored; blanks reuse the scoped row's secret."""

    connection_id: StrictPositiveInt | None = None
    host: str = Field(min_length=1, max_length=255)
    port: int = Field(default=587, ge=1, le=65535)
    security: Literal["starttls", "ssl", "none"] = "starttls"
    username: str | None = Field(default=None, max_length=255)
    password: str | None = Field(default=None, max_length=8192)
    from_address: str = Field(min_length=1, max_length=320)

    @field_validator("host")
    @classmethod
    def check_host(cls, value: str) -> str:
        return _smtp_host(value)

    @field_validator("from_address")
    @classmethod
    def check_from_address(cls, value: str) -> str:
        return _smtp_mailbox(value)


class VariableCreate(BaseModel):
    key: str = Field(min_length=1, max_length=128)
    value: str = Field(max_length=65536)
    is_secret: bool = False
    description: str = Field(default="", max_length=4096)
    team_id: StrictPositiveInt | None = None

    @field_validator("key")
    @classmethod
    def check_key(cls, value: str) -> str:
        from app.services.variables import valid_key

        if not valid_key(value):
            raise ValueError("key must match [A-Za-z_][A-Za-z0-9_]*")
        return value


class VariableUpdate(BaseModel):
    """Partial update. Omitted fields stay as they are; an omitted ``value``
    keeps the stored secret ciphertext intact."""

    value: str | None = Field(default=None, max_length=65536)
    is_secret: bool | None = None
    description: str | None = Field(default=None, max_length=4096)
    team_id: StrictPositiveInt | None = None


class SmtpConnectionUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    host: str | None = Field(default=None, min_length=1, max_length=255)
    port: int | None = Field(default=None, ge=1, le=65535)
    security: Literal["starttls", "ssl", "none"] | None = None
    username: str | None = Field(default=None, max_length=255)
    password: str | None = Field(default=None, max_length=8192)
    from_address: str | None = Field(default=None, min_length=1, max_length=320)
    max_concurrency: int | None = Field(default=None, ge=1, le=INT4_MAX)
    team_id: StrictPositiveInt | None = None

    @field_validator("host")
    @classmethod
    def check_host(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _smtp_host(value)

    @field_validator("from_address")
    @classmethod
    def check_from_address(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _smtp_mailbox(value)


def _smtp_host(value: str) -> str:
    try:
        return require_smtp_host(value)
    except SmtpHostInvalid as exc:
        raise ValueError(exc.reason) from None


def _smtp_mailbox(value: str) -> str:
    try:
        return require_mailbox(value)
    except MailboxInvalid as exc:
        raise ValueError(exc.reason) from None


Username = Annotated[str, Field(min_length=1, max_length=255)]


class LoginCreate(BaseModel):
    username: Username
    password: str = Field(min_length=1, max_length=1024)


class TokenExchange(BaseModel):
    client_id: str
    client_secret: str


class ServiceAccountCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    dag_ids: list[Int4Positive] = Field(default_factory=list)
    role_id: int | None = Field(default=None, ge=1, le=2_147_483_647)

    @field_validator("name")
    @classmethod
    def strip_name(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("name is required")
        return stripped


class ServiceAccountUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    enabled: bool | None = None
    dag_ids: list[Int4Positive] | None = None
    role_id: int | None = Field(default=None, ge=1, le=2_147_483_647)

    @field_validator("name")
    @classmethod
    def strip_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = value.strip()
        if not stripped:
            raise ValueError("name is required")
        return stripped


class LoginWhitelistCreate(BaseModel):
    username: Username


class AuditPurgeCreate(BaseModel):
    # Rows with created_at strictly earlier than this instant are removed.
    before: datetime


class ClearCreate(BaseModel):
    confirm_text: str
    cascade: bool = CLEAR_CASCADE_DEFAULT
    node_id: str | None = None
    # Confirmed retry set. Omitted means the cascade plan. An empty list is refused.
    node_ids: list[str] | None = None
    actor: str = Field(default="developer", min_length=1, max_length=255)
    inputs: UnvalidatedInputs = None

    @field_validator("actor")
    @classmethod
    def strip_actor(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("actor is required")
        return stripped


class NodeRunTarget(BaseModel):
    model_config = ConfigDict(extra="forbid")

    run_id: int = Field(ge=1, le=INT4_MAX)
    node_id: str = Field(min_length=1, max_length=255)


class NodeRunFilter(BaseModel):
    """Structured filter shared by Node Runs list and batch select-all."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["formal", "debug", "dry"] = "formal"
    dag_id: int | None = Field(default=None, ge=1, le=INT4_MAX)
    dag_ids: list[Int4Positive] | None = None
    node: str | None = None
    operator: str | None = None
    operators: list[str] | None = None
    status: Literal[
        "queued",
        "running",
        "rescheduled",
        "success",
        "failed",
        "cancelled",
        "skipped",
    ] | None = None
    statuses: list[
        Literal[
            "queued",
            "running",
            "rescheduled",
            "success",
            "failed",
            "cancelled",
            "skipped",
        ]
    ] | None = None
    trigger: Literal["scheduled", "manual"] | None = None
    triggers: list[Literal["scheduled", "manual"]] | None = None
    started_from: datetime | None = None
    started_to: datetime | None = None


class NodeBatchClearCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    targets: list[NodeRunTarget] | None = None
    filter: NodeRunFilter | None = None
    include_downstream: bool = False
    dry_run: bool = False


class PythonSyntaxHint(BaseModel):
    model_config = ConfigDict(extra="forbid")

    line: int = Field(ge=1, le=INT4_MAX)
    message: str


class PythonSyntaxIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: str


class PythonSyntaxOut(BaseModel):
    model_config = ConfigDict(extra="forbid")

    hint: PythonSyntaxHint | None


class TeamCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)


class TeamUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=255)


class TeamMemberCreate(BaseModel):
    username: str = Field(min_length=1, max_length=255)
    is_team_admin: bool = False


class TeamMemberUpdate(BaseModel):
    is_team_admin: bool


class FolderCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)


class FolderUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=255)


class AclEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")

    subject_type: Literal["user", "team"]
    subject_id: str = Field(min_length=1, max_length=255)
    role_id: int = Field(ge=1, le=2_147_483_647)
    effect: Literal["allow", "deny"] = "allow"


class AclWrite(BaseModel):
    model_config = ConfigDict(extra="forbid")

    entries: list[AclEntry] = Field(default_factory=list)


class RoleCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    permissions: list[str] = Field(default_factory=list)


class RoleUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    permissions: list[str] | None = None


class LocalUserCreate(BaseModel):
    username: str = Field(min_length=1, max_length=255)
    password: str = Field(min_length=PASSWORD_MIN_LENGTH, max_length=PASSWORD_MAX_LENGTH)
    is_global_admin: bool = False
    team_ids: list[Int4Positive] = Field(default_factory=list)


class LocalUserUpdate(BaseModel):
    password: str | None = Field(
        default=None, min_length=PASSWORD_MIN_LENGTH, max_length=PASSWORD_MAX_LENGTH
    )
    is_global_admin: bool | None = None


class PasswordChange(BaseModel):
    """Self-service password change for a signed-in local account."""

    model_config = ConfigDict(extra="forbid")

    current_password: str = Field(max_length=PASSWORD_MAX_LENGTH)
    new_password: str = Field(min_length=PASSWORD_MIN_LENGTH, max_length=PASSWORD_MAX_LENGTH)


class UserIdentityUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    is_active: bool | None = None
    is_global_admin: bool | None = None


class AppearanceSettingsWrite(BaseModel):
    """Workspace name and tagline editable under Admin → Appearance."""

    model_config = ConfigDict(extra="forbid")

    workspace_name: str | None = Field(default=None, max_length=160)
    workspace_tagline: str | None = Field(default=None, max_length=320)


class ExamplesSettingWrite(BaseModel):
    """The Admin → Folders built-in examples switch."""

    show_builtin_examples: bool


class SchedulerMaintenanceWrite(BaseModel):
    """The Admin → System Health scheduler maintenance switch."""

    paused: bool
    reason: str = Field(default="", max_length=240)
    skip_missed_on_resume: bool = True
    block_manual_triggers: bool = False

    @field_validator("reason", mode="before")
    @classmethod
    def trim_reason(cls, value: object) -> object:
        # Trim before enforcing max_length so surrounding whitespace does not
        # reject an otherwise valid 240-character reason.
        return value.strip() if isinstance(value, str) else value


class ApiDocsOperationWrite(BaseModel):
    """One operation selected for the public API reference."""

    method: str = Field(min_length=1, max_length=16)
    path: str = Field(min_length=1, max_length=512)


class ApiDocsSettingWrite(BaseModel):
    """The complete public API documentation selection."""

    operations: list[ApiDocsOperationWrite]
