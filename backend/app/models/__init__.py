"""Importing this package registers every table."""

from app.models.attempt import LOG_PATH_TEMPLATE, Attempt, AttemptReadOnlyError
from app.models.attempt_xcom import AttemptXcom
from app.models.audit import Audit, AuditAppendOnlyError
from app.models.audit_purge_guard import AUDIT_PURGE_GUARD_ID, AuditPurgeGuard
from app.models.auth_session import AuthSession
from app.models.access import (
    FolderAcl,
    LocalUser,
    RbacRole,
    TaskAcl,
    TaskFolder,
    Team,
    TeamMember,
)
from app.models.base import Base
from app.models.connection_slot import ConnectionSlot
from app.models.dag import DEFAULT_CONCURRENCY, DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM, Dag
from app.models.dag_version import OPERATORS, DagVersion
from app.models.data_source import DataSource
from app.models.design_lock import DesignLock
from app.models.host import Host
from app.models.http_connection import HttpConnection
from app.models.smtp_connection import SmtpConnection
from app.models.system_setting import SystemSetting
from app.models.local_admin import LocalAdmin
from app.models.login_failure import LoginFailure
from app.models.login_whitelist import LoginWhitelistEntry
from app.models.role_mapping import RoleMapping, RoleName
from app.models.run import (
    CLEAR_BLOCKED_STATUSES,
    CLEAR_CASCADE_DEFAULT,
    CLEAR_CONFIRM_TEXT,
    Run,
    RunStatus,
)
from app.models.run_input_file import RunInputFile
from app.models.run_node_dep import RunNodeDep
from app.models.runtime_counter import RUNTIME_COUNTER_ID, RuntimeCounter
from app.models.schedule_fire import ScheduleFire
from app.models.user_identity import UserIdentity
from app.models.variable import Variable
from app.models.service_account import (
    ServiceAccount,
    ServiceAccountGrant,
    ServiceAccountSecret,
    ServiceToken,
)
from app.models.worker_heartbeat import WorkerHeartbeat

__all__ = [
    "DEFAULT_CONCURRENCY",
    "DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM",
    "OPERATORS",
    "LOG_PATH_TEMPLATE",
    "RUNTIME_COUNTER_ID",
    "CLEAR_CONFIRM_TEXT",
    "CLEAR_CASCADE_DEFAULT",
    "CLEAR_BLOCKED_STATUSES",
    "AUDIT_PURGE_GUARD_ID",
    "Attempt",
    "AttemptReadOnlyError",
    "AttemptXcom",
    "Audit",
    "AuditAppendOnlyError",
    "AuditPurgeGuard",
    "Base",
    "ConnectionSlot",
    "Dag",
    "DagVersion",
    "DataSource",
    "DesignLock",
    "AuthSession",
    "FolderAcl",
    "Host",
    "HttpConnection",
    "LocalUser",
    "RbacRole",
    "SmtpConnection",
    "TaskAcl",
    "TaskFolder",
    "Team",
    "TeamMember",
    "LocalAdmin",
    "LoginFailure",
    "LoginWhitelistEntry",
    "RoleMapping",
    "RoleName",
    "Run",
    "RunInputFile",
    "RunNodeDep",
    "RunStatus",
    "RuntimeCounter",
    "ScheduleFire",
    "ServiceAccount",
    "ServiceAccountGrant",
    "ServiceAccountSecret",
    "ServiceToken",
    "SystemSetting",
    "UserIdentity",
    "Variable",
    "WorkerHeartbeat",
]
