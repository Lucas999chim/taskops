"""dag failure alerts

Revision ID: 0004_dag_failure_alerts
Revises: 0003_dag_active_version
Create Date: 2026-12-20 06:30:00.000000+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


revision: str = '0004_dag_failure_alerts'
down_revision: str | None = '0003_dag_active_version'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_SMTP_FK = 'fk_dags_alert_smtp_connection_id'
_HTTP_FK = 'fk_dags_alert_http_connection_id'
_SMTP_INDEX = 'ix_dags_alert_smtp_connection_id'
_HTTP_INDEX = 'ix_dags_alert_http_connection_id'
_ALERT_COLUMNS = (
    'alert_config',
    'alert_http_connection_id',
    'alert_smtp_connection_id',
    'alert_on_failure',
)


def _columns(table: str) -> set[str]:
    return {column['name'] for column in sa.inspect(op.get_bind()).get_columns(table)}


def _index_names(table: str) -> set[str]:
    return {
        index['name']
        for index in sa.inspect(op.get_bind()).get_indexes(table)
        if index.get('name')
    }


def _foreign_key(column: str) -> dict | None:
    for foreign_key in sa.inspect(op.get_bind()).get_foreign_keys('dags'):
        if list(foreign_key.get('constrained_columns') or []) == [column]:
            return foreign_key
    return None


def upgrade() -> None:
    # Additive and idempotent: legacy adoption can converge the columns via
    # ``create_all`` before stamping 0001, after which this revision still runs.
    columns = _columns('dags')
    is_sqlite = op.get_bind().dialect.name == 'sqlite'
    sqlite_tables = set(sa.inspect(op.get_bind()).get_table_names()) if is_sqlite else set()
    # The SQLite round-trip test starts from a minimal dags/dag_versions file
    # without connection tables. Only add FKs there when their target exists;
    # PostgreSQL (the production database) always gets both RESTRICT FKs.
    smtp_fk_missing = _foreign_key('alert_smtp_connection_id') is None and not (
        is_sqlite and 'smtp_connections' not in sqlite_tables
    )
    http_fk_missing = _foreign_key('alert_http_connection_id') is None and not (
        is_sqlite and 'http_connections' not in sqlite_tables
    )

    if is_sqlite and (
        not set(_ALERT_COLUMNS) <= columns or smtp_fk_missing or http_fk_missing
    ):
        # SQLite cannot ALTER TABLE ADD CONSTRAINT; rebuild through batch mode
        # so the foreign keys exist on the migration-round-trip test too.
        with op.batch_alter_table('dags', recreate='always') as batch:
            if 'alert_on_failure' not in columns:
                batch.add_column(
                    sa.Column(
                        'alert_on_failure',
                        sa.Boolean(),
                        nullable=False,
                        server_default=sa.text('false'),
                    )
                )
            if 'alert_smtp_connection_id' not in columns:
                batch.add_column(sa.Column('alert_smtp_connection_id', sa.Integer(), nullable=True))
            if 'alert_http_connection_id' not in columns:
                batch.add_column(sa.Column('alert_http_connection_id', sa.Integer(), nullable=True))
            if 'alert_config' not in columns:
                batch.add_column(sa.Column('alert_config', sa.JSON(), nullable=True))
            if smtp_fk_missing:
                batch.create_foreign_key(
                    _SMTP_FK,
                    'smtp_connections',
                    ['alert_smtp_connection_id'],
                    ['id'],
                    ondelete='RESTRICT',
                )
            if http_fk_missing:
                batch.create_foreign_key(
                    _HTTP_FK,
                    'http_connections',
                    ['alert_http_connection_id'],
                    ['id'],
                    ondelete='RESTRICT',
                )
    else:
        if 'alert_on_failure' not in columns:
            op.add_column(
                'dags',
                sa.Column(
                    'alert_on_failure',
                    sa.Boolean(),
                    nullable=False,
                    server_default=sa.text('false'),
                ),
            )
        if 'alert_smtp_connection_id' not in columns:
            op.add_column(
                'dags',
                sa.Column('alert_smtp_connection_id', sa.Integer(), nullable=True),
            )
        if 'alert_http_connection_id' not in columns:
            op.add_column(
                'dags',
                sa.Column('alert_http_connection_id', sa.Integer(), nullable=True),
            )
        if 'alert_config' not in columns:
            op.add_column('dags', sa.Column('alert_config', sa.JSON(), nullable=True))
        if smtp_fk_missing:
            op.create_foreign_key(
                _SMTP_FK,
                'dags',
                'smtp_connections',
                ['alert_smtp_connection_id'],
                ['id'],
                ondelete='RESTRICT',
            )
        if http_fk_missing:
            op.create_foreign_key(
                _HTTP_FK,
                'dags',
                'http_connections',
                ['alert_http_connection_id'],
                ['id'],
                ondelete='RESTRICT',
            )

    indexes = _index_names('dags')
    if _SMTP_INDEX not in indexes:
        op.create_index(_SMTP_INDEX, 'dags', ['alert_smtp_connection_id'], unique=False)
    if _HTTP_INDEX not in indexes:
        op.create_index(_HTTP_INDEX, 'dags', ['alert_http_connection_id'], unique=False)


def downgrade() -> None:
    indexes = _index_names('dags')
    if _SMTP_INDEX in indexes:
        op.drop_index(_SMTP_INDEX, table_name='dags')
    if _HTTP_INDEX in indexes:
        op.drop_index(_HTTP_INDEX, table_name='dags')
    is_sqlite = op.get_bind().dialect.name == 'sqlite'
    smtp_fk = _foreign_key('alert_smtp_connection_id')
    http_fk = _foreign_key('alert_http_connection_id')
    if is_sqlite:
        columns = _columns('dags')
        if any(column in columns for column in _ALERT_COLUMNS):
            with op.batch_alter_table('dags', recreate='always') as batch:
                for foreign_key, fallback in ((smtp_fk, _SMTP_FK), (http_fk, _HTTP_FK)):
                    if foreign_key is not None:
                        batch.drop_constraint(
                            str(foreign_key.get('name') or fallback),
                            type_='foreignkey',
                        )
                for column in _ALERT_COLUMNS:
                    if column in columns:
                        batch.drop_column(column)
        return
    for column, fallback in (
        ('alert_smtp_connection_id', _SMTP_FK),
        ('alert_http_connection_id', _HTTP_FK),
    ):
        foreign_key = _foreign_key(column)
        if foreign_key is not None:
            constraint_name = foreign_key.get('name') or fallback
            op.drop_constraint(str(constraint_name), 'dags', type_='foreignkey')
    columns = _columns('dags')
    for column in _ALERT_COLUMNS:
        if column in columns:
            op.drop_column('dags', column)
