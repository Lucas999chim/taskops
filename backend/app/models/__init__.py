"""导入即注册全部表。"""

from app.models.attempt import LOG_PATH_TEMPLATE, Attempt
from app.models.audit import Audit, AuditAppendOnlyError
from app.models.base import Base
from app.models.dag import DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM, Dag
from app.models.dag_version import OPERATORS, DagVersion
from app.models.data_source import DataSource
from app.models.host import Host
from app.models.role_mapping import PRODUCT_ROLE, RoleMapping, RoleName
from app.models.run import (
    CLEAR_BLOCKED_STATUSES,
    CLEAR_CASCADE_DEFAULT,
    CLEAR_CONFIRM_TEXT,
    Run,
    RunStatus,
)

__all__ = [
    "DEFAULT_PASS_OUTPUT_TO_DOWNSTREAM",
    "OPERATORS",
    "LOG_PATH_TEMPLATE",
    "CLEAR_CONFIRM_TEXT",
    "CLEAR_CASCADE_DEFAULT",
    "CLEAR_BLOCKED_STATUSES",
    "PRODUCT_ROLE",
    "Attempt",
    "Audit",
    "AuditAppendOnlyError",
    "Base",
    "Dag",
    "DagVersion",
    "DataSource",
    "Host",
    "RoleMapping",
    "RoleName",
    "Run",
    "RunStatus",
]
