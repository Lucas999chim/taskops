"""connection team scope

Revision ID: 0002_connection_team_scope
Revises: 0001_baseline
Create Date: 2026-12-17 18:10:00.000000+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


revision: str = '0002_connection_team_scope'
down_revision: str | None = '0001_baseline'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_CONNECTION_TABLES = (
    'data_sources',
    'hosts',
    'http_connections',
    'smtp_connections',
)


def _columns(table: str) -> set[str]:
    return {column['name'] for column in sa.inspect(op.get_bind()).get_columns(table)}


def _index_names(table: str) -> set[str]:
    return {
        index['name']
        for index in sa.inspect(op.get_bind()).get_indexes(table)
        if index.get('name')
    }


def _team_foreign_key(table: str) -> dict | None:
    for foreign_key in sa.inspect(op.get_bind()).get_foreign_keys(table):
        if (
            list(foreign_key.get('constrained_columns') or []) == ['team_id']
            and foreign_key.get('referred_table') == 'teams'
        ):
            return foreign_key
    return None


def upgrade() -> None:
    # Add nullable team_id to the four connection tables. Existing rows keep
    # NULL, which means Global, so upgrades never narrow existing visibility.
    # Every step checks the current schema so legacy adoption, where
    # ``create_all`` and ``_migrate_schema`` already converged the shape before
    # stamping the baseline, can still run this revision as a no-op.
    for table in _CONNECTION_TABLES:
        if 'team_id' not in _columns(table):
            op.add_column(table, sa.Column('team_id', sa.Integer(), nullable=True))
        if _team_foreign_key(table) is None:
            # Unnamed, like the model, so PostgreSQL picks the same
            # ``<table>_team_id_fkey`` name a fresh database gets.
            op.execute(
                f'ALTER TABLE {table} ADD FOREIGN KEY (team_id) '
                'REFERENCES teams (id) ON DELETE SET NULL'
            )
        if f'ix_{table}_team_id' not in _index_names(table):
            op.create_index(f'ix_{table}_team_id', table, ['team_id'], unique=False)


def downgrade() -> None:
    for table in _CONNECTION_TABLES:
        if 'team_id' not in _columns(table):
            continue
        if f'ix_{table}_team_id' in _index_names(table):
            op.drop_index(f'ix_{table}_team_id', table_name=table)
        foreign_key = _team_foreign_key(table)
        if foreign_key is not None and foreign_key.get('name'):
            op.drop_constraint(str(foreign_key['name']), table, type_='foreignkey')
        op.drop_column(table, 'team_id')
