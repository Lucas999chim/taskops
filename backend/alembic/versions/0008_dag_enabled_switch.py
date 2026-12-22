"""dag enabled switch

Revision ID: 0008_dag_enabled_switch
Revises: 0007_trigger_task_parent
Create Date: 2026-12-22 14:30:00.000000+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


revision: str = '0008_dag_enabled_switch'
down_revision: str | None = '0007_trigger_task_parent'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_INDEX_NAME = 'ix_dags_is_enabled'


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _columns(table: str) -> set[str]:
    return {column['name'] for column in sa.inspect(op.get_bind()).get_columns(table)}


def _index_names(table: str) -> set[str]:
    return {
        index['name']
        for index in sa.inspect(op.get_bind()).get_indexes(table)
        if index.get('name')
    }


def upgrade() -> None:
    # Additive and idempotent: legacy adoption converges the column via
    # ``_migrate_schema`` before stamping the baseline, after which this
    # revision still runs and adds any missing column or index.
    if 'dags' not in _tables():
        return
    is_sqlite = op.get_bind().dialect.name == 'sqlite'
    columns = _columns('dags')
    indexes = _index_names('dags')
    if is_sqlite:
        if 'is_enabled' not in columns:
            with op.batch_alter_table('dags', recreate='always') as batch:
                batch.add_column(
                    sa.Column(
                        'is_enabled',
                        sa.Boolean(),
                        nullable=False,
                        server_default=sa.text('true'),
                    )
                )
    elif 'is_enabled' not in columns:
        op.add_column(
            'dags',
            sa.Column(
                'is_enabled',
                sa.Boolean(),
                nullable=False,
                server_default=sa.text('true'),
            ),
        )
    if _INDEX_NAME not in indexes:
        op.create_index(_INDEX_NAME, 'dags', ['is_enabled'], unique=False)


def downgrade() -> None:
    if 'dags' not in _tables():
        return
    is_sqlite = op.get_bind().dialect.name == 'sqlite'
    columns = _columns('dags')
    if _INDEX_NAME in _index_names('dags'):
        op.drop_index(_INDEX_NAME, table_name='dags')
    if 'is_enabled' in columns:
        if is_sqlite:
            with op.batch_alter_table('dags', recreate='always') as batch:
                batch.drop_column('is_enabled')
        else:
            op.drop_column('dags', 'is_enabled')
