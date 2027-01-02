"""Centralized Variables: validation, serialization, and runtime resolution.

Plaintext exists only while resolving a run or answering a Python SDK broker
request. API payloads mask secrets, and audit detail never carries a value.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Literal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.access import Team
from app.models.dag import Dag
from app.models.variable import Variable
from app.services.secrets import CredentialError, decrypt_secret, encrypt_secret

# Matches ``xcom._NAME`` so the same keys work in ``{{ var.<key> }}`` and
# ``taskops.variable("<key>")``.
VARIABLE_KEY = re.compile(r"[A-Za-z_][A-Za-z0-9_]*\Z")
MAX_KEY_LENGTH = 128
SECRET_MASK = "••••••••"

_VAR_PLACEHOLDER = re.compile(
    r"\{\{\s*var\.(?P<var>[A-Za-z_][A-Za-z0-9_]*)\s*\}\}"
)

ScopeSource = Literal["team", "global"]


def valid_key(value: object) -> bool:
    return (
        isinstance(value, str)
        and 1 <= len(value) <= MAX_KEY_LENGTH
        and VARIABLE_KEY.fullmatch(value) is not None
    )


def stored_value(plaintext: str, *, is_secret: bool) -> str:
    """Return the column value for ``plaintext`` under ``is_secret``."""
    return encrypt_secret(plaintext) if is_secret else plaintext


def revealed_value(ciphertext: str, *, is_secret: bool) -> str:
    """Return plaintext from a stored column value (decrypting secrets)."""
    return decrypt_secret(ciphertext) if is_secret else ciphertext


def _secret_has_value(ciphertext: str) -> bool:
    """True only when a stored secret decrypts to a non-empty plaintext.

    Legacy rows may hold the encryption of an empty string; they must not
    advertise ``has_value: true``. Undecryptable ciphertext stays opaque and is
    reported as having a value rather than claiming it is empty.
    """
    if not ciphertext:
        return False
    try:
        return revealed_value(ciphertext, is_secret=True) != ""
    except CredentialError:
        return True


def variable_payload(row: Variable) -> dict:
    """JSON-ready row. A secret value is never included in the response."""
    secret = bool(row.is_secret)
    return {
        "id": row.id,
        "key": row.key,
        "value": None if secret else row.value,
        "is_secret": secret,
        "has_value": _secret_has_value(row.value) if secret else bool(row.value),
        "value_masked": SECRET_MASK if secret else None,
        "description": row.description or "",
        "team_id": row.team_id,
        "team_name": row.team.name if row.team is not None else None,
        "created_at": row.created_at.isoformat() if row.created_at is not None else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at is not None else None,
    }


def audit_detail(
    row: Variable,
    *,
    team_name: str | None = None,
    changed_fields: list[str] | None = None,
) -> dict:
    """Audit detail names the variable but never includes its value."""
    name = team_name
    if name is None and row.team is not None:
        name = row.team.name
    detail: dict[str, object] = {
        "key": row.key,
        "team_id": row.team_id,
        "team_name": name,
        "is_secret": bool(row.is_secret),
    }
    if changed_fields is not None:
        detail["changed_fields"] = changed_fields
    return detail


@dataclass(frozen=True)
class ResolvedVariable:
    key: str
    value: str
    is_secret: bool
    team_id: int | None
    scope: ScopeSource


def resolve_centralized_variable(
    session: Session,
    key: str,
    *,
    team_ids: Iterable[int] | None,
    decrypt: bool = True,
) -> ResolvedVariable | None:
    """Resolve one key using the run's team scope.

    ``team_ids`` follows the connection scope model: a concrete set means only
    those teams are visible (Global is always visible); ``None`` means
    unrestricted (global admins, scheduled/system runs) and every team is in
    scope. A team row wins over the Global row. When more than one team row is
    in scope, the lowest team id wins deterministically.
    """
    base = select(Variable).where(Variable.key == key)
    if team_ids is None:
        team_query = base.where(Variable.team_id.is_not(None))
    else:
        allowed = sorted({int(team_id) for team_id in team_ids})
        if allowed:
            team_query = base.where(Variable.team_id.in_(allowed))
        else:
            team_query = None
    team_row = (
        session.scalars(team_query.order_by(Variable.team_id.asc()).limit(1)).first()
        if team_query is not None
        else None
    )
    row = team_row or session.scalars(base.where(Variable.team_id.is_(None))).first()
    if row is None:
        return None
    if row.is_secret:
        value = decrypt_secret(row.value) if decrypt else ""
    else:
        value = row.value
    return ResolvedVariable(
        key=row.key,
        value=value,
        is_secret=bool(row.is_secret),
        team_id=row.team_id,
        scope="team" if row.team_id is not None else "global",
    )


def referenced_variable_keys(definition: object) -> set[str]:
    """Every ``{{ var.<key> }}`` name in a definition's string values."""
    found: set[str] = set()
    _walk_strings(definition, found)
    return found


