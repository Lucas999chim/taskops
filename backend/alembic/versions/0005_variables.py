"""centralized variables store

Revision ID: 0005_variables
Revises: 0004_dag_failure_alerts
Create Date: 2026-12-20 23:00:00.000000+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


revision: str = '0005_variables'
down_revision: str | None = '0004_dag_failure_alerts'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _index_names(table: str) -> set[str]:
    return {
        index['name']
        for index in sa.inspect(op.get_bind()).get_indexes(table)
        if index.get('name')
    }


def _foreign_key_columns(table: str) -> set[tuple[str, ...]]:
    return {
        tuple(foreign_key.get('constrained_columns') or [])
        for foreign_key in sa.inspect(op.get_bind()).get_foreign_keys(table)
    }


def upgrade() -> None:
    # Additive and idempotent: legacy adoption can converge the table through
    # ``create_all`` before stamping the baseline, after which this revision
    # still runs and fills any missing index.
    if 'variables' not in _tables():
        op.create_table(
            'variables',
            sa.Column('id', sa.Integer(), nullable=False),
            sa.Column('key', sa.String(length=128), nullable=False),
            sa.Column('value', sa.Text(), nullable=False),
            sa.Column(
                'is_secret', sa.Boolean(), server_default='false', nullable=False
            ),
            sa.Column('description', sa.Text(), server_default='', nullable=False),
            sa.Column('team_id', sa.Integer(), nullable=True),
            sa.Column(
                'created_at',
                sa.DateTime(),
                server_default=sa.text('now()'),
                nullable=False,
            ),
            sa.Column(
                'updated_at',
                sa.DateTime(),
                server_default=sa.text('now()'),
                nullable=False,
            ),
            sa.ForeignKeyConstraint(['team_id'], ['teams.id'], ondelete='SET NULL'),
            sa.PrimaryKeyConstraint('id'),
            sa.UniqueConstraint('team_id', 'key', name='uq_variables_team_id_key'),
        )
    indexes = _index_names('variables')
    if 'ix_variables_team_id' not in indexes:
        op.create_index(
            op.f('ix_variables_team_id'), 'variables', ['team_id'], unique=False
        )
    if 'ux_variables_global_key' not in indexes:
        op.create_index(
            'ux_variables_global_key',
            'variables',
            ['key'],
            unique=True,
            postgresql_where=sa.text('team_id IS NULL'),
        )


def downgrade() -> None:
    if 'variables' not in _tables():
        return
    indexes = _index_names('variables')
    if 'ux_variables_global_key' in indexes:
        op.drop_index('ux_variables_global_key', table_name='variables')
    if 'ix_variables_team_id' in indexes:
        op.drop_index(op.f('ix_variables_team_id'), table_name='variables')
    op.drop_table('variables')
