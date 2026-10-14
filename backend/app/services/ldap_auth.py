"""LDAP bind and group read.

Tests replace the directory with a double. A configured server is used only
when LDAP_URL is set. Group values must match RoleMapping.ldap_group exactly.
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

        template = settings.ldap_user_dn_template or "uid={username},{base}"
        user_dn = template.format(
            username=username,
            base=settings.ldap_base_dn,
        )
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
        attribute = settings.ldap_group_attribute or "memberOf"
        try:
            if connection.search(user_dn, "(objectClass=*)", attributes=[attribute]):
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
