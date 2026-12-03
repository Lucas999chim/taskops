"""Sanitize the HTML the email operators store and show.

nh3 (an ammonia binding) keeps only basic formatting tags and links limited to
http, https, and mailto. Every write path runs ``sanitize_definition_html``
before a definition is stored, and the version and draft payloads sanitize
again on read so a row from before this rule cannot reach the browser raw.
The frontend repeats the same allowlist with DOMPurify before rendering.
"""

from __future__ import annotations

import nh3

EMAIL_TAGS = frozenset(
    {
        "p",
        "br",
        "b",
        "strong",
        "i",
        "em",
        "u",
        "ul",
        "ol",
        "li",
        "a",
        "blockquote",
        "code",
        "pre",
    }
)
EMAIL_ATTRIBUTES = {"a": frozenset({"href"})}
EMAIL_URL_SCHEMES = frozenset({"http", "https", "mailto"})


def sanitize_body_html(html: str) -> str:
    """Strip everything outside the email allowlist from one HTML fragment.

    Links keep only http, https, and mailto hrefs; relative, protocol-relative,
    javascript, and data URLs lose the attribute. Script, style, iframe, svg,
    img, and on* attributes are removed, and their content with them.
    """
    return nh3.clean(
        html,
        tags=EMAIL_TAGS,
        attributes=EMAIL_ATTRIBUTES,
        url_schemes=EMAIL_URL_SCHEMES,
        url_relative="deny",
        link_rel=None,
    )


def sanitize_definition_html(definition: dict | None) -> dict | None:
    """Return a copy of ``definition`` with every string ``body_html`` cleaned."""
    if definition is None:
        return None
    return _walk(definition)


def _walk(value: object) -> object:
    if isinstance(value, dict):
        return {
            key: sanitize_body_html(item) if key == "body_html" and isinstance(item, str) else _walk(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [_walk(item) for item in value]
    return value
