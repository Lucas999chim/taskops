"""simplify ACLs to one allow role per subject

Revision ID: 0012_simplify_acls
Revises: 0011_mark_success_metadata
Create Date: 2027-01-02 00:00:00.000000+00:00

Folder and task ACLs become a strict allow-list with one role per subject in
each layer. Existing deny rows are removed and duplicate allow rows keep the
newest id before the unique constraints are narrowed.
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa


revision: str = '0012_simplify_acls'
down_revision: str | None = '0011_mark_success_metadata'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLES = (
    (
        'folder_acls',
        'folder_id',
        'uq_folder_acls_subject_role_effect',
        'uq_folder_acls_folder_subject',
    ),
    (
        'task_acls',
        'dag_id',
        'uq_task_acls_subject_role_effect',
        'uq_task_acls_dag_subject',
    ),
)


def _columns(table: str) -> set[str]:
    return {column['name'] for column in sa.inspect(op.get_bind()).get_columns(table)}


def _unique_names(table: str) -> set[str]:
    return {
        str(constraint['name'])
        for constraint in sa.inspect(op.get_bind()).get_unique_constraints(table)
        if constraint.get('name')
    }


def upgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == 'sqlite'
    existing_tables = set(sa.inspect(bind).get_table_names())
    for table, owner_column, old_constraint, new_constraint in _TABLES:
        if table not in existing_tables:
            continue
        columns = _columns(table)
        constraints = _unique_names(table)
        if 'effect' in columns:
            bind.execute(
                sa.text(f'DELETE FROM {table} WHERE lower(effect) = :deny'),
                {'deny': 'deny'},
            )
        # Keep the newest row (highest id) for every subject in each layer.
        bind.execute(
            sa.text(
                f'DELETE FROM {table} WHERE id NOT IN ('
                f'SELECT MAX(id) FROM {table} '
                f'GROUP BY {owner_column}, subject_type, subject_id)'
            )
        )
        drop_old = old_constraint in constraints
        drop_effect = 'effect' in columns
        add_new = new_constraint not in constraints
        if not (drop_old or drop_effect or add_new):
            continue
        if is_sqlite:
            with op.batch_alter_table(table, recreate='always') as batch:
                if drop_old:
                    batch.drop_constraint(old_constraint, type_='unique')
                if drop_effect:
                    batch.drop_column('effect')
                if add_new:
                    batch.create_unique_constraint(
                        new_constraint,
                        [owner_column, 'subject_type', 'subject_id'],
                    )
        else:
            if drop_old:
                op.drop_constraint(old_constraint, table, type_='unique')
            if drop_effect:
                op.drop_column(table, 'effect')
            if add_new:
                op.create_unique_constraint(
                    new_constraint,
                    table,
                    [owner_column, 'subject_type', 'subject_id'],
                )


def downgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == 'sqlite'
    existing_tables = set(sa.inspect(bind).get_table_names())
    for table, owner_column, old_constraint, new_constraint in reversed(_TABLES):
        if table not in existing_tables:
            continue
        columns = _columns(table)
        constraints = _unique_names(table)
        drop_new = new_constraint in constraints
        add_effect = 'effect' not in columns
        add_old = old_constraint not in constraints
        if is_sqlite:
            with op.batch_alter_table(table, recreate='always') as batch:
                if drop_new:
                    batch.drop_constraint(new_constraint, type_='unique')
                if add_effect:
                    batch.add_column(
                        sa.Column(
                            'effect',
                            sa.String(length=8),
                            nullable=False,
                            server_default=sa.text("'allow'"),
                        )
                    )
                if add_old:
                    batch.create_unique_constraint(
                        old_constraint,
                        [
                            owner_column,
                            'subject_type',
                            'subject_id',
                            'role_id',
                            'effect',
                        ],
                    )
        else:
            if drop_new:
                op.drop_constraint(new_constraint, table, type_='unique')
            if add_effect:
                op.add_column(
                    table,
                    sa.Column(
                        'effect',
                        sa.String(length=8),
                        nullable=False,
                        server_default=sa.text("'allow'"),
                    ),
                )
                op.alter_column(table, 'effect', server_default=None)
            if add_old:
                op.create_unique_constraint(
                    old_constraint,
                    table,
                    [owner_column, 'subject_type', 'subject_id', 'role_id', 'effect'],
                )
