"""dag active version

Revision ID: 0003_dag_active_version
Revises: 0002_connection_team_scope
Create Date: 2026-12-19 06:30:00.000000+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


revision: str = '0003_dag_active_version'
down_revision: str | None = '0002_connection_team_scope'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_FK_NAME = 'fk_dags_active_version_id'
_INDEX_NAME = 'ix_dags_active_version_id'


def _columns(table: str) -> set[str]:
    return {column['name'] for column in sa.inspect(op.get_bind()).get_columns(table)}


def _index_names(table: str) -> set[str]:
    return {
        index['name']
        for index in sa.inspect(op.get_bind()).get_indexes(table)
        if index.get('name')
    }


def _active_foreign_key() -> dict | None:
    for foreign_key in sa.inspect(op.get_bind()).get_foreign_keys('dags'):
        if (
            list(foreign_key.get('constrained_columns') or []) == ['active_version_id']
            and foreign_key.get('referred_table') == 'dag_versions'
        ):
            return foreign_key
    return None


def upgrade() -> None:
    # dags and dag_versions reference each other. Add the nullable column in
    # place; on SQLite rebuild the table through batch mode so the foreign key
    # can be attached. Every step checks the current schema because legacy
    # adoption converges the shape before stamping and upgrading.
    is_sqlite = op.get_bind().dialect.name == 'sqlite'
    has_column = 'active_version_id' in _columns('dags')
    has_foreign_key = _active_foreign_key() is not None
    if is_sqlite and not has_foreign_key:
        with op.batch_alter_table('dags', recreate='always') as batch:
            if not has_column:
                batch.add_column(sa.Column('active_version_id', sa.Integer(), nullable=True))
            batch.create_foreign_key(
                _FK_NAME,
                'dag_versions',
                ['active_version_id'],
                ['id'],
                ondelete='SET NULL',
            )
    else:
        if not has_column:
            op.add_column(
                'dags',
                sa.Column('active_version_id', sa.Integer(), nullable=True),
            )
        if not has_foreign_key:
            op.create_foreign_key(
                _FK_NAME,
                'dags',
                'dag_versions',
                ['active_version_id'],
                ['id'],
                ondelete='SET NULL',
            )
    if _INDEX_NAME not in _index_names('dags'):
        op.create_index(_INDEX_NAME, 'dags', ['active_version_id'], unique=False)


def downgrade() -> None:
    is_sqlite = op.get_bind().dialect.name == 'sqlite'
    if _INDEX_NAME in _index_names('dags'):
        op.drop_index(_INDEX_NAME, table_name='dags')
    foreign_key = _active_foreign_key()
    if is_sqlite:
        if 'active_version_id' in _columns('dags'):
            with op.batch_alter_table('dags', recreate='always') as batch:
                if foreign_key is not None and foreign_key.get('name'):
                    batch.drop_constraint(str(foreign_key['name']), type_='foreignkey')
                batch.drop_column('active_version_id')
        return
    if foreign_key is not None and foreign_key.get('name'):
        op.drop_constraint(str(foreign_key['name']), 'dags', type_='foreignkey')
    if 'active_version_id' in _columns('dags'):
        op.drop_column('dags', 'active_version_id')
