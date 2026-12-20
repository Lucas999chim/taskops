"""dag SLA warning thresholds and run SLA alert claim

Revision ID: 0006_dag_sla_alerts
Revises: 0005_variables
Create Date: 2026-12-21 02:10:00.000000+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


revision: str = '0006_dag_sla_alerts'
down_revision: str | None = '0005_variables'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_CHECK_NAME = 'ck_dags_sla_seconds_min'
_CHECK_SQL = 'sla_seconds IS NULL OR sla_seconds >= 60'


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _columns(table: str) -> set[str]:
    return {column['name'] for column in sa.inspect(op.get_bind()).get_columns(table)}


def _has_check(table: str) -> bool:
    return any(
        constraint.get('name') == _CHECK_NAME
        for constraint in sa.inspect(op.get_bind()).get_check_constraints(table)
    )


def upgrade() -> None:
    # Additive and idempotent: legacy adoption can converge the columns via
    # ``create_all`` before stamping the baseline, after which this revision
    # still runs and adds any missing column or check constraint.
    tables = _tables()
    is_sqlite = op.get_bind().dialect.name == 'sqlite'
    dags_columns = _columns('dags')
    dags_check = _has_check('dags')
    if 'sla_seconds' not in dags_columns or not dags_check:
        if is_sqlite:
            # SQLite cannot ALTER TABLE ADD CONSTRAINT; rebuild in batch mode
            # so the migration-round-trip test carries the check constraint.
            with op.batch_alter_table('dags', recreate='always') as batch:
                if 'sla_seconds' not in dags_columns:
                    batch.add_column(sa.Column('sla_seconds', sa.Integer(), nullable=True))
                if not dags_check:
                    batch.create_check_constraint(_CHECK_NAME, _CHECK_SQL)
        else:
            if 'sla_seconds' not in dags_columns:
                op.add_column(
                    'dags', sa.Column('sla_seconds', sa.Integer(), nullable=True)
                )
            if not dags_check:
                op.create_check_constraint(_CHECK_NAME, 'dags', _CHECK_SQL)

    # The minimal SQLite round-trip fixture only creates dags/dag_versions;
    # PostgreSQL always has runs by the time this revision runs.
    if 'runs' in tables and 'sla_alerted_at' not in _columns('runs'):
        op.add_column(
            'runs', sa.Column('sla_alerted_at', sa.DateTime(), nullable=True)
        )


def downgrade() -> None:
    tables = _tables()
    is_sqlite = op.get_bind().dialect.name == 'sqlite'
    dags_columns = _columns('dags')
    dags_check = _has_check('dags')
    if is_sqlite:
        if 'sla_seconds' in dags_columns or dags_check:
            with op.batch_alter_table('dags', recreate='always') as batch:
                if dags_check:
                    batch.drop_constraint(_CHECK_NAME, type_='check')
                if 'sla_seconds' in dags_columns:
                    batch.drop_column('sla_seconds')
    else:
        if dags_check:
            op.drop_constraint(_CHECK_NAME, 'dags', type_='check')
        if 'sla_seconds' in dags_columns:
            op.drop_column('dags', 'sla_seconds')

    if 'runs' in tables and 'sla_alerted_at' in _columns('runs'):
        op.drop_column('runs', 'sla_alerted_at')