def _walk_strings(value: object, found: set[str]) -> None:
    if isinstance(value, str):
        if "{{" not in value:
            return
        for match in _VAR_PLACEHOLDER.finditer(value):
            found.add(match.group("var"))
        return
    if isinstance(value, Mapping):
        for item in value.values():
            _walk_strings(item, found)
        return
    if isinstance(value, (list, tuple)):
        for item in value:
            _walk_strings(item, found)


def _safe_local_variable_keys(definition: object) -> set[str]:
    """Extract task-local Start variable names without failing on malformed defs."""
    if not isinstance(definition, dict):
        return set()
    raw = definition.get("variables")
    if not isinstance(raw, list):
        return set()
    names: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = item.get("name")
        if isinstance(name, str) and name:
            names.add(name)
    return names


def _definition_references_variable(definition: object, key: str) -> bool:
    if not isinstance(definition, dict):
        return False
    if key not in referenced_variable_keys(definition):
        return False
    return key not in _safe_local_variable_keys(definition)


def variable_references(
    session: Session,
    actor,
    row: Variable,
) -> dict[str, object]:
    """Find tasks whose draft or active version references ``row.key``.

    Tasks overridden by a task-local Start variable of the same name are
    excluded. Only tasks visible to ``actor`` are listed; inaccessible matches
    are counted under ``hidden_count`` so their names never leak.
    """
    from app.services.access import is_global_admin, visible_dag_ids
    from app.services.trigger import resolve_active_version

    visible_dags = None if is_global_admin(actor) else visible_dag_ids(session, actor)
    dags = session.scalars(select(Dag).order_by(Dag.name.asc(), Dag.id.asc())).all()
    tasks: list[dict[str, object]] = []
    hidden_count = 0
    for dag in dags:
        definitions: list[object] = [dag.draft_definition]
        active = resolve_active_version(session, dag)
        if active is not None:
            definitions.append(active.definition)
        if not any(_definition_references_variable(defn, row.key) for defn in definitions):
            continue
        if visible_dags is None or dag.id in visible_dags:
            tasks.append({"id": int(dag.id), "name": dag.name})
        else:
            hidden_count += 1
    return {
        "variable_id": int(row.id),
        "key": row.key,
        "tasks": tasks,
        "hidden_count": hidden_count,
    }


def team_variable_bindings(session: Session, team_id: int) -> list[dict]:
    """Variables still scoped to ``team_id`` (used to protect team deletion)."""
    rows = session.scalars(
        select(Variable).where(Variable.team_id == team_id).order_by(Variable.key.asc())
    ).all()
    return [{"id": int(row.id), "key": row.key, "is_secret": bool(row.is_secret)} for row in rows]


def validate_team_id(session: Session, team_id: int | None) -> Team | None:
    if team_id is None:
        return None
    team = session.get(Team, team_id)
    if team is None:
        raise LookupError("team not found")
    return team
