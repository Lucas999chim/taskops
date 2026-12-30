"""LDAP bind and group read.

Tests replace the directory with a double. A configured server is used only
when LDAP_URL is set. Allowlisted, pre-provisioned, or existing active LDAP
users sign in directly; authorization uses `user_identities.is_global_admin`,
the LDAP allowlist, and Teams plus Folder/Task ACLs rather than group role
mappings.
"""

from __future__ import annotations

from typing import Protocol

from app.config import get_settings


class Directory(Protocol):
    def authenticate(self, username: str, password: str) -> list[str] | None:
        """Return group names after a successful bind. None means bad credentials."""


class LdapDirectory:
    def authenticate(self, username: str, password: str) -> list[str] | None:
        settings = get_settings()
        if not settings.ldap_url or not password or not username:
            return None
        import ldap3
        from ldap3.core.exceptions import LDAPException
        from ldap3.utils.dn import escape_rdn

        template = settings.ldap_user_dn_template or "uid={username},{base}"
        # The username is attacker-controlled. Escape it as one DN value so a
        # value such as ``admin,ou=other`` cannot add a second RDN.
        user_dn = template.format(
            username=escape_rdn(username),
            base=settings.ldap_base_dn,
        )
        attribute = settings.ldap_group_attribute or "memberOf"
        try:
            server = ldap3.Server(settings.ldap_url, get_info=ldap3.NONE)
            connection = ldap3.Connection(
                server,
                user=user_dn,
                password=password,
                auto_bind=True,
                read_only=True,
            )
        except LDAPException:
            return None
        groups: list[str] = []
        try:
            # The entry lookup asks for the user object, not for the optional
            # group attribute. An account without memberOf must authenticate
            # with no groups, not fail on an empty entries list.
            if connection.search(user_dn, "(objectClass=*)", attributes=[attribute]):
                if not connection.entries:
                    return []
                entry = connection.entries[0]
                values = entry[attribute].values if attribute in entry else []
                groups = [str(value) for value in values]
        except LDAPException:
            groups = []
        finally:
            connection.unbind()
        return groups


_override: Directory | None = None


def get_directory() -> Directory:
    if _override is not None:
        return _override
    return LdapDirectory()


def set_directory(directory: Directory | None) -> None:
    global _override
    _override = directory
