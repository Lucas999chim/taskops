"""trigger_task parent run link and trigger depth

Revision ID: 0007_trigger_task_parent
Revises: 0006_dag_sla_alerts
Create Date: 2026-12-22 03:10:00.000000+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


revision: str = '0007_trigger_task_parent'
down_revision: str | None = '0006_dag_sla_alerts'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_FK_NAME = 'fk_runs_parent_run_id'
_INDEX_NAME = 'ix_runs_parent_run_id'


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


def _parent_foreign_key() -> dict | None:
    for foreign_key in sa.inspect(op.get_bind()).get_foreign_keys('runs'):
        if list(foreign_key.get('constrained_columns') or []) == ['parent_run_id']:
            return foreign_key
    return None


def upgrade() -> None:
    # Additive and idempotent: legacy adoption can converge the columns via
    # create_all/_migrate_schema before stamping the baseline, after which
    # this revision still runs and adds any missing column, FK, or index.
    if 'runs' not in _tables():
        return
    is_sqlite = op.get_bind().dialect.name == 'sqlite'
    columns = _columns('runs')
    foreign_key = _parent_foreign_key()
    indexes = _index_names('runs')
    if is_sqlite:
        if 'parent_run_id' not in columns or 'trigger_depth' not in columns or foreign_key is None:
            with op.batch_alter_table('runs', recreate='always') as batch:
                if 'parent_run_id' not in columns:
                    batch.add_column(sa.Column('parent_run_id', sa.Integer(), nullable=True))
                if 'trigger_depth' not in columns:
                    batch.add_column(
                        sa.Column(
                            'trigger_depth',
                            sa.Integer(),
                            nullable=False,
                            server_default='0',
                        )
                    )
                if foreign_key is None:
                    batch.create_foreign_key(
                        _FK_NAME,
                        'runs',
                        ['parent_run_id'],
                        ['id'],
                        ondelete='SET NULL',
                    )
    else:
        if 'parent_run_id' not in columns:
            op.add_column(
                'runs', sa.Column('parent_run_id', sa.Integer(), nullable=True)
            )
        if 'trigger_depth' not in columns:
            op.add_column(
                'runs',
                sa.Column(
                    'trigger_depth',
                    sa.Integer(),
                    nullable=False,
                    server_default='0',
                ),
            )
        if foreign_key is None:
            op.create_foreign_key(
                _FK_NAME,
                'runs',
                'runs',
                ['parent_run_id'],
                ['id'],
                ondelete='SET NULL',
            )
    if _INDEX_NAME not in indexes:
        op.create_index(_INDEX_NAME, 'runs', ['parent_run_id'], unique=False)


def downgrade() -> None:
    if 'runs' not in _tables():
        return
    is_sqlite = op.get_bind().dialect.name == 'sqlite'
    columns = _columns('runs')
    foreign_key = _parent_foreign_key()
    if _INDEX_NAME in _index_names('runs'):
        op.drop_index(_INDEX_NAME, table_name='runs')
    if is_sqlite:
        if (
            'parent_run_id' in columns
            or 'trigger_depth' in columns
            or foreign_key is not None
        ):
            with op.batch_alter_table('runs', recreate='always') as batch:
                if foreign_key is not None and foreign_key.get('name'):
                    batch.drop_constraint(str(foreign_key['name']), type_='foreignkey')
                if 'parent_run_id' in columns:
                    batch.drop_column('parent_run_id')
                if 'trigger_depth' in columns:
                    batch.drop_column('trigger_depth')
        return
    if foreign_key is not None and foreign_key.get('name'):
        op.drop_constraint(str(foreign_key['name']), 'runs', type_='foreignkey')
    if 'parent_run_id' in columns:
        op.drop_column('runs', 'parent_run_id')
    if 'trigger_depth' in columns:
        op.drop_column('runs', 'trigger_depth')
