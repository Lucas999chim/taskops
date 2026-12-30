"""Role checks for the locked matrix.

viewer reads published tasks and their own runs, logs, and audit rows.
operator may also trigger a published task and cancel or clear their own runs.
developer may configure tasks, data sources, and hosts, and publish versions.
developer does not manage another user's runs.
admin may manage users and allowlist, cancel or clear any run, and read every audit.
Business writes stay append-only. Only admin may purge audit rows.

Machine actors set service_account_id and auth_source "service". Their role
string is not listed in CAPABILITIES; task authorization resolves the live
permissions of the RbacRole bound to the service account on tasks explicitly
granted to the account.
"""

from __future__ import annotations

from dataclasses import dataclass

CAPABILITIES: dict[str, frozenset[str]] = {
    "read_tasks": frozenset({"viewer", "operator", "developer", "admin", "user"}),
    "write_tasks": frozenset({"developer", "admin", "user"}),
    "read_runs": frozenset({"viewer", "operator", "developer", "admin", "user"}),
    "trigger": frozenset({"operator", "developer", "admin", "user"}),
    "read_connections": frozenset({"developer", "admin"}),
    "write_connections": frozenset({"developer", "admin"}),
    "read_audit": frozenset({"viewer", "operator", "developer", "admin", "user"}),
    "manage_roles": frozenset({"admin"}),
    "complete_run": frozenset({"admin"}),
    "purge_audit": frozenset({"admin"}),
}

_ROLE_ORDER = ("admin", "developer", "operator", "viewer")


@dataclass(frozen=True)
class Actor:
    username: str
    role: str
    auth_source: str
    service_account_id: int | None = None
    # True only for the built-in local admin or an account flagged as global
    # admin in ``user_identities``. Task-scoped permissions never set this flag.
    is_global_admin: bool = False
    # LDAP group claims captured at login for diagnostic/audit context.
    ldap_groups: tuple[str, ...] = ()
    local_user_id: int | None = None


def can(role: str, capability: str) -> bool:
    return role in CAPABILITIES[capability]


def sees_all_runs(role: str) -> bool:
    return role == "admin"


def sees_unpublished(role: str) -> bool:
    return role in {"developer", "admin"}


def can_mutate_run(role: str, username: str, triggered_by: str | None) -> bool:
    if role == "admin":
        return True
    return role in {"operator", "developer"} and triggered_by == username
