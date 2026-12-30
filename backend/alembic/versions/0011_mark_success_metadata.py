"""record manual mark success actor and time on runs and attempts

Revision ID: 0011_mark_success_metadata
Revises: 0010_service_account_role_id
Create Date: 2026-12-31 04:00:00.000000+00:00

Mark Run Success now marks only the run row, and Mark Node Success marks the
selected node attempt. Both levels record who marked them and when so the API
and UI can tell manual success apart from a natural success. Existing rows
stay null and are treated as unmarked.
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


revision: str = '0011_mark_success_metadata'
down_revision: str | None = '0010_service_account_role_id'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLES = ('runs', 'attempts')
_COLUMNS = (
    ('marked_success_by', sa.String(length=255)),
    ('marked_success_at', sa.DateTime(timezone=True)),
)


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _columns(table: str) -> set[str]:
    return {column['name'] for column in sa.inspect(op.get_bind()).get_columns(table)}


def upgrade() -> None:
    tables = _tables()
    is_sqlite = op.get_bind().dialect.name == 'sqlite'
    for table in _TABLES:
        if table not in tables:
            continue
        existing = _columns(table)
        for name, column_type in _COLUMNS:
            if name in existing:
                continue
            if is_sqlite:
                with op.batch_alter_table(table, recreate='always') as batch:
                    batch.add_column(sa.Column(name, column_type, nullable=True))
            else:
                op.add_column(table, sa.Column(name, column_type, nullable=True))


def downgrade() -> None:
    tables = _tables()
    is_sqlite = op.get_bind().dialect.name == 'sqlite'
    for table in _TABLES:
        if table not in tables:
            continue
        existing = _columns(table)
        for name, _column_type in reversed(_COLUMNS):
            if name not in existing:
                continue
            if is_sqlite:
                with op.batch_alter_table(table, recreate='always') as batch:
                    batch.drop_column(name)
            else:
                op.drop_column(table, name)
